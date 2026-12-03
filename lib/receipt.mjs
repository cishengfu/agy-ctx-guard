import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactCommandText } from './sqlite-observer.mjs';

const DEFAULT_RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_GIT_CONCURRENCY = 4;
const DISK_MTIME_TOLERANCE_MS = 1500;

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'apply_patch',
  'create_file',
]);

const VERIFICATION_COMMAND_RE =
  /(?:^|[\s/\\;|&])(?:node\s+--test|npm\s+(?:test|run\s+(?:test|build|lint|check|verify))|pnpm\s+(?:test|build|lint|check)|yarn\s+(?:test|build|lint|check)|vitest|jest|mocha|ava|tap|pytest|unittest|go\s+test|cargo\s+(?:test|check|build)|mvn\s+test|gradle\s+test|tsc\b|eslint\b|biome\b|ruff\b|mypy\b)/i;

const VERDICT_LABELS = {
  verified: '✅ 客观验证通过（退出码 0 且测后无改动）',
  unverified_after_edit: '⚠️ 测后曾修改文件（需重新验证）',
  unverified: '⚠️ 退出码被掩码或未产出真实结果',
  failed: '❌ 最近一次校验失败（非 0 退出码）',
  no_commands: 'ℹ️ 会话暂未执行命令或校验脚本',
};

let activeGitScans = 0;

/**
 * 分析 Shell 命令中的连接/管道操作符，检测是否存在会掩盖真实退出码的写法。
 * @param {string} commandText
 */
export function analyzeShellCommand(commandText) {
  const raw = typeof commandText === 'string' ? commandText : String(commandText || '');
  const operators = [];
  const maskReasons = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasSemicolonWithTrailing = false;
  let hasBackgroundAmp = false;
  let hasSinglePipe = false;
  let hasOrOr = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] || '';
    const prev = i > 0 ? raw[i - 1] : '';

    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '|' && next === '|') {
      operators.push('||');
      hasOrOr = true;
      i += 1;
      continue;
    }
    if (ch === '|') {
      operators.push('|');
      hasSinglePipe = true;
      continue;
    }
    if (ch === '&' && next === '&') {
      operators.push('&&');
      i += 1;
      continue;
    }
    if (ch === '&') {
      // 忽略标准重定向：2>&1, 1>&2, >&2, &>, &>>
      const isRedir = prev === '>' || next === '>';
      if (!isRedir) {
        operators.push('&');
        hasBackgroundAmp = true;
      }
      continue;
    }
    if (ch === ';') {
      operators.push(';');
      const rest = raw.slice(i + 1).trim();
      if (rest.length > 0 && !rest.startsWith('#')) {
        hasSemicolonWithTrailing = true;
      }
    }
  }

  const hasPipefail = /\bset\s+-[a-zA-Z]*o\s+pipefail\b|\bset\s+-[a-zA-Z]*e[a-zA-Z]*\s+.*\bpipefail\b|\bset\s+-o\s+pipefail\b/i.test(
    raw
  );

  if (hasOrOr) {
    maskReasons.push('含 || 操作符，可能吞掉前置命令的非 0 退出码');
  }
  if (hasSinglePipe && !hasPipefail) {
    maskReasons.push('含管道 | 且未开启 set -o pipefail，上游命令失败会被末段覆盖');
  }
  if (hasSemicolonWithTrailing) {
    maskReasons.push('含分号 ; 串联后续命令，最终退出码仅代表最后一条语句');
  }
  if (hasBackgroundAmp) {
    maskReasons.push('含后台运行符 &，主进程退出码无法保证任务通过');
  }

  return {
    commandRedacted: redactCommandText(raw),
    maskedExitCode: maskReasons.length > 0,
    maskReasons,
    operators: [...new Set(operators)],
    isVerification: VERIFICATION_COMMAND_RE.test(raw),
  };
}

