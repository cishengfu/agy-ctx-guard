import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existingChild, isConversationId } from './observer-paths.mjs';

const require = createRequire(import.meta.url);

let cachedDatabaseSync;
function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = require('node:sqlite');
    cachedDatabaseSync = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const MAX_FINGERPRINT_CACHE = 200;
const MAX_DEEP_SCAN_DBS = 15;
const MAX_COMMAND_PREVIEW = 160;
const STALLED_RECENT_WINDOW_MS = 30 * 60 * 1000;

const PRIORITY_BASE = {
  lock: 100,
  approval: 90,
  question: 85,
  stalled: 70,
  running: 50,
};

const observerCache = new Map();
let consecutiveDriftErrors = 0;
let lastDriftReason = '';

/**
 * 重置模块级指纹缓存与合约漂移计数（供单测隔离使用）。
 */
export function resetObserverState() {
  observerCache.clear();
  consecutiveDriftErrors = 0;
  lastDriftReason = '';
}

function setFingerprintCache(key, fingerprint, value) {
  if (observerCache.size >= MAX_FINGERPRINT_CACHE && !observerCache.has(key)) {
    const oldestKey = observerCache.keys().next().value;
    if (oldestKey !== undefined) observerCache.delete(oldestKey);
  }
  observerCache.set(key, { fingerprint, value });
}

function getDbFingerprint(dbPath) {
  const mainStat = fs.lstatSync(dbPath, { throwIfNoEntry: false });
  if (!mainStat || mainStat.isSymbolicLink() || !mainStat.isFile()) return null;
  const walStat = fs.lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false });
  const shmStat = fs.lstatSync(`${dbPath}-shm`, { throwIfNoEntry: false });
  // SQLite 会自行打开 sidecar；遇到非普通文件的 sidecar 时直接跳过，避免交由 SQLite 打开。
  if ([walStat, shmStat].some((stat) => stat && !stat.isFile())) return null;
  const walSize = walStat && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.size : 0;
  const walMtime = walStat && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.mtimeMs : 0;
  const shmSize = shmStat && !shmStat.isSymbolicLink() && shmStat.isFile() ? shmStat.size : 0;
  const hasActiveWal = walSize > 0 || shmSize > 0;
  return {
    hasActiveWal,
    fingerprint: `${mainStat.size}:${mainStat.mtimeMs}:${walSize}:${walMtime}:${shmSize}`,
  };
}

/**
 * 按只读安全模式打开 SQLite 数据库：空闲库走 ?immutable=1（零 sidecar 污染），活跃 WAL 库设 busy_timeout=150。
 * @param {string} dbPath
 * @returns {{ db: import('node:sqlite').DatabaseSync, mode: 'immutable' | 'wal-readonly' } | null}
 */
export function openReadOnlyDb(dbPath) {
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;

  const meta = getDbFingerprint(dbPath);
  if (!meta) return null;

  const resolved = path.resolve(dbPath);
  if (!meta.hasActiveWal) {
    const uri = `${pathToFileURL(resolved).href}?immutable=1`;
    const db = new DatabaseSync(uri, { readOnly: true, timeout: 150 });
    return { db, mode: 'immutable' };
  }

  const db = new DatabaseSync(resolved, { readOnly: true, timeout: 150 });
  try {
    db.exec('PRAGMA busy_timeout = 150');
  } catch {
    // 部分构建下 PRAGMA 失败时仍继续只读查询
  }
  return { db, mode: 'wal-readonly' };
}

/**
 * 对文本执行原地局部凭据脱敏，保留命令前缀与正常文本可读性。
 * @param {string} value
 * @returns {string}
 */
