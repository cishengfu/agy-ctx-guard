#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditInstalledPlugins, formatAuditReport } from '../lib/audit.mjs';
import {
  DEFAULT_CONFIG,
  ensureDataDir,
  getDataDir,
  readConfig,
  readLatestStatus,
  readSessionStatuses,
  saveConfig,
} from '../lib/config.mjs';
import { detectIntegrations, formatTokensShort } from '../lib/guard.mjs';
import { generateReceiptV1 } from '../lib/receipt.mjs';
import { redactSensitiveText, scanSentinelInbox } from '../lib/sqlite-observer.mjs';

const APP_URI = 'ui://agy-ctx-guard/sentinel.html';
const APP_MIME = 'text/html;profile=mcp-app';
const DEFAULT_APP_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/sentinel.html'
);

const PKG_VERSION = (() => {
  for (const rel of ['../plugin.json', '../package.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // 安装态不含 package.json，优先读取 plugin.json 并按序兜底
    }
  }
  return '1.1.0';
})();

const AUDIT_CACHE_TTL_MS = 60 * 1000;
let auditCache = { key: '', at: 0, compact: null };

const SERVER_INFO = {
  name: 'agy-ctx-guard',
  version: PKG_VERSION,
};

class SentinelError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SentinelError';
  }
}

function resolveAgyRoot() {
  const override = process.env.AGY_CTX_GUARD_AGY_ROOT?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.gemini', 'antigravity');
}

function resolvePluginsDir() {
  const override = process.env.AGY_CTX_GUARD_PLUGINS_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

function readAppHtml() {
  const overridePath = process.env.AGY_CTX_GUARD_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_APP_HTML_PATH;
  if (!overridePath && !fs.lstatSync(path.dirname(targetPath), { throwIfNoEntry: false })?.isDirectory()) {
    throw new SentinelError('面板目录缺失或类型异常，请确认已安装所选插件。');
  }
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (path.extname(targetPath).toLowerCase() !== '.html' || !stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new SentinelError('请先构建哈基哨兵面板（node scripts/build-ui.mjs）。');
  }
  return fs.readFileSync(targetPath, 'utf8');
}

function configNumber(value, fallback) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

// 旧配置允许任意扩展字段。只序列化哨兵定义的业务字段，原文件仍由配置模块保留。
function publicConfig(dataDir) {
  const raw = readConfig(dataDir);
  const result = {};
  for (const [key, fallback] of Object.entries(DEFAULT_CONFIG)) {
    if (typeof fallback === 'number') result[key] = configNumber(raw[key], fallback);
    if (typeof fallback === 'boolean') result[key] = typeof raw[key] === 'boolean' ? raw[key] : fallback;
  }
  result.deliveryMode = raw.deliveryMode === 'hybrid' ? 'hybrid' : 'ai';
  result.thresholds = Object.fromEntries(Object.entries(DEFAULT_CONFIG.thresholds).map(
    ([key, fallback]) => [key, configNumber(raw.thresholds[key], fallback)]
  ));
  result.integrations = Object.fromEntries(Object.keys(DEFAULT_CONFIG.integrations).map(
    key => [key, typeof raw.integrations[key] === 'boolean' ? raw.integrations[key] : 'auto']
  ));
  result.modelWindows = Object.fromEntries(Object.entries(raw.modelWindows).flatMap(([key, value]) => {
    const n = configNumber(value, 0);
    return n > 0 && redactSensitiveText(key) === key ? [[key, n]] : [];
  }));
  return result;
}

function sanitizeStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = {};
  for (const key of ['schemaVersion', 'currentTokens', 'inputTokens', 'cacheReadTokens', 'outputTokens',
    'cacheHitRate', 'effectiveBudget', 'physicalWindow', 'comfortPct', 'physicalPct']) {
    if (Object.hasOwn(raw, key)) result[key] = configNumber(raw[key], 0);
  }
  for (const key of ['conversationId', 'model', 'updatedAt']) {
    if (typeof raw[key] === 'string') result[key] = redactSensitiveText(raw[key]);
  }
  if (['green', 'yellow', 'orange', 'red'].includes(raw.level)) result.level = raw.level;
  if (typeof raw.usedDefaultWindow === 'boolean') result.usedDefaultWindow = raw.usedDefaultWindow;
  if (typeof raw.isSubagent === 'boolean') result.isSubagent = raw.isSubagent;
  if (raw.integrations && typeof raw.integrations === 'object') {
    result.integrations = {
      hasAgyMemory: raw.integrations.hasAgyMemory === true,
      hasBillionContext: raw.integrations.hasBillionContext === true,
    };
  }
  return result;
}