function readTailBounded(filePath, maxBytes = DEFAULT_RECEIPT_MAX_BYTES) {
  if (!filePath || typeof filePath !== 'string') return { exists: false, text: '', truncated: false };
  if (process.platform === 'win32' && /^\\\\[?.]\\/.test(path.normalize(filePath))) {
    return { exists: false, text: '', truncated: false };
  }
  let fd;
  try {
    const preStat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) {
      return { exists: false, text: '', truncated: false };
    }
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) {
      return { exists: true, text: '', truncated: false };
    }
    const truncated = stat.size > maxBytes;
    const readLen = Math.min(stat.size, maxBytes);
    const offset = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let text = buf.subarray(0, totalRead).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return { exists: true, text, truncated };
  } catch {
    return { exists: false, text: '', truncated: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

function extractCommandLineArg(args) {
  if (!args || typeof args !== 'object') return '';
  return String(args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? '').trim();
}

function extractEditTargetPath(args) {
  if (!args || typeof args !== 'object') return '';
  return String(
    args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.file_path ?? ''
  ).trim();
}

function parseExitCodeFromContent(content) {
  if (typeof content !== 'string') return null;
  const m = content.match(/Command exited with code\s+(-?\d+)/i) || content.match(/\bExit code:\s*(-?\d+)/i);
  if (!m) return null;
  const num = Number(m[1]);
  return Number.isFinite(num) ? num : null;
}

function parseCompletedTimestampMs(content, fallbackIso) {
  if (typeof content === 'string') {
    const m = content.match(/Completed At:\s*([^\r\n]+)/i);
    if (m) {
      const parsed = Date.parse(m[1].trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  const fb = Date.parse(String(fallbackIso || ''));
  return Number.isFinite(fb) ? fb : 0;
}

/**
 * 严格按白名单投影读取转录日志中的工具调用与命令退出码（Invariant I12：绝不触碰 thinking/rawThinking）。
 * @param {string} transcriptPath
 * @param {{ maxBytes?: number }} [opts]
 */
export function readTranscriptForReceipt(transcriptPath, opts = {}) {
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_RECEIPT_MAX_BYTES;
  const loaded = readTailBounded(transcriptPath, maxBytes);
  if (!loaded.exists) {
    return {
      found: false,
      truncated: false,
      commands: [],
      edits: [],
      tokenUsage: null,
    };
  }

  const lines = loaded.text.split(/\r?\n/);
  const commands = [];
  const pendingCommandQueue = [];
  const edits = [];
  let tokenUsage = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

    // 严格白名单投影：仅解构所需公开字段，绝不访问 thinking / rawThinking / thought / reasoning
    const stepIndex = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : -1;
    const source = typeof obj.source === 'string' ? obj.source : '';
    const type = typeof obj.type === 'string' ? obj.type : '';
    const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
    const createdMs = Date.parse(createdAt) || 0;

    if (type === 'PLANNER_RESPONSE') {
      if (obj.input_tokens != null || obj.cache_read_tokens != null) {
        const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
        const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
        const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
        const total = inputTokens + cacheReadTokens;
        tokenUsage = {
          model: typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown',
          currentContextTokens: total,
          cacheHitRate: total > 0 ? Number((cacheReadTokens / total).toFixed(4)) : 0,
          outputTokens,
        };
      }

      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const toolName = String(tc.name || '').trim();
          const args = tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : tc.args || {};

          if (toolName === 'run_command') {
            const cmdLine = extractCommandLineArg(args);
            const analysis = analyzeShellCommand(cmdLine);
            const entry = {
              stepIndex,
              completedStepIndex: -1,
              createdAt,
              timestampMs: createdMs,
              exitCode: null,
              ...analysis,
            };
            commands.push(entry);
            pendingCommandQueue.push(entry);
          } else if (EDIT_TOOL_NAMES.has(toolName)) {
            const filePath = extractEditTargetPath(args);
            if (filePath) {
              edits.push({
                stepIndex,
                tool: toolName,
                filePath,
                createdAt,
                timestampMs: createdMs,
              });
            }
          }
        }
      }
      continue;
    }

    if (type === 'GENERIC' && source === 'MODEL' && typeof obj.content === 'string') {
      const exitCode = parseExitCodeFromContent(obj.content);
      if (exitCode !== null) {
        const completedMs = parseCompletedTimestampMs(obj.content, createdAt);
        const target = pendingCommandQueue.shift();
        if (target) {
          target.exitCode = exitCode;
          target.completedStepIndex = stepIndex;
          if (completedMs > 0) target.timestampMs = completedMs;
        } else {
          // 若尾部截断导致前面的 run_command 未被读入，仍记录此孤立退出码作为兜底证据
          commands.push({
            stepIndex,
            completedStepIndex: stepIndex,
            createdAt,
            timestampMs: completedMs,
            exitCode,
            commandRedacted: '(命令起始行已超出尾部读取窗口)',
            maskedExitCode: false,
            maskReasons: [],
            operators: [],
            isVerification: false,
          });
        }
      }
    }
  }

  return {
    found: true,
    truncated: loaded.truncated,
    commands,
    edits,
    tokenUsage,
  };
}

/**
 * 根据命令执行序列、退出码掩码与测后文件修改状态，给出客观交付判定。
 * @param {{
 *   commands?: Array<object>,
 *   edits?: Array<object>,
 *   checkDiskMtime?: boolean
 * }} [input]
 */
export function evaluateVerificationState(input = {}) {
  const commands = Array.isArray(input.commands) ? input.commands : [];
  const edits = Array.isArray(input.edits) ? input.edits : [];
  const checkDiskMtime = input.checkDiskMtime !== false;

  if (commands.length === 0) {
    return {
      verdict: 'no_commands',
      verdictLabel: VERDICT_LABELS.no_commands,
      lastVerification: null,
      editedAfterTest: [],
      diskModifiedAfterTest: [],
    };
  }

  const verificationCmds = commands.filter((c) => c.isVerification);
  const lastCheck =
    verificationCmds.length > 0 ? verificationCmds[verificationCmds.length - 1] : commands[commands.length - 1];

  const checkStepAnchor =
    lastCheck.completedStepIndex >= 0 ? lastCheck.completedStepIndex : lastCheck.stepIndex;

  const editedAfterTest = [];
  for (const ed of edits) {
    const afterByStep = checkStepAnchor >= 0 && ed.stepIndex > checkStepAnchor;
    const afterByTime = lastCheck.timestampMs > 0 && ed.timestampMs > lastCheck.timestampMs;
    if (afterByStep || afterByTime) {
      editedAfterTest.push(ed.filePath);
    }
  }

  const diskModifiedAfterTest = [];
  if (checkDiskMtime && lastCheck.timestampMs > 0) {
    const seenPaths = new Set();
    for (const ed of edits) {
      if (!ed.filePath || seenPaths.has(ed.filePath)) continue;
      seenPaths.add(ed.filePath);
      const stat = fs.lstatSync(ed.filePath, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) {
        if (stat.mtimeMs > lastCheck.timestampMs + DISK_MTIME_TOLERANCE_MS) {
          diskModifiedAfterTest.push(ed.filePath);
        }
      }
    }
  }

  const uniqueEdited = [...new Set(editedAfterTest)];
  const uniqueDiskModified = [...new Set(diskModifiedAfterTest)];

  let verdict = 'verified';
  if (lastCheck.exitCode === null) {
    verdict = 'unverified';
  } else if (lastCheck.exitCode !== 0) {
    verdict = 'failed';
  } else if (lastCheck.maskedExitCode) {
    verdict = 'unverified';
  } else if (uniqueEdited.length > 0 || uniqueDiskModified.length > 0) {
    verdict = 'unverified_after_edit';
  }

  return {
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    lastVerification: lastCheck,
    editedAfterTest: uniqueEdited,
    diskModifiedAfterTest: uniqueDiskModified,
  };
}

/**
 * 严格只读扫描 Git 工作区状态（使用 --no-optional-locks 绝不争抢 .git/index.lock）。
 * @param {string} workspacePath
 */
export function collectGitSnapshot(workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string') {
    return { available: false, reason: '未提供工作区路径' };
  }
  const resolved = path.resolve(workspacePath);
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return { available: false, reason: '工作区目录不存在或不可访问' };
  }
  if (activeGitScans >= MAX_GIT_CONCURRENCY) {
    return { available: false, reason: `Git 只读扫描并发已达上限 (${MAX_GIT_CONCURRENCY})` };
  }

  activeGitScans += 1;
  try {
    const run = spawnSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-b'], {
      cwd: resolved,
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      shell: false,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });

    if (run.error) {
      return { available: false, reason: run.error.message || '无法调用 git' };
    }
    if (run.status !== 0) {
      return { available: false, reason: '非 Git 仓库或状态不可用' };
    }

    const lines = String(run.stdout || '')
      .split(/\r?\n/)
      .filter((l) => l.length > 0);

    let branch = 'unknown';
    let staged = 0;
    let modified = 0;
    let untracked = 0;
    const files = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        branch = line.slice(3).split('...')[0].trim() || 'HEAD';
        continue;
      }
      const x = line[0] || ' ';
      const y = line[1] || ' ';
      const filePart = line.slice(3).trim();
      if (x === '?' && y === '?') {
        untracked += 1;
      } else {
        if (x !== ' ' && x !== '?') staged += 1;
        if (y !== ' ' && y !== '?') modified += 1;
      }
      if (files.length < 20 && filePart) {
        files.push({ status: `${x}${y}`, path: filePart });
      }
    }

    return {
      available: true,
      workspacePath: resolved,
      branch,
      clean: staged === 0 && modified === 0 && untracked === 0,
      staged,
      modified,
      untracked,
      files,
    };
  } finally {
    activeGitScans = Math.max(0, activeGitScans - 1);
  }
}

