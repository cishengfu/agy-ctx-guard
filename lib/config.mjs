import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWithStateLock } from './state-lock.mjs';

export const DEFAULT_CONFIG = {
  schemaVersion: 1,
  deliveryMode: 'ai',
  comfortCap: 400000,
  stalledMinutes: 5,
  thresholds: {
    yellow: 0.6,
    orange: 0.75,
    red: 0.9,
  },
  yellowStepDeltaPct: 0.1,
  orangeStepDeltaPct: 0.08,
  redAiIntervalTurns: 2,
  enableUserBanner: true,
  enableAiNotice: true,
  enableCompactReliefBanner: true,
  modelWindows: {
    'gemini-4': 512000,
    'gemini-3': 1000000,
    'gemini-2.5': 1000000,
    'gemini-2': 1000000,
    gemini: 512000,
    claude: 200000,
    'gpt-5': 256000,
    codex: 256000,
    qwen: 256000,
    o3: 200000,
    o4: 200000,
    deepseek: 128000,
    default: 200000,
  },
  integrations: {
    agyMemory: 'auto',
    billionContext: 'auto',
  },
};

const MAX_STATE_CONVERSATIONS = 50;
const MAX_SESSION_STATUS_FILES = 24;
const lockWaitWord = new Int32Array(new SharedArrayBuffer(4));
const damagedStates = new WeakMap();

/**
 * 获取个人配置与运行时状态目录（可通过 AGY_CTX_GUARD_HOME 覆写；拒绝设备路径与盘符相对路径）。
 * @returns {string}
 */
export function getDataDir() {
  const override = process.env.AGY_CTX_GUARD_HOME?.trim();
  if (!override) return path.join(os.homedir(), '.agy-ctx-guard');
  const normalized = path.normalize(override);
  if (
    process.platform === 'win32' &&
    (/^\\\\[?.]\\/.test(normalized) || /^[A-Za-z]:(?![\\/])/.test(override))
  ) {
    throw new Error('数据目录不能使用 Windows 设备路径或盘符相对路径。');
  }
  return path.resolve(override);
}

/**
 * 使用临时文件 + 可选 fsync + rename 原子写入文本或二进制内容，避免并发写半截或覆盖原文件。
 * 关键配置/备份默认 sync=true；高频遥测与状态文件可传 sync=false 消除 fsync 写放大。
 * @param {string} filePath
 * @param {string|Buffer} content
 * @param {{ sync?: boolean }} [opts]
 */
export function atomicWriteFile(filePath, content, { sync = true } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  let closed = false;
  let committed = false;
  try {
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(fd, content);
    } else {
      fs.writeFileSync(fd, String(content), 'utf8');
    }
    if (sync) {
      fs.fsyncSync(fd);
    }
    fs.closeSync(fd);
    closed = true;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        committed = true;
        return;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
          Atomics.wait(lockWaitWord, 0, 0, 20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (!closed) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭兜底异常
      }
    }
    if (!committed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理异常，保留原始失败
      }
    }
  }
}

/**
 * 轻量状态文件写锁。超时后回调仍会执行，新锁的进程标记由 mkdir 一次发布。
 * @template T
 * @param {string} dataDir
 * @param {() => T} fn
 * @param {number} [timeoutMs]
 * @returns {T}
 */
export function withStateLock(dataDir, fn, timeoutMs = 300) {
  return runWithStateLock(dataDir, () => fn(), timeoutMs);
}

/**
 * 幂等初始化 ~/.agy-ctx-guard/ 与默认 config.json（并发 wx 独占建档，绝不覆盖已有配置）。
 * @param {string} [dataDir]
 */
export function ensureDataDir(dataDir = getDataDir()) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');
  try {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }
  return dataDir;
}

