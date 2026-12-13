import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditInstalledPlugins,
  formatAuditReport,
  UI_HTML_NOTICE_BYTES,
  UI_HTML_WARN_BYTES,
} from '../lib/audit.mjs';
import {
  readLatestStatus,
  readSessionStatuses,
  saveConfig,
  writeLatestStatus,
} from '../lib/config.mjs';
import { evaluateContextGuard, recordStopTelemetry } from '../lib/guard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTranscript(filePath, model, inputTokens, cacheReadTokens = 0) {
  const lines = [
    JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'hi' }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model,
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: 100,
    }),
  ];
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

function runMcpFrames(frames, { cwd, dataDir, agyRoot, pluginsDir, scriptPath = SERVER_SCRIPT }) {
  const child = spawnSync(process.execPath, [scriptPath], {
    cwd,
    timeout: 8000,
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: cwd,
      USERPROFILE: cwd,
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      AGY_CTX_GUARD_HOME: dataDir,
      AGY_CTX_GUARD_AGY_ROOT: agyRoot,
      AGY_CTX_GUARD_PLUGINS_DIR: pluginsDir,
    },
    input: frames.map((frame, id) => JSON.stringify({ jsonrpc: '2.0', id, ...frame })).join('\n') + '\n',
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('热路径优化: 绿灯正常态跳过 state.json 写盘与加锁，且遥测免 fsyncSync（saveConfig 仍保 fsyncSync）', (t) => {
  const dir = makeTempDir(t, 'agy-hotpath-');
  const trPath = path.join(dir, 'transcript.jsonl');
  writeTranscript(trPath, 'gemini-4-neon-high', 5000, 45000); // 50K / 400K = 12.5% 绿灯

  let fsyncCalls = 0;
  const origFsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (...args) => {
    fsyncCalls += 1;
    return origFsync(...args);
  });

  // 1. 绿灯首次评估：不建 state.json、不建锁、0 次 fsyncSync
  const r1 = evaluateContextGuard(dir, { conversationId: 'conv-green-1', transcriptPath: trPath });
  assert.equal(r1.level, 'green');
  assert.equal(r1.emit, false);
  assert.equal(r1.skippedStateWrite, true);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
  assert.equal(fsyncCalls, 0);

  // 2. Stop 遥测：0 次 fsyncSync
  const stopSnap = recordStopTelemetry(dir, { conversationId: 'conv-green-1', transcriptPath: trPath });
  assert.equal(stopSnap.currentTokens, 50000);
  assert.equal(fsyncCalls, 0);

  // 3. 升高至黄灯：写入 state.json，且 state.json + latest-status 均免 fsyncSync
  writeTranscript(trPath, 'gemini-4-neon-high', 10000, 240000); // 250K = 62.5% 黄灯
  const r2 = evaluateContextGuard(dir, { conversationId: 'conv-green-1', transcriptPath: trPath });
  assert.equal(r2.level, 'yellow');
  assert.equal(r2.emit, true);
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), true);
  assert.equal(fsyncCalls, 0);

  // 4. 关键配置文件 saveConfig 仍必须调用 fsyncSync 保证落盘持久性
  saveConfig(dir, { comfortCap: 350000 });
  assert.ok(fsyncCalls >= 1, 'saveConfig 应保留 fsyncSync');
});