function publicStatus(dataDir, opts = {}) {
  return sanitizeStatus(readLatestStatus(dataDir, opts));
}

function publicSessionStatuses(dataDir, limit = 12) {
  return readSessionStatuses(dataDir, { limit }).map(sanitizeStatus).filter(Boolean);
}

function compactAuditReport(auditReport) {
  return {
    ...auditReport,
    globalMcp: auditReport.globalMcp
      ? {
          configPath: auditReport.globalMcp.configPath,
          exists: Boolean(auditReport.globalMcp.exists),
          error: auditReport.globalMcp.error || null,
          servers: auditReport.globalMcp.servers || [],
          disabledServers: auditReport.globalMcp.disabledServers || [],
          mcpTools: {
            total: auditReport.globalMcp.mcpTools?.total || 0,
            eager: auditReport.globalMcp.mcpTools?.eager || 0,
            lazy: auditReport.globalMcp.mcpTools?.lazy || 0,
            eagerTokens: auditReport.globalMcp.mcpTools?.eagerTokens || 0,
            lazyTokens: auditReport.globalMcp.mcpTools?.lazyTokens || 0,
            cacheFound: Boolean(auditReport.globalMcp.mcpTools?.cacheFound),
          },
          eagerHostOverheadTokens: auditReport.globalMcp.eagerHostOverheadTokens || 0,
        }
      : null,
    plugins: auditReport.plugins.map((p) => ({
      dirName: p.dirName,
      name: p.name,
      displayName: p.displayName,
      version: p.version,
      disabled: Boolean(p.disabled),
      manifestError: p.manifestError,
      rules: {
        files: p.rules.files,
        chars: p.rules.chars,
        estimatedTokens: p.rules.estimatedTokens,
      },
      mcpServers: p.mcpServers,
      mcpTools: {
        total: p.mcpTools.total,
        eager: p.mcpTools.eager,
        lazy: p.mcpTools.lazy,
        eagerTokens: p.mcpTools.eagerTokens,
        lazyTokens: p.mcpTools.lazyTokens,
        cacheFound: p.mcpTools.cacheFound,
      },
      hooks: p.hooks,
      hookHandlers: p.hookHandlers,
      skillsCount: p.skills.length,
      skillDescTokens: p.skillDetails?.estimatedTokens || 0,
      customAgents: p.customAgents,
      sidecars: p.sidecars || { count: 0, names: [], registeredCount: 0 },
      uiPanels: p.uiPanels || { count: 0, totalBytes: 0, maxBytes: 0, files: [], overNoticeCount: 0, overWarnCount: 0 },
      alwaysOnTokens: p.alwaysOnTokens,
      eagerHostOverheadTokens: p.eagerHostOverheadTokens || 0,
    })),
  };
}

function getCompactAudit(pluginsDir, agyRoot, { budgetTokens = 20000, forceRefresh = false } = {}) {
  const safeBudget = Number(budgetTokens) || 20000;
  const mcpCacheDir = path.join(agyRoot, 'mcp');
  const cacheKey = `${pluginsDir}\0${mcpCacheDir}\0${safeBudget}`;
  const now = Date.now();
  if (!forceRefresh && auditCache.compact && auditCache.key === cacheKey && now - auditCache.at < AUDIT_CACHE_TTL_MS) {
    return { compact: auditCache.compact, fromCache: true };
  }
  const auditReport = auditInstalledPlugins(pluginsDir, {
    budgetTokens: safeBudget,
    mcpCacheDir,
  });
  const compact = compactAuditReport(auditReport);
  auditCache = { key: cacheKey, at: now, compact };
  return { compact, fromCache: false };
}