export function redactSensitiveText(value) {
  if (typeof value !== 'string' || !value) return '';
  let out = value;

  // PEM 私钥块
  out = out.replace(
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g,
    '[REDACTED]'
  );

  // URL user:pass@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1$2:[REDACTED]@');

  // curl/wget -H/--header 敏感请求头（保留 Accept 等普通请求头）
  out = out.replace(
    /(-H|--header)(?:\s*=\s*|\s*)(["'])((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|private[-_]?token|x-auth-token|x-access-token|x-secret(?:-key)?|x-csrf-token|x-xsrf-token|(?:x-|auth[-_]?|access[-_]?|secret[-_]?)[\w-]*(?:key|token|secret|auth|pass(?:word|wd|phrase)?|credential|cookie|session))\s*:\s*)(?:\\.|(?!\2)[^\\])*\2/gi,
    '$1 $2$3[REDACTED]$2'
  );

  // 独立 Cookie 头可含多组分号分隔的键值，保留后续命令与其他诊断行。
  out = out.replace(/\b((?:cookie|set-cookie)[ \t]*:[ \t]*)(?:[^\s"';,}=]+[ \t]*=[ \t]*)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"';,}]+)(?:[ \t]*;[ \t]*[^\s"';,}=]+[ \t]*=[ \t]*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"';,}]*))*/gi, '$1[REDACTED]');
  // 独立敏感请求头或 Bearer / Basic（Basic 收紧为 Authorization: Basic ... 或 >=12 位 Base64）
  out = out.replace(
    /\b((?:authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|private[-_]?token)\s*:\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|[^\s"';,}]+)/gi,
    '$1[REDACTED]'
  );
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]');

  // 常见密钥前缀与 JWT
  out = out.replace(
    /\b(?:gh[pousr]_|github_pat_|sk[-_](?:proj-|live_|test_)?|hf_|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}/g,
    '[REDACTED]'
  );
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]');

  // JSON / JS 引号键值中的敏感字段（覆盖含空格的密钥值）
  out = out.replace(
    /((["'])(?:[\w.-]*(?:token|secret|password|passwd|passphrase|cookie|authorization|credential|session[-_]?id)|(?:x-|api[-_]?|private[-_]?|access[-_]?|signing[-_]?)[\w.-]*key)\2\s*:\s*)(["'])(?:\\.|(?!\3)[^\\])*\3/gi,
    '$1$3[REDACTED]$3'
  );

  // CLI 显式凭据参数
  out = out.replace(
    /(--?(?:token|api[-_]?key|secret|password|passwd|passphrase|auth[-_]?token|authorization|cookie|session[-_]?id))(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
    '$1 [REDACTED]'
  );

  // curl/wget -u / -U / -b / --user / --proxy-user（限定工具作用域，避免误伤 git push -u / checkout -b）
  out = out.replace(/\b(?:curl|wget)(?:\.exe)?\b[^\r\n;|&]*/gi, (segment) =>
    segment.replace(
      /(^|\s)(-[uUb]|--(?:user|proxy-user))(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
      '$1$2 [REDACTED]'
    )
  );

  // mysql/mysqldump/redis-cli/sshpass/docker login 密码参数
  out = out.replace(/\b(?:mysql|mysqldump|redis-cli|sshpass|docker\s+login)\b[^\r\n;|&]*/gi, (segment) =>
    segment.replace(/(^|\s)(-[paw])(?:\s*(?:"[^"]*"|'[^']*'|\S+)|(?=\S)[^\s"']+)/g, '$1$2 [REDACTED]')
  );

  // ENV 变量 / URL 查询参数等 key=value（含小写 access_token= 与大写 *AUTH*=）
  out = out.replace(
    /\b([a-zA-Z0-9_]*(?:token|secret|password|passwd|passphrase|credential|api[-_]?key|private[-_]?key|access[-_]?key|signing[-_]?key|session[-_]?id)[a-zA-Z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s&"';]+)/gi,
    '$1=[REDACTED]'
  );
  out = out.replace(
    /\b([A-Z0-9_]*AUTH[A-Z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s&"';]+)/g,
    '$1=[REDACTED]'
  );

  return out;
}

/**
 * 对命令行预览文本执行严格密钥脱敏与长度裁剪，避免敏感凭据出现在收件箱或日志中。
 * @param {string} text
 * @returns {string}
 */
export function redactCommandText(text) {
  if (typeof text !== 'string') return '';
  const out = redactSensitiveText(text).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  return out.length > MAX_COMMAND_PREVIEW ? `${out.slice(0, MAX_COMMAND_PREVIEW - 1)}…` : out;
}

function decodeBlobText(blob) {
  if (!blob) return '';
  if (typeof blob === 'string') return blob;
  try {
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
    // 剥离二进制控制符，保留可打印 ASCII 与中文字符
    return buf.toString('utf8').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ');
  } catch {
    return '';
  }
}

function extractCommandLinePreview(text) {
  const jsonMatch = text.match(/"CommandLine"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (jsonMatch) {
    try {
      return redactCommandText(JSON.parse(`"${jsonMatch[1]}"`));
    } catch {
      return redactCommandText(jsonMatch[1]);
    }
  }
  return '';
}

function classifyStepRow(row) {
  const payloadText = decodeBlobText(row.step_payload);
  const permText = decodeBlobText(row.permissions);
  const taskText = decodeBlobText(row.task_details);
  const combined = `${payloadText} ${taskText} ${permText}`;

  const isDaemon =
    /"IsDaemon"\s*:\s*true/i.test(combined) ||
    /\bisDaemon\b\s*[:=]\s*true/i.test(combined);
  const isTimer =
    isDaemon ||
    /\bschedule\b/.test(payloadText) &&
      (/"DurationSeconds"\s*:/.test(payloadText) || /"CronExpression"\s*:/.test(payloadText));

  let kind = 'bg-wait';
  if (isTimer) {
    kind = 'timer';
  } else if (/\b(invoke_subagent|send_message|manage_subagents)\b/.test(payloadText)) {
    kind = 'subagent';
  } else if (/\brun_command\b/.test(payloadText) || /"CommandLine"\s*:/.test(payloadText)) {
    kind = 'command';
  } else if (/\b(browser|run_workflow|swarm)\b/.test(payloadText)) {
    kind = 'orbit';
  } else if (/\b(ask_question|manage_task)\b/.test(payloadText)) {
    kind = 'bg-wait';
  }

  const isQuestion = /\bask_question\b/.test(payloadText);
  const isLock = /\b(?:index\.lock|SQLITE_BUSY|lock(?:ed)?\s+by|waiting\s+for\s+lock)\b/i.test(combined);
  const needsApproval =
    Number(row.status) === 8 ||
    (/permission|approval|waiting_for_user/i.test(permText) && Number(row.status) !== 3);

  const preview = kind === 'command' ? extractCommandLinePreview(payloadText) : '';

  return {
    idx: Number(row.idx) || 0,
    stepType: Number(row.step_type) || 0,
    status: Number(row.status) || 0,
    hasSubtrajectory: Boolean(row.has_subtrajectory),
    kind,
    isDaemon,
    isQuestion,
    isLock,
    needsApproval,
    preview,
  };
}

/**
 * 只读检查单会话 SQLite 数据库中处于活跃/待确认态（status IN (1, 2, 8)）的步骤。
 * @param {string} convDbPath
 * @param {{ useCache?: boolean }} [opts]
 */
export function inspectConversationSteps(convDbPath, opts = {}) {
  const meta = getDbFingerprint(convDbPath);
  if (!meta) {
    return { exists: false, openMode: null, activeSteps: [], skippedTimersCount: 0, error: null };
  }

  const cacheKey = `conv:${path.resolve(convDbPath)}`;
  if (opts.useCache !== false) {
    const cached = observerCache.get(cacheKey);
    if (cached && cached.fingerprint === meta.fingerprint) {
      return cached.value;
    }
  }

  let opened = null;
  try {
    opened = openReadOnlyDb(convDbPath);
    if (!opened) {
      return {
        exists: true,
        openMode: null,
        activeSteps: [],
        skippedTimersCount: 0,
        error: '当前 Node 运行时不支持 node:sqlite',
      };
    }

    const rows = opened.db
      .prepare(
        'SELECT idx, step_type, status, has_subtrajectory, permissions, task_details, step_payload FROM steps WHERE status IN (1, 2, 8) ORDER BY idx DESC LIMIT 24'
      )
      .all();

    const activeSteps = [];
    let skippedTimersCount = 0;
    for (const row of rows) {
      const parsed = classifyStepRow(row);
      if (parsed.kind === 'timer' || parsed.isDaemon) {
        skippedTimersCount += 1;
      }
      activeSteps.push(parsed);
    }

    const result = {
      exists: true,
      openMode: opened.mode,
      activeSteps,
      skippedTimersCount,
      error: null,
    };
    setFingerprintCache(cacheKey, meta.fingerprint, result);
    return result;
  } catch (err) {
    return {
      exists: true,
      openMode: opened?.mode || null,
      activeSteps: [],
      skippedTimersCount: 0,
      error: err?.message || '无法读取步骤库',
    };
  } finally {
    try {
      opened?.db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function parseWorkspaceUris(rawUris) {
  if (!rawUris) return { workspace: '', workspacePath: '' };
  let arr = [];
  if (Array.isArray(rawUris)) {
    arr = rawUris;
  } else if (typeof rawUris === 'string') {
    try {
      const parsed = JSON.parse(rawUris);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      if (rawUris.startsWith('file://')) arr = [rawUris];
    }
  }
  const raw = arr.find((u) => typeof u === 'string' && u.trim());
  if (!raw) return { workspace: '', workspacePath: '' };
  const first = redactSensitiveText(raw);
  try {
    const parsedUrl = new URL(first);
    if (parsedUrl.protocol === 'file:') {
      if (parsedUrl.hostname && parsedUrl.hostname !== 'localhost') return { workspace: '', workspacePath: '' };
      let fsPath = decodeURIComponent(parsedUrl.pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(fsPath)) {
        fsPath = fsPath.slice(1);
      }
      fsPath = path.normalize(fsPath);
      const redactedFsPath = redactSensitiveText(fsPath);
      const base = path.basename(redactedFsPath) || redactedFsPath;
      // 若 URI 自身携带凭据或路径被脱敏，不返回可用于磁盘/Git 探测的 workspacePath
      if (first !== raw || redactedFsPath !== fsPath) {
        return { workspace: base, workspacePath: '' };
      }
      return { workspace: base, workspacePath: fsPath };
    }
  } catch {
    // 非标准 URL 兜底
  }
  return { workspace: path.basename(first) || first, workspacePath: '' };
}

function findTranscriptPath(agyRoot, cid) {
  if (!isConversationId(cid)) return '';
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = existingChild(agyRoot, 'brain', cid, '.system_generated', 'logs', name);
    if (!candidate) continue;
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      return candidate;
    }
  }
  return '';
}

function isDriftError(err) {
  const msg = String(err?.message || err || '');
  return /no such table|no such column|SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed/i.test(msg);
}

/**
 * 只读扫描本机 Antigravity SQLite 对话摘要与活跃会话步骤，生成待决策哨戒收件箱。
 * @param {{
 *   agyRoot?: string,
 *   limit?: number,
 *   stalledMinutes?: number,
 *   now?: number,
 *   workspaceFilter?: string
 * }} [opts]
 */
export function scanSentinelInbox(opts = {}) {
  const agyRoot = path.resolve(opts.agyRoot || path.join(os.homedir(), '.gemini', 'antigravity'));
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 30));
  const stalledMinutes = Math.max(1, Number(opts.stalledMinutes) || 5);
  const stalledThresholdMs = stalledMinutes * 60 * 1000;
  const nowMs = Number(opts.now) || Date.now();
  const workspaceFilter = String(opts.workspaceFilter || '').trim().toLowerCase();

  const DatabaseSync = getDatabaseSync();
  const summariesDbPath = path.join(agyRoot, 'conversation_summaries.db');

  const baseResult = {
    schemaVersion: 1,
    scannedAt: new Date(nowMs).toISOString(),
    agyRoot,
    sqliteAvailable: Boolean(DatabaseSync),
    safeMode: {
      active: consecutiveDriftErrors >= 2,
      reason: consecutiveDriftErrors >= 2 ? lastDriftReason : '',
      consecutiveErrors: consecutiveDriftErrors,
    },
    stats: {
      totalSummaries: 0,
      runningCount: 0,
      inboxCount: 0,
      approvalCount: 0,
      questionCount: 0,
      stalledCount: 0,
      lockCount: 0,
      subagentCount: 0,
      skippedTimersCount: 0,
    },
    inbox: [],
    activeSessions: [],
  };

  if (!DatabaseSync) {
    return baseResult;
  }

  let openedSum = null;
  let rows = [];
  try {
    openedSum = openReadOnlyDb(summariesDbPath);
    if (!openedSum) {
      return baseResult;
    }

    rows = openedSum.db
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time, workspace_uris,
                status, agent_name, parent_conversation_id, nesting_depth,
                not_fully_idle, killed
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT 40`
      )
      .all();

    consecutiveDriftErrors = 0;
    lastDriftReason = '';
    baseResult.safeMode = { active: false, reason: '', consecutiveErrors: 0 };
  } catch (err) {
    if (isDriftError(err)) {
      consecutiveDriftErrors += 1;
      lastDriftReason = `SQLite 合约异常（${err?.message || '未知表结构错误'}）`;
    } else {
      lastDriftReason = err?.message || '读取摘要库失败';
    }
    baseResult.safeMode = {
      active: consecutiveDriftErrors >= 2,
      reason: lastDriftReason,
      consecutiveErrors: consecutiveDriftErrors,
    };
    return baseResult;
  } finally {
    try {
      openedSum?.db?.close();
    } catch {
      // 忽略关闭异常
    }
  }

  baseResult.stats.totalSummaries = rows.length;
  let deepScanned = 0;
  const inboxItems = [];
  const sessions = [];

  for (const row of rows) {
    const cid = String(row.conversation_id || '').trim();
    if (!isConversationId(cid)) continue;

    const wsInfo = parseWorkspaceUris(row.workspace_uris);
    if (workspaceFilter) {
      const hay = `${wsInfo.workspace} ${wsInfo.workspacePath}`.toLowerCase();
      if (!hay.includes(workspaceFilter)) continue;
    }

    const updatedMs = Date.parse(String(row.last_modified_time || '')) || 0;
    const ageMs = updatedMs > 0 ? Math.max(0, nowMs - updatedMs) : 0;
    const isKilled = Boolean(row.killed);
    const isRunning =
      !isKilled &&
      (Boolean(row.not_fully_idle) || String(row.status || '').toUpperCase().includes('RUNNING'));
    const isSubagent = Boolean(row.parent_conversation_id) || Number(row.nesting_depth) > 0;
    const transcriptPath = findTranscriptPath(agyRoot, cid);

    let stepReport = null;
    const shouldInspectSteps =
      !isKilled && deepScanned < MAX_DEEP_SCAN_DBS && (isRunning || ageMs <= STALLED_RECENT_WINDOW_MS);

    if (shouldInspectSteps) {
      const convDbPath = existingChild(agyRoot, 'conversations', `${cid}.db`);
      if (convDbPath) {
        deepScanned += 1;
        stepReport = inspectConversationSteps(convDbPath);
        baseResult.stats.skippedTimersCount += stepReport.skippedTimersCount || 0;
      }
    }

    const activeSteps = stepReport?.activeSteps || [];
    const nonTimerSteps = activeSteps.filter((s) => s.kind !== 'timer' && !s.isDaemon);
    const hasOnlyTimers = activeSteps.length > 0 && nonTimerSteps.length === 0;

    if (isRunning) baseResult.stats.runningCount += 1;
    if (isSubagent && isRunning) baseResult.stats.subagentCount += 1;

    const safeCid = redactSensitiveText(cid);
    const sessionSummary = {
      conversationId: safeCid,
      title: redactSensitiveText(String(row.title || '').trim()) || `会话 ${safeCid.slice(0, 8)}`,
      workspace: wsInfo.workspace || '未绑定工作区',
      workspacePath: wsInfo.workspacePath,
      status: isKilled ? 'killed' : isRunning ? 'running' : 'idle',
      stepCount: Number(row.step_count) || 0,
      lastModifiedTime: row.last_modified_time || '',
      ageMs,
      isSubagent,
      agentName: redactSensitiveText(String(row.agent_name || '').trim()),
      parentConversationId: redactSensitiveText(String(row.parent_conversation_id || '').trim()),
      nestingDepth: Number(row.nesting_depth) || 0,
      hasTranscript: Boolean(transcriptPath),
      transcriptPath: redactSensitiveText(transcriptPath),
      activeStepKinds: [...new Set(activeSteps.map((s) => s.kind))],
      openMode: stepReport?.openMode || null,
    };
    if (sessions.length < limit) {
      sessions.push(sessionSummary);
    }

    // 决定是否进入哨戒收件箱（显式排除仅在跑 schedule/daemon 的情况）
    const lockStep = nonTimerSteps.find((s) => s.isLock);
    const approvalStep = nonTimerSteps.find((s) => s.needsApproval);
    const questionStep = nonTimerSteps.find((s) => s.isQuestion);
    const stalledFlag = !hasOnlyTimers && isRunning && ageMs >= stalledThresholdMs;

    let category = '';
    let summary = '';
    let commandPreview = '';
    let stepKind = nonTimerSteps[0]?.kind || (hasOnlyTimers ? 'timer' : '');

    if (lockStep) {
      category = 'lock';
      summary = '检测到锁竞争或文件占用阻塞，请检查运行进程或工作区锁文件';
      commandPreview = lockStep.preview;
      baseResult.stats.lockCount += 1;
    } else if (approvalStep) {
      category = 'approval';
      summary = '存在等待人工确认/授权的步骤（status=8）';
      commandPreview = approvalStep.preview;
      stepKind = approvalStep.kind;
      baseResult.stats.approvalCount += 1;
    } else if (questionStep) {
      category = 'question';
      summary = '助手正在等待你回答关键问题（ask_question）';
      stepKind = 'bg-wait';
      baseResult.stats.questionCount += 1;
    } else if (stalledFlag) {
      category = 'stalled';
      const mins = Math.floor(ageMs / 60000);
      summary = `会话已静默 ${mins} 分钟仍处于运行态（已排除 schedule/daemon）`;
      commandPreview = nonTimerSteps[0]?.preview || '';
      baseResult.stats.stalledCount += 1;
    } else if (isRunning) {
      category = 'running';
      summary = hasOnlyTimers
        ? '仅定时器/后台守护等待中（不计停滞）'
        : nonTimerSteps[0]?.preview
          ? `执行中：${nonTimerSteps[0].preview}`
          : '会话运行中';
      commandPreview = nonTimerSteps[0]?.preview || '';
    }

    if (category) {
      const priority = PRIORITY_BASE[category] + (isSubagent ? 2 : 0);
      inboxItems.push({
        conversationId: sessionSummary.conversationId,
        title: sessionSummary.title,
        workspace: sessionSummary.workspace,
        workspacePath: sessionSummary.workspacePath,
        category,
        priority,
        stepKind,
        isSubagent,
        agentName: sessionSummary.agentName,
        parentConversationId: sessionSummary.parentConversationId,
        ageMs,
        lastModifiedTime: sessionSummary.lastModifiedTime,
        summary,
        commandPreview,
        hasTranscript: sessionSummary.hasTranscript,
      });
    }
  }

  inboxItems.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.ageMs - b.ageMs;
  });

  baseResult.inbox = inboxItems.slice(0, limit);
  baseResult.stats.inboxCount = baseResult.inbox.length;
  baseResult.activeSessions = sessions;

  return baseResult;
}