test('会话隔离: 多子代理并发写入互不串台，按 conversationId 精准读取并兼容旧 latest-status.json', (t) => {
  const dir = makeTempDir(t, 'agy-session-iso-');

  // 1. 主会话写入
  writeLatestStatus(dir, {
    conversationId: 'conv-main-001',
    model: 'gemini-4-neon-high',
    currentTokens: 280000,
    comfortPct: 0.7,
    level: 'yellow',
    updatedAt: '2026-12-13T10:00:00.000Z',
  });
  // 2. 子代理随后写入（覆盖 latest-status.json，但不应破坏主会话隔离文件）
  writeLatestStatus(dir, {
    conversationId: 'conv-sub-002',
    isSubagent: true,
    model: 'gemini-4-flash',
    currentTokens: 18000,
    comfortPct: 0.045,
    level: 'green',
    updatedAt: '2026-12-13T10:00:05.000Z',
  });

  // 按会话精准读取互不串台
  const mainStatus = readLatestStatus(dir, { conversationId: 'conv-main-001' });
  const subStatus = readLatestStatus(dir, { conversationId: 'conv-sub-002' });
  assert.equal(mainStatus.currentTokens, 280000);
  assert.equal(mainStatus.level, 'yellow');
  assert.equal(subStatus.currentTokens, 18000);
  assert.equal(subStatus.isSubagent, true);

  // preferMainSession 优先返回非子代理主会话
  assert.equal(readLatestStatus(dir, { preferMainSession: true }).conversationId, 'conv-main-001');
  // 兼容旧调用：无参读取仍返回最新一次快照
  assert.equal(readLatestStatus(dir).conversationId, 'conv-sub-002');
  // 列表按 updatedAt 降序包含两个会话
  const all = readSessionStatuses(dir);
  assert.deepEqual(all.map((s) => s.conversationId), ['conv-sub-002', 'conv-main-001']);

  // 非法/带路径穿越字符的会话 ID 自动哈希隔离，绝不逃逸 sessions/
  writeLatestStatus(dir, {
    conversationId: '../escape/evil',
    currentTokens: 999,
    level: 'green',
    updatedAt: '2026-12-13T10:00:10.000Z',
  });
  assert.equal(fs.existsSync(path.join(dir, 'escape')), false);
  assert.equal(readLatestStatus(dir, { conversationId: '../escape/evil' }).currentTokens, 999);

  // 兼容纯旧数据目录（只有 latest-status.json，没有 sessions/ 目录）
  const legacyDir = makeTempDir(t, 'agy-session-legacy-');
  fs.writeFileSync(
    path.join(legacyDir, 'latest-status.json'),
    JSON.stringify({ conversationId: 'legacy-only', currentTokens: 12345, level: 'green', updatedAt: '2026-12-13T09:00:00Z' })
  );
  assert.equal(readLatestStatus(legacyDir, { conversationId: 'legacy-only' }).currentTokens, 12345);
  assert.equal(readSessionStatuses(legacyDir).length, 1);

  // 超过 24 个会话自动裁剪旧文件，防 sessions/ 目录无限增长
  const pruneDir = makeTempDir(t, 'agy-session-prune-');
  for (let i = 1; i <= 28; i++) {
    writeLatestStatus(pruneDir, {
      conversationId: `sess-${String(i).padStart(2, '0')}`,
      currentTokens: i * 1000,
      level: 'green',
      updatedAt: `2026-12-13T10:00:${String(i).padStart(2, '0')}.000Z`,
    });
  }
  const files = fs.readdirSync(path.join(pruneDir, 'sessions')).filter((f) => f.endsWith('.json'));
  assert.ok(files.length <= 24, `预期 sessions/ 裁剪至 <= 24，实际 ${files.length}`);
});