function parseConfig(raw) {
  try {
    const parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function withConfigDefaults(user) {
  return {
    ...DEFAULT_CONFIG,
    ...user,
    thresholds: {
      ...DEFAULT_CONFIG.thresholds,
      ...(user.thresholds && typeof user.thresholds === 'object' ? user.thresholds : {}),
    },
    modelWindows: {
      ...DEFAULT_CONFIG.modelWindows,
      ...(user.modelWindows && typeof user.modelWindows === 'object' ? user.modelWindows : {}),
    },
    integrations: {
      ...DEFAULT_CONFIG.integrations,
      ...(user.integrations && typeof user.integrations === 'object' ? user.integrations : {}),
    },
  };
}

/**
 * 读取配置并与默认配置深合并，缺字段或坏 JSON 自动兜底。
 * @param {string} [dataDir]
 */
export function readConfig(dataDir = getDataDir()) {
  const configPath = path.join(dataDir, 'config.json');
  try {
    if (fs.statSync(configPath, { throwIfNoEntry: false })?.isFile()) {
      return withConfigDefaults(parseConfig(fs.readFileSync(configPath)) ?? {});
    }
  } catch {
    // Hook 读取失败时采用默认配置，不更改磁盘。
  }
  return withConfigDefaults({});
}

/**
 * 读取防刷屏运行状态。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  const statePath = path.join(dataDir, 'state.json');
  const empty = { schemaVersion: 1, conversations: {} };
  let raw;
  try {
    raw = fs.readFileSync(statePath);
  } catch (err) {
    if (err.code === 'ENOENT') return empty;
    throw new Error('暂时无法读取 state.json，已保留原状态。', { cause: err });
  }
  try {
    const parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const validMap = parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations);
      const state = {
        ...parsed,
        schemaVersion: Number(parsed.schemaVersion) || 1,
        conversations: validMap ? parsed.conversations : {},
      };
      if (Object.hasOwn(parsed, 'conversations') && !validMap) {
        damagedStates.set(state, { source: path.resolve(statePath), raw });
      }
      return state;
    }
  } catch {
    // JSON 或版本字段无法解析。下次写入原目录前先保留完整字节。
  }
  damagedStates.set(empty, { source: path.resolve(statePath), raw });
  return empty;
}

function preserveDamagedFile(dataDir, prefix, raw) {
  const digest = crypto.createHash('sha256').update(raw).digest('hex');
  // 同一原文在替换失败重试时只备份一次，保留可能存在的用户同名文件。
  for (let index = 0; ; index++) {
    const suffix = index === 0 ? '' : `-${index}`;
    const dest = path.join(dataDir, `${prefix}.corrupt-${digest}${suffix}.json`);
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!stat) {
      atomicWriteFile(dest, raw);
      return;
    }
    if (stat.isFile() && stat.size === raw.length && fs.readFileSync(dest).equals(raw)) return;
  }
}

/**
 * 原子持久化运行状态，并自动裁剪保留最近 50 个会话。
 * @param {string} dataDir
 * @param {object} state
 */
export function writeState(dataDir, state) {
  const original = damagedStates.get(state);
  if (original && original.source === path.resolve(dataDir, 'state.json')) {
    try {
      preserveDamagedFile(dataDir, 'state', original.raw);
    } catch (err) {
      throw new Error('无法备份损坏的 state.json，已保留原文件。', { cause: err });
    }
  }
  const convs = state?.conversations && typeof state.conversations === 'object' ? state.conversations : {};
  const keys = Object.keys(convs);
  let trimmed = convs;
  if (keys.length > MAX_STATE_CONVERSATIONS) {
    const sorted = keys
      .map((k) => ({ k, ts: Date.parse(convs[k]?.updatedAt || '') || 0 }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, MAX_STATE_CONVERSATIONS);
    trimmed = {};
    for (const item of sorted) {
      trimmed[item.k] = convs[item.k];
    }
  }

  const next = {
    ...state,
    schemaVersion: 1,
    conversations: trimmed,
  };
  atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(next, null, 2) + '\n', { sync: false });
  return next;
}

function resolveSessionStatusFileName(conversationId) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) return null;
  if (/^[a-zA-Z0-9._-]{1,120}$/.test(id) && id !== '.' && id !== '..') {
    return `${id}.json`;
  }
  const hash = crypto.createHash('sha256').update(id).digest('hex').slice(0, 24);
  return `s-${hash}.json`;
}

