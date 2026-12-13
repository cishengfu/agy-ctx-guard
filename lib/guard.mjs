import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  ensureDataDir,
  getDataDir,
  readConfig,
  resolveModelBudget,
  readState,
  writeState,
  writeLatestStatus,
} from './config.mjs';
import { runWithStateLock } from './state-lock.mjs';
import { readLatestContextMetrics } from './transcript.mjs';

const LEVEL_RANK = {
  green: 0,
  yellow: 1,
  orange: 2,
  red: 3,
};

/**
 * 探测本机配套生态（哈基秘书 agy-memory、billion-context），用于生成贴合用户环境的行动建议。
 * @param {typeof DEFAULT_CONFIG} [config]
 * @param {{ agyMemoryInstalled?: boolean, billionContextActive?: boolean }} [opts]
 */
export function detectIntegrations(config = DEFAULT_CONFIG, opts = {}) {
  const modeAgy = config?.integrations?.agyMemory ?? 'auto';
  const modeBillion = config?.integrations?.billionContext ?? 'auto';

  let hasAgyMemory = false;
  if (typeof opts.agyMemoryInstalled === 'boolean') {
    hasAgyMemory = opts.agyMemoryInstalled;
  } else if (modeAgy === true) {
    hasAgyMemory = true;
  } else if (modeAgy === false) {
    hasAgyMemory = false;
  } else {
    hasAgyMemory = fs.existsSync(path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-memory'));
  }

  let hasBillionContext = false;
  if (typeof opts.billionContextActive === 'boolean') {
    hasBillionContext = opts.billionContextActive;
  } else if (modeBillion === true) {
    hasBillionContext = true;
  } else if (modeBillion === false) {
    hasBillionContext = false;
  } else {
    hasBillionContext = Boolean(
      process.env.CLOUD_CODE_URL?.trim() || fs.existsSync(path.join(os.homedir(), '.billion-context'))
    );
  }

  return { hasAgyMemory, hasBillionContext };
}

/**
 * 将 Token 数格式化为易读短串（如 258400 -> 258.4K）。
 * @param {number} tokens
 * @returns {string}
 */
export function formatTokensShort(tokens) {
  const n = Math.max(0, Number(tokens) || 0);
  if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

function resolveLevel(comfortPct, thresholds) {
  if (comfortPct >= thresholds.red) return 'red';
  if (comfortPct >= thresholds.orange) return 'orange';
  if (comfortPct >= thresholds.yellow) return 'yellow';
  return 'green';
}

function buildAdviceLine(level, integrations) {
  const parts = [];
  if (level === 'yellow') {
    parts.push('当前已进入后半程，继续长对话将推高每次思考时间与额度消耗；可考虑完成手头小步后适时整理收尾');
  } else if (level === 'orange') {
    if (integrations.hasAgyMemory) {
      parts.push('建议在当前节点收口并直接新开会话（已装哈基秘书可自动无缝接续，无需手写交接），避免过早压缩打断缓存');
    } else {
      parts.push('建议先整理 3 要素交接（目标/已确认决定/准确文件路径）再新开会话，避免过早压缩打断缓存');
    }
    if (integrations.hasBillionContext) {
      parts.push('；若确需留在当前窗口，再用 `billion-context` 折叠或 `/compact` 兜底');
    } else {
      parts.push('；若确需留在当前窗口，再用 `/compact` 兜底');
    }
  } else if (level === 'red') {
    if (integrations.hasAgyMemory) {
      parts.push('强烈建议**立即新开会话**（已装哈基秘书会自动无缝接续，无需手写交接，最省额度且不丢细节）');
    } else {
      parts.push('强烈建议**立即写出 3 要素交接（目标/已确认决定/准确文件路径）并新开会话**');
    }
    if (integrations.hasBillionContext) {
      parts.push('；仅在无法换窗时用 `billion-context` 压缩或 `/compact` 兜底');
    } else {
      parts.push('；仅在无法换窗时再执行 `/compact` 兜底');
    }
  }
  return parts.join('') + (parts.length > 0 ? '。' : '');
}

function formatFallbackWindowTag(info) {
  if (!info?.usedDefaultWindow) return '';
  const safeModel = String(info.model || 'unknown').replace(/[\r\n`]+/g, ' ').trim() || 'unknown';
  return ` · 未识别模型 ${safeModel} 暂按默认窗`;
}

function buildUserBanner(level, info) {
  const {
    currentTokens,
    effectiveBudget,
    physicalWindow,
    comfortPct,
    physicalPct,
    cacheHitRate,
    integrations,
  } = info;

  const badge = level === 'red' ? '🔴 严重告警' : level === 'orange' ? '🟠 建议收口' : '🟡 水位过半';
  const cPctStr = `${Math.round(comfortPct * 100)}%`;
  const pPctStr = `${Math.round(physicalPct * 100)}%`;
  const hitStr = `${Math.round(cacheHitRate * 100)}%`;
  const fallbackTag = formatFallbackWindowTag(info);
  const advice = buildAdviceLine(level, integrations);

  return (
    `> **上下文哨兵 · ${badge}**｜当前占用 **${formatTokensShort(currentTokens)}**` +
    `（舒适上限 ${formatTokensShort(effectiveBudget)} 的 **${cPctStr}** · 物理窗 ${formatTokensShort(physicalWindow)} 的 ${pPctStr} · 缓存命中 ${hitStr}${fallbackTag}）\n` +
    `> ${advice}`
  );
}

function buildCompactReliefBanner(prevTokens, currentTokens) {
  return (
    `> **上下文哨兵 · 🟢 上下文已释放回落**｜已从 ${formatTokensShort(prevTokens)} 降至 **${formatTokensShort(currentTokens)}**，` +
    `提醒状态已自动重置，可清爽继续推进。`
  );
}

const TAIL_QUOTE_FORMAT_RULE =
  '严禁在后续轮次重复复读本条旧提醒；若回复末尾同时存在其他插件引用块，各引用块之间必须留一个空行独立成块，禁止紧贴上一条 `>` 行输出';

function buildAiNotice(level, info, { includeHandoff = false } = {}) {
  const {
    currentTokens,
    effectiveBudget,
    physicalWindow,
    comfortPct,
    physicalPct,
    cacheHitRate,
    integrations,
  } = info;

  const cPctStr = `${Math.round(comfortPct * 100)}%`;
  const pPctStr = `${Math.round(physicalPct * 100)}%`;
  const hitStr = `${Math.round(cacheHitRate * 100)}%`;
  const badge = level === 'red' ? '🔴 严重告警' : level === 'orange' ? '🟠 建议收口' : '🟡 水位过半';
  const fallbackTag = formatFallbackWindowTag(info);
  const metricTag = `${formatTokensShort(currentTokens)}（舒适上限 ${formatTokensShort(effectiveBudget)} 的 ${cPctStr} · 物理窗 ${formatTokensShort(physicalWindow)} 的 ${pPctStr} · 缓存命中 ${hitStr}${fallbackTag}）`;
  const advice = buildAdviceLine(level, integrations);

  if (level === 'yellow') {
    return `[上下文哨兵｜仅限本轮一次性提醒] 实测上下文已过半：${metricTag}。请仅在完成用户本轮需求后的最终回复末尾附一次以下独立引用块（${TAIL_QUOTE_FORMAT_RULE}）：\n\n> ${badge} **上下文哨兵**：当前 ${metricTag}。${advice}`;
  }
  if (level === 'orange') {
    return `[上下文哨兵｜仅限本轮一次性提醒] 实测上下文已进入橙色高耗区：${metricTag}。请仅在完成用户本轮需求后的最终回复末尾附一次以下独立引用块（${TAIL_QUOTE_FORMAT_RULE}）：\n\n> ${badge} **上下文哨兵**：当前 ${metricTag}。${advice}`;
  }
  const handoffTip =
    includeHandoff && !integrations?.hasAgyMemory
      ? '，并另段顺手附上 3 要素简明现状交接（目标 / 已确认决定 / 准确文件路径）以便用户立刻开新会话'
      : '';
  return `[上下文哨兵紧急提醒｜仅限本轮一次性提醒] 实测上下文已进入红色高负载区：${metricTag}。请仅在完成用户本轮需求后的最终回复末尾务必附一次以下独立引用块${handoffTip}（${TAIL_QUOTE_FORMAT_RULE}）：\n\n> ${badge} **上下文哨兵**：当前 ${metricTag}。${advice}`;
}

function buildCompactReliefAiNotice(prevTokens, currentTokens) {
  return `[上下文哨兵｜仅限本轮一次性提醒] 上下文已释放回落（${formatTokensShort(prevTokens)} -> ${formatTokensShort(currentTokens)}）。请仅在紧邻本次注入的本轮最终回复末尾附一次以下独立引用块（${TAIL_QUOTE_FORMAT_RULE}）：\n\n> 🟢 **上下文哨兵**：上下文已从 ${formatTokensShort(prevTokens)} 回落至 ${formatTokensShort(currentTokens)}，预警已自动重置。`;
}

/**
 * 在 PreInvocation 阶段评估上下文水位并决定是否发出零 Token 内联提醒条与/或 AI 提醒。
 * @param {string} [dataDir]
 * @param {{
 *   conversationId?: string,
 *   transcriptPath?: string,
 *   modelName?: string,
 *   invocationNum?: number,
 *   initialNumSteps?: number
 * }} [payload]
 * @param {{
 *   now?: Date,
 *   agyMemoryInstalled?: boolean,
 *   billionContextActive?: boolean
 * }} [opts]
 */
export function evaluateContextGuard(dataDir = getDataDir(), payload = {}, opts = {}) {
  const convId = String(payload?.conversationId || '').trim();
  const transcriptPath = String(payload?.transcriptPath || '').trim();
  if (!convId || !transcriptPath) {
    return { emit: false, level: 'green', userMarkdown: '', aiNotice: '' };
  }

  ensureDataDir(dataDir);
  const config = readConfig(dataDir);
  const metrics = readLatestContextMetrics(transcriptPath);
  if (!metrics || metrics.currentContextTokens <= 0) {
    return { emit: false, level: 'green', userMarkdown: '', aiNotice: '' };
  }

  const effectiveModel =
    metrics.model && metrics.model !== 'unknown'
      ? metrics.model
      : String(payload?.modelName || '').trim() || 'unknown';
  const budget = resolveModelBudget(effectiveModel, config);
  const currentTokens = metrics.currentContextTokens;
  const comfortPct = budget.effectiveBudget > 0 ? currentTokens / budget.effectiveBudget : 0;
  const physicalPct = budget.physicalWindow > 0 ? currentTokens / budget.physicalWindow : 0;
  const level = resolveLevel(comfortPct, config.thresholds);
  const integrations = detectIntegrations(config, opts);
  const nowIso = (opts.now ? new Date(opts.now) : new Date()).toISOString();
  const isSubagent = Boolean(
    (typeof payload?.parentConversationId === 'string' && payload.parentConversationId.trim()) ||
    Number(payload?.nestingDepth) > 0
  );

  writeLatestStatus(dataDir, {
    updatedAt: nowIso,
    conversationId: convId,
    ...(isSubagent ? { isSubagent: true } : {}),
    model: budget.model,
    currentTokens,
    inputTokens: metrics.inputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    outputTokens: metrics.outputTokens,
    cacheHitRate: Number(metrics.cacheHitRate.toFixed(4)),
    effectiveBudget: budget.effectiveBudget,
    physicalWindow: budget.physicalWindow,
    usedDefaultWindow: budget.usedDefaultWindow,
    comfortPct: Number(comfortPct.toFixed(4)),
    physicalPct: Number(physicalPct.toFixed(4)),
    level,
    integrations,
  });

  // 绿灯热路径快检：从未触发预警的纯绿灯会话直接跳过加锁与 state.json 重写，避免写放大与 50 槽位被绿灯塞满
  if (level === 'green') {
    const fastState = readState(dataDir);
    const fastPrev = fastState.conversations[convId] || null;
    const isPureGreen =
      !fastPrev ||
      (fastPrev.lastLevel === 'green' && LEVEL_RANK[fastPrev.maxWarnLevel || 'green'] === 0);
    if (isPureGreen) {
      return {
        emit: false,
        level: 'green',
        skippedStateWrite: true,
        userMarkdown: '',
        aiNotice: '',
        metrics: { currentTokens, comfortPct, physicalPct, budget },
      };
    }
  }

  return runWithStateLock(dataDir, (canWrite) => {
    const state = readState(dataDir);
    // 锁忙时仍按已有状态计算本轮提醒；只允许持锁方提交状态。
    const saveState = () => {
      if (canWrite) writeState(dataDir, state);
    };
    const prev = state.conversations[convId] || null;
    const turnKey =
      metrics.lastUserStep >= 0
        ? metrics.lastUserStep
        : Number(payload?.initialNumSteps) || Number(payload?.invocationNum) || 0;

    const deliveryMode = config.deliveryMode === 'hybrid' ? 'hybrid' : 'ai';

    // 1. 压缩/释放回落检测：从高位大幅回落（<= 65%）后重置提醒档位并给一次温和绿色提示
    const droppedAfterWarn =
      prev &&
      LEVEL_RANK[prev.maxWarnLevel || 'green'] >= LEVEL_RANK.yellow &&
      Number(prev.lastTokens) >= 30000 &&
      currentTokens <= Number(prev.lastTokens) * 0.65;

    if (droppedAfterWarn) {
      const prevTokens = Number(prev.lastTokens);
      state.conversations[convId] = {
        lastTokens: currentTokens,
        lastLevel: level,
        maxWarnLevel: level,
        lastNotifiedLevel: level,
        lastNotifiedPct: comfortPct,
        lastNotifiedTurnKey: turnKey,
        lastOrangeBannerTurnCount: 0,
        lastRedAiTurnCount: level === 'red' ? 1 : 0,
        userTurnCounter: 1,
        updatedAt: nowIso,
      };
      saveState();

      if (level === 'green') {
        const userMarkdown =
          deliveryMode === 'hybrid' && config.enableUserBanner && config.enableCompactReliefBanner
            ? buildCompactReliefBanner(prevTokens, currentTokens)
            : '';
        const aiNotice =
          deliveryMode === 'ai' && config.enableAiNotice && config.enableCompactReliefBanner
            ? buildCompactReliefAiNotice(prevTokens, currentTokens)
            : '';
        return {
          emit: Boolean(userMarkdown || aiNotice),
          level: 'green',
          compactedRelief: true,
          userMarkdown,
          aiNotice,
          metrics: { currentTokens, comfortPct, physicalPct, budget },
        };
      }
    }

    // 2. 仍处于绿色安全区：仅当该会话曾处于非绿灯/曾告警过才回落更新状态；纯绿灯跳过无效写盘
    if (level === 'green') {
      const isPureGreen =
        !prev || (prev.lastLevel === 'green' && LEVEL_RANK[prev.maxWarnLevel || 'green'] === 0);
      if (!isPureGreen) {
        state.conversations[convId] = {
          ...(prev || {}),
          lastTokens: currentTokens,
          lastLevel: 'green',
          maxWarnLevel: prev?.maxWarnLevel || 'green',
          updatedAt: nowIso,
        };
        saveState();
      }
      return {
        emit: false,
        level: 'green',
        ...(isPureGreen ? { skippedStateWrite: true } : {}),
        userMarkdown: '',
        aiNotice: '',
        metrics: { currentTokens, comfortPct, physicalPct, budget },
      };
    }

    const prevTurnKey = prev?.lastSeenTurnKey;
    const isNewUserTurn = prev ? prevTurnKey !== turnKey : true;
    const userTurnCounter = (prev?.userTurnCounter || 0) + (isNewUserTurn ? 1 : 0);
    const prevNotifiedLevel = prev?.lastNotifiedLevel || 'green';
    const prevNotifiedPct = Number(prev?.lastNotifiedPct) || 0;
    const isEscalation = LEVEL_RANK[level] > LEVEL_RANK[prevNotifiedLevel];

    // 同一用户轮次内部连续工具调用不刷屏，除非水位跨档升级
    if (!isNewUserTurn && !isEscalation) {
      state.conversations[convId] = {
        ...(prev || {}),
        lastTokens: currentTokens,
        lastLevel: level,
        lastSeenTurnKey: turnKey,
        updatedAt: nowIso,
      };
      saveState();
      return {
        emit: false,
        level,
        userMarkdown: '',
        aiNotice: '',
        metrics: { currentTokens, comfortPct, physicalPct, budget },
      };
    }

    let emitUser = false;
    let emitAi = false;
    let includeHandoff = false;
    let nextOrangeBannerTurn = prev?.lastOrangeBannerTurnCount || 0;
    let nextRedAiTurn = prev?.lastRedAiTurnCount || 0;

    if (deliveryMode === 'ai') {
      if (level === 'yellow') {
        if (isEscalation || comfortPct - prevNotifiedPct >= config.yellowStepDeltaPct) {
          emitAi = true;
        }
      } else if (level === 'orange') {
        if (
          isEscalation ||
          comfortPct - prevNotifiedPct >= config.orangeStepDeltaPct ||
          userTurnCounter - nextOrangeBannerTurn >= 3
        ) {
          emitAi = true;
          nextOrangeBannerTurn = userTurnCounter;
        }
      } else if (level === 'red') {
        emitAi = true;
        const interval = Math.max(1, Number(config.redAiIntervalTurns) || 2);
        if (isEscalation || userTurnCounter - nextRedAiTurn >= interval) {
          includeHandoff = true;
          nextRedAiTurn = userTurnCounter;
        }
      }
    } else {
      if (level === 'yellow') {
        if (isEscalation || comfortPct - prevNotifiedPct >= config.yellowStepDeltaPct) {
          emitUser = true;
        }
      } else if (level === 'orange') {
        if (isEscalation) {
          emitUser = true;
          emitAi = true;
          nextOrangeBannerTurn = userTurnCounter;
        } else if (
          comfortPct - prevNotifiedPct >= config.orangeStepDeltaPct ||
          userTurnCounter - nextOrangeBannerTurn >= 3
        ) {
          emitUser = true;
          nextOrangeBannerTurn = userTurnCounter;
        }
      } else if (level === 'red') {
        emitUser = true;
        const interval = Math.max(1, Number(config.redAiIntervalTurns) || 2);
        if (isEscalation || userTurnCounter - nextRedAiTurn >= interval) {
          emitAi = true;
          includeHandoff = true;
          nextRedAiTurn = userTurnCounter;
        }
      }
    }

    const metricInfo = {
      model: budget.model,
      currentTokens,
      effectiveBudget: budget.effectiveBudget,
      physicalWindow: budget.physicalWindow,
      usedDefaultWindow: budget.usedDefaultWindow,
      comfortPct,
      physicalPct,
      cacheHitRate: metrics.cacheHitRate,
      integrations,
    };

    const userMarkdown =
      emitUser && config.enableUserBanner ? buildUserBanner(level, metricInfo) : '';
    const aiNotice =
      emitAi && config.enableAiNotice ? buildAiNotice(level, metricInfo, { includeHandoff }) : '';

    const prevMaxRank = LEVEL_RANK[prev?.maxWarnLevel || 'green'];
    const maxWarnLevel = LEVEL_RANK[level] >= prevMaxRank ? level : prev?.maxWarnLevel || level;

    state.conversations[convId] = {
      lastTokens: currentTokens,
      lastLevel: level,
      maxWarnLevel,
      lastSeenTurnKey: turnKey,
      userTurnCounter,
      lastNotifiedLevel: emitUser || emitAi ? level : prevNotifiedLevel,
      lastNotifiedPct: emitUser || emitAi ? comfortPct : prevNotifiedPct,
      lastNotifiedTurnKey: emitUser || emitAi ? turnKey : prev?.lastNotifiedTurnKey,
      lastOrangeBannerTurnCount: nextOrangeBannerTurn,
      lastRedAiTurnCount: nextRedAiTurn,
      updatedAt: nowIso,
    };
    saveState();

    return {
      emit: Boolean(userMarkdown || aiNotice),
      level,
      userMarkdown,
      aiNotice,
      metrics: { currentTokens, comfortPct, physicalPct, budget },
    };
  });
}

/**
 * Stop 阶段静默刷新 latest-status.json 遥测快照，不产生任何上下文注入。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, transcriptPath?: string, modelName?: string }} [payload]
 * @param {{ now?: Date, agyMemoryInstalled?: boolean, billionContextActive?: boolean }} [opts]
 */
export function recordStopTelemetry(dataDir = getDataDir(), payload = {}, opts = {}) {
  const convId = String(payload?.conversationId || '').trim();
  const transcriptPath = String(payload?.transcriptPath || '').trim();
  if (!convId || !transcriptPath) return null;

  ensureDataDir(dataDir);
  const config = readConfig(dataDir);
  const metrics = readLatestContextMetrics(transcriptPath);
  if (!metrics || metrics.currentContextTokens <= 0) return null;

  const effectiveModel =
    metrics.model && metrics.model !== 'unknown'
      ? metrics.model
      : String(payload?.modelName || '').trim() || 'unknown';
  const budget = resolveModelBudget(effectiveModel, config);
  const currentTokens = metrics.currentContextTokens;
  const comfortPct = budget.effectiveBudget > 0 ? currentTokens / budget.effectiveBudget : 0;
  const physicalPct = budget.physicalWindow > 0 ? currentTokens / budget.physicalWindow : 0;
  const level = resolveLevel(comfortPct, config.thresholds);
  const integrations = detectIntegrations(config, opts);
  const isSubagent = Boolean(
    (typeof payload?.parentConversationId === 'string' && payload.parentConversationId.trim()) ||
    Number(payload?.nestingDepth) > 0
  );

  return writeLatestStatus(dataDir, {
    updatedAt: (opts.now ? new Date(opts.now) : new Date()).toISOString(),
    conversationId: convId,
    ...(isSubagent ? { isSubagent: true } : {}),
    model: budget.model,
    currentTokens,
    inputTokens: metrics.inputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    outputTokens: metrics.outputTokens,
    cacheHitRate: Number(metrics.cacheHitRate.toFixed(4)),
    effectiveBudget: budget.effectiveBudget,
    physicalWindow: budget.physicalWindow,
    usedDefaultWindow: budget.usedDefaultWindow,
    comfortPct: Number(comfortPct.toFixed(4)),
    physicalPct: Number(physicalPct.toFixed(4)),
    level,
    integrations,
  });
}