test('MCP Server: 安装态无 package.json 时优先读 plugin.json 版本号，且 Tab 快照按需跳过/缓存审计', (t) => {
  const root = makeTempDir(t, 'agy-mcp-maint-');
  const dataDir = path.join(root, 'data');
  const agyRoot = path.join(root, 'antigravity');
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  // 1. 构造无 package.json 的模拟安装目录，验证 PKG_VERSION 读 plugin.json
  const fakeInstall = path.join(root, 'installed-plugin');
  fs.mkdirSync(path.join(fakeInstall, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(fakeInstall, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(fakeInstall, 'plugin.json'), JSON.stringify({ name: 'agy-ctx-guard', version: '9.8.7' }));
  fs.copyFileSync(SERVER_SCRIPT, path.join(fakeInstall, 'scripts', 'mcp-server.mjs'));
  for (const libFile of fs.readdirSync(path.join(REPO_ROOT, 'lib'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'lib', libFile), path.join(fakeInstall, 'lib', libFile));
  }

  const [initMsg] = runMcpFrames([{ method: 'initialize', params: { protocolVersion: '2024-11-05' } }], {
    cwd: root,
    dataDir,
    agyRoot,
    pluginsDir,
    scriptPath: path.join(fakeInstall, 'scripts', 'mcp-server.mjs'),
  });
  assert.equal(initMsg.result.serverInfo.version, '9.8.7');

  // 2. 验证 Tab 按需快照、60s 审计缓存与按 conversationId 查 status
  writeLatestStatus(dataDir, {
    conversationId: 'cid-a',
    currentTokens: 42000,
    level: 'green',
    updatedAt: '2026-12-13T10:00:00.000Z',
  });
  writeLatestStatus(dataDir, {
    conversationId: 'cid-b',
    currentTokens: 99000,
    level: 'green',
    updatedAt: '2026-12-13T10:00:05.000Z',
  });

  const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
  const msgs = runMcpFrames(
    [
      call('sentinel_ui_snapshot', { tab: 'watermark' }),
      call('sentinel_ui_snapshot', { tab: 'audit' }),
      call('sentinel_ui_snapshot', { tab: 'audit' }),
      call('sentinel_ui_snapshot', { tab: 'audit', forceAuditRefresh: true }),
      call('sentinel_inspect', { action: 'status', conversationId: 'cid-a' }),
    ],
    { cwd: root, dataDir, agyRoot, pluginsDir }
  );

  // watermark tab 不返回 inbox 与 audit
  assert.equal(msgs[0].result.structuredContent.inbox, undefined);
  assert.equal(msgs[0].result.structuredContent.audit, undefined);
  assert.equal(msgs[0].result.structuredContent.sessionStatuses.length, 2);

  // audit tab 首次扫描 -> 二次命中 60s 缓存 -> forceAuditRefresh 强制重扫
  assert.equal(msgs[1].result.structuredContent.auditFromCache, false);
  assert.equal(msgs[2].result.structuredContent.auditFromCache, true);
  assert.equal(msgs[3].result.structuredContent.auditFromCache, false);

  // status 按 conversationId 隔离查询
  assert.equal(msgs[4].result.structuredContent.latestStatus.conversationId, 'cid-a');
  assert.equal(msgs[4].result.structuredContent.latestStatus.currentTokens, 42000);
  assert.equal(msgs[4].result.structuredContent.sessions.length, 2);
});

test('audit 增强: 纳管全局 mcp_config.json、插件 sidecars/ 与 HTML 面板 250KB/850KB 红线检测', (t) => {
  const root = makeTempDir(t, 'agy-audit-enhance-');
  const pluginsDir = path.join(root, 'plugins');
  const mcpCacheDir = path.join(root, 'mcp-cache');
  const globalMcpPath = path.join(root, 'mcp_config.json');
  const hostConfigPath = path.join(root, 'config.json');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(mcpCacheDir, { recursive: true });

  // 1. 全局 mcp_config.json（模拟 dsh-baton 默认懒加载 + 一个禁用服务，确保 env 密钥不泄露）
  fs.writeFileSync(
    globalMcpPath,
    JSON.stringify({
      mcpServers: {
        'dsh-baton': {
          command: 'node',
          args: ['server.mjs'],
          env: { API_KEY: 'TOP_SECRET_GLOBAL_KEY' },
        },
        'disabled-global': {
          command: 'node',
          disabled: true,
        },
      },
    })
  );
  const batonCache = path.join(mcpCacheDir, 'dsh-baton');
  fs.mkdirSync(batonCache, { recursive: true });
  fs.writeFileSync(path.join(batonCache, 'dsh_send.json'), JSON.stringify({ name: 'dsh_send', description: '发送任务' }));
  fs.writeFileSync(path.join(batonCache, 'dsh_status.json'), JSON.stringify({ name: 'dsh_status', description: '查状态' }));

  // 2. 宿主 config.json（登记 sidecars 与禁用插件）
  fs.writeFileSync(
    hostConfigPath,
    JSON.stringify({
      plugins: { 'disabled-bloated': { enabled: false } },
      sidecars: {
        'swarm-plug/swarm_board': { schemaVersion: 1 },
      },
    })
  );

  // 3. 插件 A：健康面板 (60 KB) + 1 个 sidecar 目录
  const pOk = path.join(pluginsDir, 'healthy-app');
  fs.mkdirSync(path.join(pOk, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(pOk, 'sidecars', 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(pOk, 'plugin.json'), JSON.stringify({ name: 'healthy-app', version: '1.0.0' }));
  fs.writeFileSync(path.join(pOk, 'ui', 'panel.html'), 'a'.repeat(60 * 1024));
  fs.writeFileSync(path.join(pOk, 'sidecars', 'daemon', 'sidecar.json'), '{}');

  // 4. 插件 B：> 250 KB 轻提醒面板 (300 KB) + hostConfig 登记的 sidecar
  const pNotice = path.join(pluginsDir, 'swarm-plug');
  fs.mkdirSync(path.join(pNotice, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(pNotice, 'plugin.json'), JSON.stringify({ name: 'swarm-plug', version: '1.0.0' }));
  fs.writeFileSync(path.join(pNotice, 'ui', 'mid.html'), 'b'.repeat(UI_HTML_NOTICE_BYTES + 20 * 1024));

  // 5. 插件 C：> 850 KB 红线预警面板 (900 KB) + 源码目录 ui/src/big.html 不应误报
  const pWarn = path.join(pluginsDir, 'heavy-app');
  fs.mkdirSync(path.join(pWarn, 'ui', 'src'), { recursive: true });
  fs.writeFileSync(path.join(pWarn, 'plugin.json'), JSON.stringify({ name: 'heavy-app', version: '1.0.0' }));
  fs.writeFileSync(path.join(pWarn, 'ui', 'heavy.html'), 'c'.repeat(UI_HTML_WARN_BYTES + 50 * 1024));
  fs.writeFileSync(path.join(pWarn, 'ui', 'src', 'template.html'), 'x'.repeat(UI_HTML_WARN_BYTES + 100 * 1024));

  // 6. 插件 D：已禁用插件的超大面板不触发告警、不计入启用统计
  const pDisabled = path.join(pluginsDir, 'disabled-bloated');
  fs.mkdirSync(path.join(pDisabled, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(pDisabled, 'plugin.json'), JSON.stringify({ name: 'disabled-bloated', version: '1.0.0' }));
  fs.writeFileSync(path.join(pDisabled, 'ui', 'huge.html'), 'd'.repeat(UI_HTML_WARN_BYTES + 100 * 1024));

  const report = auditInstalledPlugins(pluginsDir, {
    mcpCacheDir,
    hostConfigPath,
    globalMcpConfigPath: globalMcpPath,
  });

  // 全局 MCP 断言
  assert.deepEqual(report.globalMcp.servers, ['dsh-baton']);
  assert.deepEqual(report.globalMcp.disabledServers, ['disabled-global']);
  assert.equal(report.globalMcp.mcpTools.total, 2);
  assert.equal(report.globalMcp.mcpTools.lazy, 2);
  assert.equal(report.globalMcp.mcpTools.eager, 0);
  assert.equal(report.totals.globalMcpServers, 1);
  assert.equal(report.totals.totalMcpServers, 1);
  assert.equal(report.totals.totalLazyMcpTools, 2);
  assert.equal(JSON.stringify(report).includes('TOP_SECRET_GLOBAL_KEY'), false);

  // Sidecar 断言
  assert.equal(report.totals.totalSidecarPlugins, 2);
  assert.equal(report.totals.totalSidecars, 2);
  const swarmItem = report.plugins.find((p) => p.dirName === 'swarm-plug');
  assert.deepEqual(swarmItem.sidecars.names, ['swarm_board']);

  // HTML 面板红线检测断言（跳过 ui/src 与禁用插件）
  assert.equal(report.totals.totalUiPanels, 3);
  assert.equal(report.totals.uiPanelNoticeCount, 1);
  assert.equal(report.totals.uiPanelWarnCount, 1);
  assert.ok(report.healthWarnings.some((w) => w.includes('面板体积轻提醒') && w.includes('swarm-plug/ui/mid.html')));
  assert.ok(report.healthWarnings.some((w) => w.includes('面板红线预警') && w.includes('heavy-app/ui/heavy.html')));
  assert.equal(report.healthWarnings.some((w) => w.includes('disabled-bloated')), false);
  assert.equal(report.healthWarnings.some((w) => w.includes('template.html')), false);

  // 文本报告包含全局 MCP、Sidecar 与面板红线信息
  const text = formatAuditReport(report);
  assert.match(text, /全局 MCP/);
  assert.match(text, /dsh-baton/);
  assert.match(text, /常驻 Sidecar 进程/);
  assert.match(text, /面板超850KB红线/);
  assert.match(text, /面板超250KB提醒/);
});