function readJsonStatusFile(filePath, stat = fs.lstatSync(filePath, { throwIfNoEntry: false })) {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isManagedSessionStatus(filePath, stat) {
  const status = readJsonStatusFile(filePath, stat);
  // 另存的备份也可能带来源标记，只认会话 ID 对应的原文件。
  if (!status || resolveSessionStatusFileName(status.conversationId) !== path.basename(filePath)) return false;
  if (Object.hasOwn(status, 'managedBy')) return status.managedBy === 'agy-ctx-guard';
  return status.schemaVersion === 1 && Boolean(status.updatedAt);
}

function pruneSessionStatusDir(sessionsDir) {
  let entries;
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = entries.filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.endsWith('.tmp'));
  if (files.length <= MAX_SESSION_STATUS_FILES) return;
  const ranked = [];
  for (const entry of files) {
    const full = path.join(sessionsDir, entry.name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st || !isManagedSessionStatus(full, st)) continue;
    ranked.push({ full, mtimeMs: st.mtimeMs || 0 });
  }
  if (ranked.length <= MAX_SESSION_STATUS_FILES) return;
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const old of ranked.slice(MAX_SESSION_STATUS_FILES)) {
    try {
      fs.unlinkSync(old.full);
    } catch {
      // 忽略并发清理竞争
    }
  }
}

/**
 * 原子写入实时状态快照：同时按会话写入 sessions/<id>.json（防多子代理串台）并更新兼容文件 latest-status.json。
 * 非关键遥测免 fsyncSync，仍保留临时文件 + 原子 rename。
 * @param {string} dataDir
 * @param {object} snapshot
 */
export function writeLatestStatus(dataDir, snapshot) {
  const payload = {
    schemaVersion: 1,
    ...snapshot,
    managedBy: 'agy-ctx-guard',
  };
  const serialized = JSON.stringify(payload, null, 2) + '\n';

  const sessionFileName = resolveSessionStatusFileName(payload.conversationId);
  if (sessionFileName) {
    const sessionsDir = path.join(dataDir, 'sessions');
    const dirStat = fs.lstatSync(sessionsDir, { throwIfNoEntry: false });
    if (!dirStat || (!dirStat.isSymbolicLink() && dirStat.isDirectory())) {
      const targetPath = path.join(sessionsDir, sessionFileName);
      const targetStat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!targetStat || isManagedSessionStatus(targetPath, targetStat)) {
        atomicWriteFile(targetPath, serialized, { sync: false });
        pruneSessionStatusDir(sessionsDir);
      }
    }
  }

  atomicWriteFile(path.join(dataDir, 'latest-status.json'), serialized, { sync: false });
  return payload;
}

/**
 * 安全读取近期按会话隔离的状态快照列表（按 updatedAt 降序），并向后兼容直接写入的 latest-status.json。
 * @param {string} [dataDir]
 * @param {{ limit?: number }} [opts]
 */
export function readSessionStatuses(dataDir = getDataDir(), { limit = 16 } = {}) {
  const byCid = new Map();
  const upsert = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const key = typeof entry.conversationId === 'string' && entry.conversationId.trim()
      ? entry.conversationId.trim()
      : '__legacy__';
    const ts = Date.parse(entry.updatedAt || '') || 0;
    const prev = byCid.get(key);
    if (!prev || ts >= prev.ts) {
      byCid.set(key, { entry, ts });
    }
  };

  const sessionsDir = path.join(dataDir, 'sessions');
  const dirStat = fs.lstatSync(sessionsDir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
    let entries = [];
    try {
      entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const item of entries) {
      if (!item.name.endsWith('.json') || item.name.endsWith('.tmp')) continue;
      const parsed = readJsonStatusFile(path.join(sessionsDir, item.name));
      if (parsed) upsert(parsed);
    }
  }

  const legacy = readJsonStatusFile(path.join(dataDir, 'latest-status.json'));
  if (legacy) upsert(legacy);

  const list = [...byCid.values()]
    .sort((a, b) => b.ts - a.ts)
    .map((item) => item.entry);
  return limit > 0 ? list.slice(0, limit) : list;
}

