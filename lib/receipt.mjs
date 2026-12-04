import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactCommandText, redactSensitiveText } from './sqlite-observer.mjs';
import { existingChild, isConversationId, isLocalPath } from './observer-paths.mjs';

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
  /(?:^|[\s/\\;|&])(?:node\s+--test|npm(?:\.cmd)?\s+(?:test|run\s+(?:test|build|lint|check|verify|install))|pnpm\s+(?:test|build|lint|check)|yarn\s+(?:test|build|lint|check)|vitest|jest|mocha|ava|tap|pytest|unittest|go\s+test|cargo\s+(?:test|check|build)|mvn\s+test|gradle\s+test|tsc\b|eslint\b|biome\b|ruff\b|mypy\b|(?:install|build-ui|poll-once)\.mjs\b|cutout_logo\.py\b)/i;

const POWERSHELL_HINT_RE =
  /(?:\b(?:Get|Set|Select|Where|ForEach|Sort|Measure|Format|Out|Test|Resolve|Split|Join|ConvertTo|ConvertFrom|Import|Export|Write|New|Remove|Move|Copy|Add)-[A-Z][a-zA-Z]+\b|\$env:|\$LASTEXITCODE\b|\$_\.)/;

const READONLY_EXPLORE_HEAD_RE =
  /^(?:Get-(?:ChildItem|Content|Item|ItemProperty|FileHash|Command|Location|Process|Date)|Where-Object|Select-Object|Select-String|Sort-Object|Measure-Object|Format-(?:Table|List)|Write-Output|Out-String|Out-Null|Test-Path|Resolve-Path|Split-Path|Join-Path|dir|ls|gci|find|rg|grep|cat|type|head|tail|wc|stat|which|where(?:\.exe)?|pwd|echo|git\s+(?:status|log|diff|branch|show|rev-parse|remote|tag|ls-files))\b/i;

const WRITE_OR_SIDE_EFFECT_RE =
  /\b(?:Out-File|Set-Content|Add-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Invoke-WebRequest|curl|wget|rm|mv|cp|mkdir|rmdir|touch|tee|chmod|chown|git\s+(?:add|commit|push|pull|merge|rebase|reset|checkout|switch|clean|stash|init|clone))\b/i;

const VERDICT_LABELS = {
  verified: '✅ 客观验证通过（退出码 0 且测后无改动）',
  unverified_after_edit: '⚠️ 测后曾修改文件（需重新验证）',
  unverified: '⚠️ 退出码被掩码或未产出真实结果',
  failed: '❌ 最近一次校验失败（非 0 退出码）',
  no_commands: 'ℹ️ 会话暂未执行校验或修改命令',
};

let activeGitScans = 0;

function hasUnquotedWriteRedirection(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const prev = i > 0 ? raw[i - 1] : '';
    const next = raw[i + 1] || '';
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
    if (ch === '>') {
      // 允许 2>&1 / 1>&2 / >&2（仅重定向 stderr 到 stdout，不写文件）
      const tail = raw.slice(i, i + 4);
      if (prev === '2' && tail.startsWith('>&1')) continue;
      if (prev === '1' && tail.startsWith('>&2')) continue;
      if (tail.startsWith('>&2') || tail.startsWith('>&1')) continue;
      return true;
    }
  }
  return false;
}

function splitTopLevelSegments(raw) {
  const segments = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] || '';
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
    if (ch === '{') {
      braceDepth += 1;
      continue;
    }
    if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (braceDepth > 0 || parenDepth > 0) continue;

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(raw.slice(start, i).trim());
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === '|' || ch === ';') {
      segments.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = raw.slice(start).trim();
  if (last) segments.push(last);
  return segments.filter(Boolean);
}

function checkReadOnlyExplore(raw, isVerification) {
  if (!raw || isVerification) return false;
  if (hasUnquotedWriteRedirection(raw) || WRITE_OR_SIDE_EFFECT_RE.test(raw)) return false;
  const segments = splitTopLevelSegments(raw);
  if (segments.length === 0) return false;
  return segments.every((seg) => {
    const cleaned = seg
      .replace(/^(?:cd|Set-Location|pushd)\s+[^;|&]+$/i, 'echo ok')
      .replace(/^(?:git\s+-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)/i, 'git ');
    if (/^git\s+(?:status|log|diff|branch|show|rev-parse|remote|tag|ls-files)\b/i.test(cleaned)) {
      return true;
    }
    return READONLY_EXPLORE_HEAD_RE.test(cleaned);
  });
}