function resolveTranscriptPath(opts = {}) {
  if (opts.transcriptPath) return path.resolve(opts.transcriptPath);
  const cid = String(opts.conversationId || '').trim();
  if (!cid) return '';
  const agyRoot = path.resolve(opts.agyRoot || path.join(os.homedir(), '.gemini', 'antigravity'));
  const logsDir = path.join(agyRoot, 'brain', cid, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = path.join(logsDir, name);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) return candidate;
  }
  return path.join(logsDir, 'transcript_full.jsonl');
}

function formatReceiptMarkdown(receipt) {
  const lines = [];
  lines.push(`### 交付回执 ReceiptV1 · ${receipt.verdictLabel}`);
  lines.push(`- **会话 ID**：\`${receipt.conversationId || '未指定'}\``);
  lines.push(`- **校验结论**：\`${receipt.verdict}\` — ${receipt.summary}`);
  if (receipt.lastVerification) {
    const v = receipt.lastVerification;
    lines.push(
      `- **最近校验命令**：\`${v.commandRedacted || '(未知命令)'}\`（退出码 \`${
        v.exitCode === null ? '未知' : v.exitCode
      }\`${v.maskedExitCode ? '，⚠️ 存在掩码' : ''}）`
    );
    if (v.maskReasons?.length > 0) {
      lines.push(`  - 掩码原因：${v.maskReasons.join('；')}`);
    }
  }
  if (receipt.editedAfterTest.length > 0 || receipt.diskModifiedAfterTest.length > 0) {
    const touched = [...new Set([...receipt.editedAfterTest, ...receipt.diskModifiedAfterTest])];
    lines.push(`- **测后修改文件**：${touched.map((p) => `\`${p}\``).join('、')}`);
  }
  if (receipt.git?.available) {
    lines.push(
      `- **Git 工作区**：分支 \`${receipt.git.branch}\`（已暂存 ${receipt.git.staged} / 未暂存 ${receipt.git.modified} / 未追踪 ${receipt.git.untracked}）`
    );
  }
  return lines.join('\n');
}