/**
 * 安全读取实时状态快照：支持按 conversationId 精准读取（隔离多子代理串台），也兼容不传参读取最新快照。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, preferMainSession?: boolean }} [opts]
 */
export function readLatestStatus(dataDir = getDataDir(), opts = {}) {
  const targetCid = typeof opts?.conversationId === 'string' ? opts.conversationId.trim() : '';
  if (targetCid) {
    const fileName = resolveSessionStatusFileName(targetCid);
    if (fileName) {
      const sessionsDir = path.join(dataDir, 'sessions');
      const dirStat = fs.lstatSync(sessionsDir, { throwIfNoEntry: false });
      if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const parsed = readJsonStatusFile(path.join(sessionsDir, fileName));
        if (parsed && parsed.conversationId === targetCid) return parsed;
      }
    }
    const legacy = readJsonStatusFile(path.join(dataDir, 'latest-status.json'));
    if (legacy && legacy.conversationId === targetCid) return legacy;
    return null;
  }

  if (opts?.preferMainSession) {
    const all = readSessionStatuses(dataDir, { limit: MAX_SESSION_STATUS_FILES });
    const main = all.find((s) => !s.isSubagent);
    if (main) return main;
    if (all.length > 0) return all[0];
    return null;
  }

  const legacy = readJsonStatusFile(path.join(dataDir, 'latest-status.json'));
  if (legacy) return legacy;
  const fallback = readSessionStatuses(dataDir, { limit: 1 });
  return fallback[0] || null;
}

function normalizeIntegrationFlag(value, fieldName) {
  if (value === 'auto' || value === true || value === false) return value;
  throw new Error(`${fieldName} 仅支持 "auto"、true 或 false。`);
}

/**
 * 校验并原子保存 config.json 补丁，保留已有自定义字段与模型窗口映射。
 * @param {string} [dataDir]
 * @param {object} [patch]
 */