function buildSnapshot(dataDir, opts = {}) {
  ensureDataDir(dataDir);
  const config = publicConfig(dataDir);
  const targetCid = typeof opts.conversationId === 'string' && opts.conversationId.trim() ? opts.conversationId.trim() : '';
  const latestStatus = publicStatus(dataDir, targetCid ? { conversationId: targetCid } : {});
  const sessionStatuses = publicSessionStatuses(dataDir, 12);
  const integrations = detectIntegrations(config);
  const agyRoot = resolveAgyRoot();
  const pluginsDir = resolvePluginsDir();

  const tab = typeof opts.tab === 'string' ? opts.tab : '';
  const includeInbox =
    typeof opts.includeInbox === 'boolean'
      ? opts.includeInbox
      : tab
        ? tab === 'inbox' || tab === 'receipt'
        : true;
  const includeAudit =
    typeof opts.includeAudit === 'boolean'
      ? opts.includeAudit
      : tab
        ? tab === 'audit'
        : true;

  const inboxReport = includeInbox
    ? scanSentinelInbox({
        agyRoot,
        stalledMinutes: config.stalledMinutes || 5,
        limit: 25,
      })
    : undefined;

  let compactAudit;
  let auditFromCache = false;
  if (includeAudit) {
    const res = getCompactAudit(pluginsDir, agyRoot, {
      budgetTokens: opts.budgetTokens,
      forceRefresh: Boolean(opts.forceAuditRefresh),
    });
    compactAudit = res.compact;
    auditFromCache = res.fromCache;
  }

  return {
    schemaVersion: 1,
    version: PKG_VERSION,
    generatedAt: new Date().toISOString(),
    dataDir,
    integrations,
    config,
    latestStatus,
    sessionStatuses,
    ...(inboxReport !== undefined ? { inbox: inboxReport } : {}),
    ...(compactAudit !== undefined ? { audit: compactAudit, auditFromCache } : {}),
    ...(opts.tab ? { initialTab: opts.tab } : {}),
    ...(opts.conversationId ? { initialConversationId: opts.conversationId } : {}),
  };
}