/**
 * 分析 Shell 命令中的连接/管道操作符，区分 POSIX / PowerShell 与只读探索命令，避免误报 pipefail。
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

  const shellKind = POWERSHELL_HINT_RE.test(raw) ? 'powershell' : 'posix';
  const isVerification = VERIFICATION_COMMAND_RE.test(raw);
  const isReadOnlyExplore = checkReadOnlyExplore(raw, isVerification);

  const hasPipefail = /\bset\s+-[a-zA-Z]*o\s+pipefail\b|\bset\s+-[a-zA-Z]*e[a-zA-Z]*\s+.*\bpipefail\b|\bset\s+-o\s+pipefail\b/i.test(
    raw
  );

  if (hasOrOr) {
    maskReasons.push('含 || 操作符，可能吞掉前置命令的非 0 退出码');
  }
  if (hasSinglePipe && !isReadOnlyExplore) {
    if (shellKind === 'powershell') {
      if (isVerification) {
        maskReasons.push('PowerShell 管道可能掩盖上游校验命令退出码，建议单独执行或显式检查 $LASTEXITCODE');
      }
    } else if (!hasPipefail) {
      maskReasons.push('含管道 | 且未开启 set -o pipefail，上游命令失败会被末段覆盖');
    }
  }
  if (hasSemicolonWithTrailing && !isReadOnlyExplore) {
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
    isVerification,
    shellKind,
    isReadOnlyExplore,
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
    const createdAt = redactSensitiveText(typeof obj.created_at === 'string' ? obj.created_at : '');
    const createdMs = Date.parse(createdAt) || 0;

    if (type === 'PLANNER_RESPONSE') {
      if (obj.input_tokens != null || obj.cache_read_tokens != null) {
        const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
        const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
        const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
        const total = inputTokens + cacheReadTokens;
        tokenUsage = {
          model: redactSensitiveText(typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown'),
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
                filePath: redactSensitiveText(filePath),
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
 *   workspacePath?: string,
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
  const actionCmds = commands.filter((c) => !c.isReadOnlyExplore);

  if (actionCmds.length === 0) {
    // 全部都是只读查看/检索命令：未改代码时不误判为未验证，改过代码则提示补跑校验
    if (edits.length > 0) {
      return {
        verdict: 'unverified_after_edit',
        verdictLabel: VERDICT_LABELS.unverified_after_edit,
        lastVerification: null,
        editedAfterTest: [...new Set(edits.map((e) => e.filePath).filter(Boolean))],
        diskModifiedAfterTest: [],
        exploreOnly: true,
      };
    }
    return {
      verdict: 'no_commands',
      verdictLabel: VERDICT_LABELS.no_commands,
      lastVerification: null,
      editedAfterTest: [],
      diskModifiedAfterTest: [],
      exploreOnly: true,
    };
  }

  const lastCheck =
    verificationCmds.length > 0
      ? verificationCmds[verificationCmds.length - 1]
      : actionCmds[actionCmds.length - 1];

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
      if (!isLocalPath(ed.filePath)) continue;
      const candidate = input.workspacePath
        ? existingChild(input.workspacePath, ed.filePath)
        : path.isAbsolute(ed.filePath) ? ed.filePath : '';
      if (!candidate) continue;
      let stat;
      try {
        stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      } catch {
        continue; // 旧转录中的文件可能已移动或不可访问。
      }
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
    exploreOnly: false,
  };
}

function runReadOnlyGit(repoPath, args) {
  // 仅从运行时 PATH 解析 git，不以调用方工作区作为 cwd。
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // 清除外层 Git Hook 可能导出的仓库定位环境变量。
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) {
    delete env[key];
  }
  return spawnSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
    cwd: path.dirname(process.execPath),
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
    shell: false,
    env,
  });
}

function inspectSingleGitRepo(repoPath) {
  // status 可能触发 fsmonitor 或 filter.<name>.clean/process 外部程序；
  // 先只读枚举过滤驱动前缀并在本次调用内禁用。
  const drivers = runReadOnlyGit(repoPath, [
    'config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process)$',
  ]);
  if (drivers.error || ![0, 1].includes(drivers.status)) {
    return { available: false, reason: '无法只读检查 Git 配置' };
  }
  const options = ['-c', 'core.fsmonitor=false'];
  const prefixes = new Set(String(drivers.stdout || '').split('\0').filter(Boolean)
    .map((key) => key.slice(0, key.lastIndexOf('.'))));
  for (const prefix of prefixes) {
    options.push('-c', prefix + '.clean=', '-c', prefix + '.process=', '-c', prefix + '.required=true');
  }
  // 不进入子模块工作树执行辅助程序；随后通过只读索引检查区分“无子模块”与“含子模块降级”。
  const run = runReadOnlyGit(repoPath, [
    ...options, 'status', '--porcelain=v1', '-b', '--ignore-submodules=dirty', '--', '.',
  ]);

  if (run.error) {
    return { available: false, reason: '无法调用 git' };
  }
  if (run.status !== 0) {
    return { available: false, reason: '非 Git 仓库或状态不可用' };
  }

  const index = runReadOnlyGit(repoPath, ['ls-files', '-z', '--stage', '--', '.']);
  if (index.error || index.status !== 0) {
    return { available: false, reason: '无法只读确认 Git 索引范围' };
  }
  if (/(?:^|\0|\r?\n)160000(?:\s|$)/.test(index.stdout || '')) {
    return { available: false, reason: '所选范围包含 Git 子模块，未启动子模块辅助程序，无法确认完整工作区状态' };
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
      files.push({ status: `${x}${y}`, path: redactSensitiveText(filePart) });
    }
  }

  return {
    available: true,
    workspacePath: redactSensitiveText(repoPath),
    branch: redactSensitiveText(branch),
    clean: staged === 0 && modified === 0 && untracked === 0,
    staged,
    modified,
    untracked,
    files,
  };
}

/**
 * 严格只读扫描 Git 工作区状态（使用 --no-optional-locks 绝不争抢 .git/index.lock）。
 * 若传入路径为多仓父目录，则顺带只读扫描 1 层子目录中的 Git 仓库。
 * @param {string} workspacePath
 */
