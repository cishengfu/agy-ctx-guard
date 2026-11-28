import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  schemaVersion: 1,
  deliveryMode: 'ai',
  comfortCap: 400000,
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
    claude: 200000,
    'gpt-5': 200000,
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

/**
 * 获取个人配置与运行时状态目录（可通过 AGY_CTX_GUARD_HOME 覆写）。
 * @returns {string}
 */
export function getDataDir() {
  const override = process.env.AGY_CTX_GUARD_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agy-ctx-guard');
}

/**
 * 使用临时文件 + rename 原子写入文本内容，避免并发写半截。
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理异常
    }
    throw err;
  }
}

/**
 * 幂等初始化 ~/.agy-ctx-guard/ 与默认 config.json（绝不覆盖用户已有配置）。
 * @param {string} [dataDir]
 */
export function ensureDataDir(dataDir = getDataDir()) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    atomicWriteFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
  }
  return dataDir;
}

/**
 * 读取配置并与默认配置深合并，缺字段或坏 JSON 自动兜底。
 * @param {string} [dataDir]
 */
export function readConfig(dataDir = getDataDir()) {
  const configPath = path.join(dataDir, 'config.json');
  let user = {};
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        user = parsed;
      }
    } catch {
      user = {};
    }
  }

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
 * 读取防刷屏运行状态。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    return { schemaVersion: 1, conversations: {} };
  }
  try {
    const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { schemaVersion: 1, conversations: {} };
    }
    return {
      ...parsed,
      schemaVersion: Number(parsed.schemaVersion) || 1,
      conversations:
        parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)
          ? parsed.conversations
          : {},
    };
  } catch {
    return { schemaVersion: 1, conversations: {} };
  }
}

/**
 * 原子持久化运行状态，并自动裁剪保留最近 50 个会话。
 * @param {string} dataDir
 * @param {object} state
 */
export function writeState(dataDir, state) {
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
  atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * 原子写入实时状态快照 latest-status.json（预留供未来桌面/侧栏挂件读取联动）。
 * @param {string} dataDir
 * @param {object} snapshot
 */
export function writeLatestStatus(dataDir, snapshot) {
  const payload = {
    schemaVersion: 1,
    ...snapshot,
  };
  atomicWriteFile(path.join(dataDir, 'latest-status.json'), JSON.stringify(payload, null, 2) + '\n');
  return payload;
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
  };
}