const TOOLS = [
  {
    name: 'sentinel_open',
    title: '哈基哨兵',
    description:
      '打开哈基哨兵（AGY Sentinel）独立左侧栏/分屏控制台，默认打开上下文双标尺水位与配置（watermark），也可切换至哨戒收件箱（inbox）、客观退出码交付回执（ReceiptV1）及插件常驻开销审计。所有参数均可选。',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['watermark', 'inbox', 'receipt', 'audit'],
          description: '可选初始标签页（默认 watermark）：watermark（水位与配置）/ inbox（哨戒收件箱）/ receipt（交付回执）/ audit（插件审计）。',
        },
        conversationId: {
          type: 'string',
          description: '可选初始选中的会话 ID（用于交付回执）。',
        },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '哈基哨兵 · 哨戒台' },
          { type: 'global', title: '哈基哨兵' },
        ],
      },
    },
  },
  {
    name: 'sentinel_inspect',
    title: '哨兵只读巡检',
    description:
      '只读巡检本机运行时控制面：查看当前上下文水位（status）、多会话与待决策收件箱（inbox）、客观退出码交付回执（receipt）或插件常驻开销与健康审计（audit）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'inbox', 'receipt', 'audit'],
          description: '巡检类型，默认 status。',
        },
        conversationId: {
          type: 'string',
          description: '会话 ID（action=receipt 时优先指定；省略则自动取最近活跃会话）。',
        },
        workspacePath: {
          type: 'string',
          description: '可选工作区本地路径，用于在交付回执中附带只读 Git 状态（--no-optional-locks）。',
        },
        budgetTokens: {
          type: 'number',
          description: '可选插件审计参考预算（默认 20000）。',
        },
      },
    },
  },
  {
    name: 'sentinel_ui_snapshot',
    title: '哨兵面板快照',
    description: '（仅面板调用）按当前标签页按需刷新哨戒收件箱、上下文水位、配置与插件审计快照（支持 60 秒审计缓存）。',
    inputSchema: {
      type: 'object',
      properties: {
        budgetTokens: { type: 'number' },
        tab: { type: 'string', enum: ['watermark', 'inbox', 'receipt', 'audit'] },
        includeInbox: { type: 'boolean' },
        includeAudit: { type: 'boolean' },
        forceAuditRefresh: { type: 'boolean' },
        conversationId: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'sentinel_ui_receipt',
    title: '生成交付回执',
    description: '（仅面板调用）按会话 ID 生成 ReceiptV1 客观交付回执。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        workspacePath: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'sentinel_ui_config_save',
    title: '保存哨兵配置',
    description: '（仅面板调用）校验并原子保存 ~/.agy-ctx-guard/config.json。',
    inputSchema: {
      type: 'object',
      properties: {
        patch: { type: 'object' },
      },
      required: ['patch'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function sendResult(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function appResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function formatStatusSummary(latest, config) {
  if (!latest) {
    return `暂无实时水位快照（默认黄金舒适上限 ${formatTokensShort(config.comfortCap)}，投递模式 ${config.deliveryMode}）。`;
  }
  const cPct = Math.round((Number(latest.comfortPct) || 0) * 100);
  const hit = Math.round((Number(latest.cacheHitRate) || 0) * 100);
  const fallbackNote = latest.usedDefaultWindow ? ' · 未识别模型暂按默认窗' : '';
  return `最新会话 ${latest.conversationId?.slice(0, 8) || '-'}｜模型 ${latest.model || 'unknown'}｜水位 ${formatTokensShort(latest.currentTokens)}（舒适上限 ${cPct}% · 档位 ${latest.level} · 缓存命中 ${hit}%${fallbackNote}）`;
}

function formatInboxSummary(report) {
  const s = report.stats;
  const parts = [
    `哨戒巡检：运行中 ${s.runningCount} · 待决策/收件箱 ${s.inboxCount}（审批 ${s.approvalCount} / 提问 ${s.questionCount} / 停滞 ${s.stalledCount} / 锁 ${s.lockCount}）`,
    `已跳过定时器/daemon ${s.skippedTimersCount} 个`,
  ];
  if (report.safeMode?.active) {
    parts.push(`⚠️ 已触发只读安全降级：${report.safeMode.reason}`);
  }
  return parts.join('｜');
}

function handleToolCall(name, args) {
  const dataDir = getDataDir();
  const agyRoot = resolveAgyRoot();
  const pluginsDir = resolvePluginsDir();

  if (name === 'sentinel_open') {
    const snapshot = buildSnapshot(dataDir, {
      tab: typeof args.tab === 'string' ? args.tab : undefined,
      conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
      includeInbox: true,
      includeAudit: true,
    });
    const summary = `${formatStatusSummary(snapshot.latestStatus, snapshot.config)}｜${formatInboxSummary(snapshot.inbox)}`;
    return appResult(summary, snapshot);
  }

  if (name === 'sentinel_inspect') {
    const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    ensureDataDir(dataDir);
    const config = publicConfig(dataDir);

    if (action === 'status') {
      const targetCid = typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : '';
      const latestStatus = publicStatus(dataDir, targetCid ? { conversationId: targetCid } : {});
      const sessions = publicSessionStatuses(dataDir, 12);
      const integrations = detectIntegrations(config);
      return appResult(formatStatusSummary(latestStatus, config), {
        action: 'status',
        dataDir,
        config,
        latestStatus,
        sessions,
        integrations,
      });
    }

    if (action === 'inbox') {
      const report = scanSentinelInbox({
        agyRoot,
        stalledMinutes: config.stalledMinutes || 5,
        limit: 25,
      });
      return appResult(formatInboxSummary(report), { action: 'inbox', ...report });
    }

    if (action === 'receipt') {
      let cid = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
      let workspacePath = typeof args.workspacePath === 'string' ? args.workspacePath.trim() : '';
      if (!cid) {
        const inbox = scanSentinelInbox({ agyRoot, limit: 5 });
        const first = inbox.activeSessions?.[0];
        if (first) {
          cid = first.conversationId;
          if (!workspacePath && first.workspacePath) workspacePath = first.workspacePath;
        }
      }
      if (!cid) {
        const latest = readLatestStatus(dataDir);
        if (latest?.conversationId) cid = latest.conversationId;
      }
      const receipt = generateReceiptV1({
        conversationId: cid,
        workspacePath: workspacePath || undefined,
        agyRoot,
      });
      return appResult(receipt.markdown || receipt.summary, { action: 'receipt', ...receipt });
    }

    if (action === 'audit') {
      const budgetTokens = Number(args.budgetTokens) || 20000;
      const mcpCacheDir = path.join(agyRoot, 'mcp');
      const report = auditInstalledPlugins(pluginsDir, {
        budgetTokens,
        mcpCacheDir,
      });
      auditCache = {
        key: `${pluginsDir}\0${mcpCacheDir}\0${budgetTokens}`,
        at: Date.now(),
        compact: compactAuditReport(report),
      };
      return appResult(formatAuditReport(report), { action: 'audit', ...report });
    }

    throw new SentinelError(`不支持的巡检类型：${action}`);
  }

  if (name === 'sentinel_ui_snapshot') {
    const snapshot = buildSnapshot(dataDir, {
      budgetTokens: args.budgetTokens,
      tab: typeof args.tab === 'string' ? args.tab : undefined,
      includeInbox: typeof args.includeInbox === 'boolean' ? args.includeInbox : undefined,
      includeAudit: typeof args.includeAudit === 'boolean' ? args.includeAudit : undefined,
      forceAuditRefresh: args.forceAuditRefresh === true,
      conversationId: typeof args.conversationId === 'string' ? args.conversationId : undefined,
    });
    return appResult('ok', snapshot);
  }

  if (name === 'sentinel_ui_receipt') {
    const cid = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
    const workspacePath = typeof args.workspacePath === 'string' ? args.workspacePath.trim() : '';
    const receipt = generateReceiptV1({
      conversationId: cid,
      workspacePath: workspacePath || undefined,
      agyRoot,
    });
    return appResult(receipt.summary, receipt);
  }

  if (name === 'sentinel_ui_config_save') {
    if (!Object.hasOwn(args, 'patch')) throw new SentinelError('缺少必填配置补丁 patch。');
    saveConfig(dataDir, args.patch);
    const snapshot = buildSnapshot(dataDir, { includeInbox: false, includeAudit: false });
    return appResult('配置已保存', snapshot);
  }

  return textResult(`未知工具：${name}`, true);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') return sendResult(id, {});
    if (method === 'tools/list') return sendResult(id, { tools: TOOLS });

    if (method === 'tools/call') {
      const args = params && Object.hasOwn(params, 'arguments') ? params.arguments : {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new SentinelError('工具参数必须是对象。');
      }
      return sendResult(id, handleToolCall(params?.name, args));
    }

    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: '哈基哨兵',
            description: 'Antigravity 运行时哨戒台：水位预警、SQLite 监控、交付回执与插件审计',
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    }

    if (method === 'resources/read') {
      if (params?.uri !== APP_URI) return sendError(id, -32602, '未知资源 URI。');
      return sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: readAppHtml(),
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
    }

    return sendError(id, -32601, '未知方法。');
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(
        id,
        textResult(err instanceof SentinelError ? err.message : err?.message || '操作失败，请稍后重试。', true)
      );
    }
    return sendError(
      id,
      -32603,
      method === 'resources/read' ? '面板读取失败，请确认已构建 ui/sentinel.html。' : '请求处理失败。'
    );
  }
}

function dispatchLine(line) {
  if (!line.trim()) return;
  try {
    handleMessage(JSON.parse(line));
  } catch {
    sendError(null, -32700, 'JSON 格式无效。');
  }
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
let fragments = [];
let length = 0;
let discard = false;

process.stdin.on('data', (chunk) => {
  let start = 0;
  while (start < chunk.length) {
    const lf = chunk.indexOf(10, start);
    const end = lf < 0 ? chunk.length : lf;
    if (!discard) {
      length += end - start;
      if (length > MAX_FRAME_BYTES) {
        fragments = [];
        discard = true;
        sendError(null, -32600, '请求超过 16 MiB 限制。');
      } else if (end > start) {
        fragments.push(chunk.subarray(start, end));
      }
    }
    if (lf < 0) break;
    if (!discard) dispatchLine(Buffer.concat(fragments, length).toString('utf8'));
    fragments = [];
    length = 0;
    discard = false;
    start = lf + 1;
  }
});
process.stdin.on('end', () => {
  if (!discard && length) dispatchLine(Buffer.concat(fragments, length).toString('utf8'));
});
process.stdin.on('error', () => process.exit(1));
process.stdout.on('error', (err) => process.exit(err.code === 'EPIPE' ? 0 : 1));