export function collectGitSnapshot(workspacePath) {
  if (!isLocalPath(workspacePath)) {
    return { available: false, reason: '未提供工作区路径' };
  }
  let resolved;
  try {
    resolved = fs.realpathSync.native(path.resolve(workspacePath));
    if (!isLocalPath(resolved) || !fs.statSync(resolved).isDirectory()) resolved = '';
  } catch {
    resolved = '';
  }
  if (!resolved) {
    return { available: false, reason: '工作区目录不存在或不可访问' };
  }
  if (activeGitScans >= MAX_GIT_CONCURRENCY) {
    return { available: false, reason: `Git 只读扫描并发已达上限 (${MAX_GIT_CONCURRENCY})` };
  }

  activeGitScans += 1;
  try {
    const direct = inspectSingleGitRepo(resolved);
    if (direct.available) return direct;
    if (fs.lstatSync(path.join(resolved, '.git'), { throwIfNoEntry: false })) return direct;
    const enclosing = runReadOnlyGit(resolved, ['rev-parse', '--is-inside-work-tree']);
    if (enclosing.status === 0 && String(enclosing.stdout).trim() === 'true') return direct;

    // 多仓父目录兜底：仅扫描 1 层非隐藏、非 node_modules、非符号链接子目录（最多 20 个仓库）
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const repos = [];
    for (const entry of entries) {
      if (repos.length >= 20) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const subPath = path.join(resolved, entry.name);
      const gitMarker = fs.lstatSync(path.join(subPath, '.git'), { throwIfNoEntry: false });
      if (!gitMarker || gitMarker.isSymbolicLink()) continue;
      const subSnap = inspectSingleGitRepo(subPath);
      if (!subSnap.available) {
        return { available: false, reason: `子仓 ${redactSensitiveText(entry.name)} 未完成只读检查：${subSnap.reason}` };
      }
      repos.push({ name: redactSensitiveText(entry.name), ...subSnap });
    }

    if (repos.length > 0) {
      const dirtyCount = repos.filter((r) => !r.clean).length;
      return {
        available: true,
        isMultiRepo: true,
        workspacePath: redactSensitiveText(resolved),
        repoCount: repos.length,
        dirtyCount,
        clean: dirtyCount === 0,
        repos,
      };
    }

    return { available: false, reason: '非 Git 仓库且一层子目录未发现 Git 仓库' };
  } finally {
    activeGitScans = Math.max(0, activeGitScans - 1);
  }
}

function resolveTranscriptPath(opts = {}) {
  if (opts.transcriptPath) return path.resolve(opts.transcriptPath);
  const cid = String(opts.conversationId || '').trim();
  if (!isConversationId(cid)) return '';
  const agyRoot = path.resolve(opts.agyRoot || path.join(os.homedir(), '.gemini', 'antigravity'));
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = existingChild(agyRoot, 'brain', cid, '.system_generated', 'logs', name);
    if (!candidate) continue;
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) return candidate;
  }
  return '';
}