export function saveConfig(dataDir = getDataDir(), patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('配置更新参数必须是对象。');
  }

  ensureDataDir(dataDir);
  const configPath = path.join(dataDir, 'config.json');
  const entry = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    throw new Error('config.json 是文件链接，面板保存会替换链接。请直接编辑链接目标。');
  }
  if (entry && !entry.isFile()) {
    throw new Error('config.json 不是普通文件，已中止保存。');
  }
  let rawExisting = null;
  try {
    rawExisting = fs.readFileSync(configPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error('暂时无法读取现有 config.json，已中止覆盖并保留原配置。', { cause: err });
    }
  }
  const existing = rawExisting === null ? null : parseConfig(rawExisting);
  if (rawExisting !== null && existing === null) {
    try {
      preserveDamagedFile(dataDir, 'config', rawExisting);
    } catch (err) {
      throw new Error('无法备份损坏的 config.json，已中止覆盖并保留原配置。', { cause: err });
    }
  }
  const next = withConfigDefaults(existing ?? {});

  if (Object.hasOwn(patch, 'deliveryMode')) {
    if (patch.deliveryMode !== 'ai' && patch.deliveryMode !== 'hybrid') {
      throw new Error('deliveryMode 仅支持 "ai" 或 "hybrid"。');
    }
    next.deliveryMode = patch.deliveryMode;
  }

  if (Object.hasOwn(patch, 'comfortCap')) {
    const cap = Number(patch.comfortCap);
    if (!Number.isFinite(cap) || cap < 10000 || cap > 2000000) {
      throw new Error('comfortCap 必须是 10,000 至 2,000,000 之间的有限数值。');
    }
    next.comfortCap = Math.round(cap);
  }

  if (Object.hasOwn(patch, 'stalledMinutes')) {
    const mins = Number(patch.stalledMinutes);
    if (!Number.isFinite(mins) || mins < 1 || mins > 120) {
      throw new Error('stalledMinutes 必须是 1 至 120 分钟之间的整数。');
    }
    next.stalledMinutes = Math.round(mins);
  }

  if (Object.hasOwn(patch, 'redAiIntervalTurns')) {
    const turns = Number(patch.redAiIntervalTurns);
    if (!Number.isFinite(turns) || turns < 1 || turns > 20) {
      throw new Error('redAiIntervalTurns 必须是 1 至 20 之间的整数。');
    }
    next.redAiIntervalTurns = Math.round(turns);
  }

  for (const boolKey of ['enableUserBanner', 'enableAiNotice', 'enableCompactReliefBanner']) {
    if (Object.hasOwn(patch, boolKey)) {
      if (typeof patch[boolKey] !== 'boolean') {
        throw new Error(`${boolKey} 必须是布尔值。`);
      }
      next[boolKey] = patch[boolKey];
    }
  }

  if (Object.hasOwn(patch, 'thresholds')) {
    if (!patch.thresholds || typeof patch.thresholds !== 'object' || Array.isArray(patch.thresholds)) {
      throw new Error('thresholds 必须是包含 yellow / orange / red 的对象。');
    }
    const mergedThresholds = {
      ...next.thresholds,
      ...patch.thresholds,
    };
    const y = Number(mergedThresholds.yellow);
    const o = Number(mergedThresholds.orange);
    const r = Number(mergedThresholds.red);
    if (![y, o, r].every((v) => Number.isFinite(v)) || !(y > 0 && y < o && o < r && r <= 1)) {
      throw new Error('三档阈值必须满足 0 < yellow < orange < red <= 1。');
    }
    next.thresholds = {
      ...next.thresholds,
      yellow: Number(y.toFixed(4)),
      orange: Number(o.toFixed(4)),
      red: Number(r.toFixed(4)),
    };
  }

  if (Object.hasOwn(patch, 'integrations')) {
    if (!patch.integrations || typeof patch.integrations !== 'object' || Array.isArray(patch.integrations)) {
      throw new Error('integrations 必须是对象。');
    }
    if (Object.hasOwn(patch.integrations, 'agyMemory')) {
      next.integrations.agyMemory = normalizeIntegrationFlag(patch.integrations.agyMemory, 'integrations.agyMemory');
    }
    if (Object.hasOwn(patch.integrations, 'billionContext')) {
      next.integrations.billionContext = normalizeIntegrationFlag(
        patch.integrations.billionContext,
        'integrations.billionContext'
      );
    }
  }

  atomicWriteFile(path.join(dataDir, 'config.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * 根据模型名与配置解析物理窗口、黄金舒适上限与有效预算（两者取小）。
 * @param {string} modelName
 * @param {typeof DEFAULT_CONFIG} [config]
 */
export function resolveModelBudget(modelName, config = DEFAULT_CONFIG) {
  const windows = config?.modelWindows || DEFAULT_CONFIG.modelWindows;
  const rawModel = String(modelName || '').trim().toLowerCase();

  let physicalWindow = Number(windows.default) > 0 ? Number(windows.default) : 200000;
  let bestPrefixLen = -1;

  for (const [key, val] of Object.entries(windows)) {
    if (key === 'default') continue;
    const prefix = key.toLowerCase();
    const numVal = Number(val);
    if (!Number.isFinite(numVal) || numVal <= 0) continue;
    if (rawModel.includes(prefix) && prefix.length > bestPrefixLen) {
      physicalWindow = numVal;
      bestPrefixLen = prefix.length;
    }
  }

  const rawComfortCap = Number(config?.comfortCap);
  const comfortCap =
    Number.isFinite(rawComfortCap) && rawComfortCap > 0 ? rawComfortCap : DEFAULT_CONFIG.comfortCap;
  const effectiveBudget = Math.min(physicalWindow, comfortCap);

  return {
    model: modelName || 'unknown',
    physicalWindow,
    comfortCap,
    effectiveBudget,
    usedDefaultWindow: bestPrefixLen < 0,
  };
}