/**
 * 生成基于客观退出码与测后变更核验的交付回执 ReceiptV1。
 * @param {{
 *   conversationId?: string,
 *   transcriptPath?: string,
 *   workspacePath?: string,
 *   agyRoot?: string,
 *   maxBytes?: number,
 *   checkDiskMtime?: boolean
 * }} [opts]
 */
export function generateReceiptV1(opts = {}) {
  const conversationId = String(opts.conversationId || '').trim();
  const transcriptPath = resolveTranscriptPath(opts);
  const parsed = transcriptPath
    ? readTranscriptForReceipt(transcriptPath, { maxBytes: opts.maxBytes })
    : { found: false, truncated: false, commands: [], edits: [], tokenUsage: null };

  const evalRes = evaluateVerificationState({
    commands: parsed.commands,
    edits: parsed.edits,
    checkDiskMtime: opts.checkDiskMtime,
  });

  const git = opts.workspacePath ? collectGitSnapshot(opts.workspacePath) : null;

  let summary = '';
  if (!parsed.found) {
    summary = '未找到会话转录文件，无法核验命令退出码。';
  } else if (evalRes.verdict === 'verified') {
    summary = `末次校验命令退出码为 0，无掩码且测后无文件修改（共观测 ${parsed.commands.length} 条命令）。`;
  } else if (evalRes.verdict === 'unverified_after_edit') {
    const count = new Set([...evalRes.editedAfterTest, ...evalRes.diskModifiedAfterTest]).size;
    summary = `虽然上轮校验返回 0，但测后仍有 ${count} 个文件发生变更，需重跑测试确认。`;
  } else if (evalRes.verdict === 'unverified') {
    summary =
      evalRes.lastVerification?.exitCode === null
        ? '最近校验命令尚无退出码记录。'
        : `退出码虽为 0 但存在掩码风险：${(evalRes.lastVerification?.maskReasons || []).join('；')}`;
  } else if (evalRes.verdict === 'failed') {
    summary = `最近校验命令退出码为 ${evalRes.lastVerification?.exitCode}，存在未通过项。`;
  } else {
    summary = '转录窗口内未观测到 run_command 调用。';
  }

  const receipt = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    conversationId,
    transcriptFound: parsed.found,
    truncated: parsed.truncated,
    verdict: evalRes.verdict,
    verdictLabel: evalRes.verdictLabel,
    summary,
    lastVerification: evalRes.lastVerification,
    commands: parsed.commands.slice(-20),
    edits: parsed.edits.slice(-25),
    editedAfterTest: evalRes.editedAfterTest,
    diskModifiedAfterTest: evalRes.diskModifiedAfterTest,
    git,
    tokenUsage: parsed.tokenUsage,
    markdown: '',
  };
  receipt.markdown = formatReceiptMarkdown(receipt);
  return receipt;
}