function formatReceiptMarkdown(receipt) {
  const lines = [];
  lines.push(`### 交付回执 ReceiptV1 · ${receipt.verdictLabel}`);
  lines.push(`- **会话 ID**：\`${receipt.conversationId || '未指定'}\``);
  lines.push(`- **大白话结论**：${receipt.plainSummary || receipt.summary}`);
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
    if (receipt.git.isMultiRepo) {
      lines.push(
        `- **多仓父目录 Git**：共 ${receipt.git.repoCount} 个子仓（${
          receipt.git.clean ? '全部干净' : `${receipt.git.dirtyCount} 个有未提交改动`
        }）`
      );
      for (const repo of receipt.git.repos || []) {
        lines.push(
          `  - \`${repo.name}\`（\`${repo.branch}\`）：${
            repo.clean ? '干净' : `暂存 ${repo.staged} / 未暂存 ${repo.modified} / 未追踪 ${repo.untracked}`
          }`
        );
      }
    } else {
      lines.push(
        `- **Git 工作区**：分支 \`${receipt.git.branch}\`（已暂存 ${receipt.git.staged} / 未暂存 ${receipt.git.modified} / 未追踪 ${receipt.git.untracked}）`
      );
    }
  } else if (receipt.git?.reason) {
    lines.push(`- **Git 工作区**：${receipt.git.reason}`);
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
  const conversationId = redactSensitiveText(String(opts.conversationId || '').trim());
  const transcriptPath = resolveTranscriptPath(opts);
  const parsed = transcriptPath
    ? readTranscriptForReceipt(transcriptPath, { maxBytes: opts.maxBytes })
    : { found: false, truncated: false, commands: [], edits: [], tokenUsage: null };

  const evalRes = evaluateVerificationState({
    commands: parsed.commands,
    edits: parsed.edits,
    checkDiskMtime: opts.workspacePath && !isLocalPath(opts.workspacePath) ? false : opts.checkDiskMtime,
    workspacePath: opts.workspacePath && isLocalPath(opts.workspacePath) ? path.resolve(opts.workspacePath) : '',
  });

  const git = opts.workspacePath ? collectGitSnapshot(opts.workspacePath) : null;

  const commandStats = {
    total: parsed.commands.length,
    verification: parsed.commands.filter((c) => c.isVerification).length,
    explore: parsed.commands.filter((c) => c.isReadOnlyExplore).length,
    action: parsed.commands.filter((c) => !c.isReadOnlyExplore).length,
  };

  let summary = '';
  let plainSummary = '';
  if (!parsed.found) {
    summary = '未找到会话转录文件，无法核验命令退出码。';
    plainSummary = '没找到该会话的执行日志，暂时无法核验跑没跑过测试。';
  } else if (evalRes.verdict === 'verified') {
    summary = `末次校验命令退出码为 0，无掩码且测后无文件修改（共观测 ${commandStats.total} 条命令，其中只读探索 ${commandStats.explore} 条）。`;
    plainSummary = `放心，最后一次校验命令真实跑通（退出码 0），之后没有再改过代码，可以正常收口。`;
  } else if (evalRes.verdict === 'unverified_after_edit') {
    const count = new Set([...evalRes.editedAfterTest, ...evalRes.diskModifiedAfterTest]).size;
    summary = evalRes.exploreOnly
      ? `本会话修改了 ${count} 个文件且仅有只读探索命令，尚未执行构建或测试校验。`
      : `虽然上轮校验返回 0，但测后仍有 ${count} 个文件发生变更，需重跑测试确认。`;
    plainSummary = evalRes.exploreOnly
      ? `改过 ${count} 个文件，但还没跑构建或单测，建议先跑一次校验再交差。`
      : `跑完测试后又改了 ${count} 个文件，需要重跑一次测试才算最终通过。`;
  } else if (evalRes.verdict === 'unverified') {
    summary =
      evalRes.lastVerification?.exitCode === null
        ? '最近校验命令尚无退出码记录。'
        : `退出码虽为 0 但存在掩码风险：${(evalRes.lastVerification?.maskReasons || []).join('；')}`;
    plainSummary =
      evalRes.lastVerification?.exitCode === null
        ? '最近一条校验命令还在跑或没记下退出码，暂不能确认结果。'
        : `校验命令虽然显示退出码 0，但写法可能盖住了真实失败（${(evalRes.lastVerification?.maskReasons || []).join('；')}），建议单独重跑一次。`;
  } else if (evalRes.verdict === 'failed') {
    summary = `最近校验命令退出码为 ${evalRes.lastVerification?.exitCode}，存在未通过项。`;
    plainSummary = `最后一次校验没通过（退出码 ${evalRes.lastVerification?.exitCode}），需要先修掉报错。`;
  } else if (evalRes.exploreOnly && commandStats.explore > 0) {
    summary = `转录窗口内仅观测到 ${commandStats.explore} 条只读查看/检索命令，未执行修改或校验脚本。`;
    plainSummary = `本会话只做了 ${commandStats.explore} 次只读查看/搜索，没有改代码，也没有测试需要验证。`;
  } else {
    summary = '转录窗口内未观测到 run_command 调用。';
    plainSummary = '这个会话里没有跑过终端命令。';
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
    plainSummary,
    commandStats,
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
