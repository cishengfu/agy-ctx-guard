import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { readConfig, readLatestStatus, saveConfig, writeLatestStatus } from '../lib/config.mjs';
import { analyzeShellCommand, collectGitSnapshot, generateReceiptV1 } from '../lib/receipt.mjs';
import {
  inspectConversationSteps,
  redactCommandText,
  resetObserverState,
  scanSentinelInbox,
} from '../lib/sqlite-observer.mjs';
import { installPlugin, resolveMcpRuntime } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createSummariesDb(agyRoot, rows) {
  const dbPath = path.join(agyRoot, 'conversation_summaries.db');
  fs.mkdirSync(agyRoot, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT "[]",
      status TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, step_count, last_modified_time, workspace_uris,
      status, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.conversation_id,
      r.title || '',
      r.step_count || 0,
      r.last_modified_time,
      JSON.stringify(r.workspace_uris || []),
      r.status || 'CASCADE_RUN_STATUS_RUNNING',
      r.agent_name || '',
      r.parent_conversation_id || '',
      r.nesting_depth || 0,
      r.not_fully_idle ?? 1,
      r.killed ?? 0
    );
  }
  db.close();
  return dbPath;
}

function createConvStepsDb(agyRoot, cid, steps, { keepWal = false } = {}) {
  const convDir = path.join(agyRoot, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${cid}.db`);
  const db = new DatabaseSync(dbPath);
  if (keepWal) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 132,
      status INTEGER NOT NULL DEFAULT 0,
      has_subtrajectory INTEGER NOT NULL DEFAULT 0,
      permissions BLOB,
      task_details BLOB,
      step_payload BLOB
    );
  `);
  const stmt = db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, permissions, task_details, step_payload) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const s of steps) {
    stmt.run(
      s.idx,
      s.step_type ?? 132,
      s.status ?? 1,
      s.has_subtrajectory ? 1 : 0,
      s.permissions ? Buffer.from(s.permissions, 'utf8') : null,
      s.task_details ? Buffer.from(s.task_details, 'utf8') : null,
      s.step_payload ? Buffer.from(s.step_payload, 'utf8') : null
    );
  }
  if (!keepWal) {
    db.close();
    return { dbPath, close: () => {} };
  }
  return { dbPath, close: () => db.close() };
}

test('sqlite-observer: 空闲库 ?immutable=1 打开零 sidecar 残留 + 活跃 WAL 只读 + 优先级冒泡 + 定时器排除', (t) => {
  resetObserverState();
  const root = makeTempDir(t, 'agy-sentinel-sqlite-');
  const agyRoot = path.join(root, 'antigravity');
  const now = Date.parse('2026-12-03T10:00:00Z');
  const tenMinsAgo = new Date(now - 10 * 60 * 1000).toISOString();
  const oneMinAgo = new Date(now - 60 * 1000).toISOString();

  createSummariesDb(agyRoot, [
    {
      conversation_id: 'cid-lock',
      title: '锁竞争会话',
      last_modified_time: oneMinAgo,
      workspace_uris: ['file:///C:/repo/demo'],
    },
    {
      conversation_id: 'cid-approval-sub',
      title: '子代理等待审批',
      last_modified_time: oneMinAgo,
      parent_conversation_id: 'cid-parent',
      nesting_depth: 1,
      agent_name: 'research',
    },
    {
      conversation_id: 'cid-approval-main',
      title: '主对话等待审批',
      last_modified_time: oneMinAgo,
    },
    {
      conversation_id: 'cid-question',
      title: '提问等待回答',
      last_modified_time: oneMinAgo,
    },
    {
      conversation_id: 'cid-timer-only',
      title: '定时巡检器',
      last_modified_time: tenMinsAgo,
    },
    {
      conversation_id: 'cid-stalled',
      title: '卡死命令会话',
      last_modified_time: tenMinsAgo,
    },
  ]);

  // 1. cid-lock (空闲库，无 wal/shm)
  createConvStepsDb(agyRoot, 'cid-lock', [
    { idx: 1, status: 1, step_payload: 'run_command {"CommandLine":"git status"} waiting for lock index.lock' },
  ]);
  // 2. cid-approval-sub (子代理，测试冒泡 +2)
  createConvStepsDb(agyRoot, 'cid-approval-sub', [
    {
      idx: 2,
      status: 8,
      step_payload: 'run_command {"CommandLine":"curl -H \\"Authorization: Bearer ghp_abcdef1234567890\\" https://api.example.com"}',
    },
  ]);
  // 3. cid-approval-main
  createConvStepsDb(agyRoot, 'cid-approval-main', [
    { idx: 3, status: 8, step_payload: 'run_command {"CommandLine":"node deploy.mjs --token=secret123"}' },
  ]);
  // 4. cid-question (活跃 WAL 库，保持连接打开验证无 SQLITE_BUSY)
  const walHandle = createConvStepsDb(
    agyRoot,
    'cid-question',
    [{ idx: 4, status: 1, step_payload: 'ask_question {"questions":[{"question":"选哪个?"}]}' }],
    { keepWal: true }
  );
  try {
    // 5. cid-timer-only (仅 schedule + isDaemon，绝不误报停滞)
    createConvStepsDb(agyRoot, 'cid-timer-only', [
      { idx: 5, status: 1, step_payload: 'schedule {"DurationSeconds":60,"Prompt":"wait"}' },
      { idx: 6, status: 1, step_payload: 'run_command {"CommandLine":"node dev.mjs","IsDaemon":true}' },
    ]);
    // 6. cid-stalled (10 分钟前更新的非 timer 命令，应标 stalled)
    createConvStepsDb(agyRoot, 'cid-stalled', [
      { idx: 7, status: 1, step_payload: 'run_command {"CommandLine":"npm test OPENAI_API_KEY=sk-1234567890abcdef"}' },
    ]);

    const report = scanSentinelInbox({ agyRoot, stalledMinutes: 5, now });
    assert.equal(report.sqliteAvailable, true);
    assert.equal(report.safeMode.active, false);
    assert.equal(report.stats.skippedTimersCount, 2);
    assert.equal(report.stats.stalledCount, 1);

    // 验证空闲库 cid-lock 目录无 -wal / -shm 残留
    const convDir = path.join(agyRoot, 'conversations');
    assert.equal(fs.existsSync(path.join(convDir, 'cid-lock.db-wal')), false);
    assert.equal(fs.existsSync(path.join(convDir, 'cid-lock.db-shm')), false);

    // 排序验证：lock(100) > approval+sub(92) > approval(90) > question(85) > stalled(70) > timer-only(running:50)
    assert.deepEqual(
      report.inbox.map((i) => i.conversationId),
      ['cid-lock', 'cid-approval-sub', 'cid-approval-main', 'cid-question', 'cid-stalled', 'cid-timer-only']
    );
    assert.equal(report.inbox[1].priority, 92);
    assert.equal(report.inbox[5].category, 'running');

    // 命令密钥脱敏验证
    assert.equal(report.inbox[1].commandPreview.includes('ghp_abcdef'), false);
    assert.equal(report.inbox[2].commandPreview.includes('secret123'), false);
    assert.equal(report.inbox[4].commandPreview.includes('sk-1234567890'), false);
    assert.match(redactCommandText('https://alice:hunter2@github.com/repo --api-key=MYSECRET123'), /\[REDACTED\]/);

    // 确认单库检查模式标签
    assert.equal(inspectConversationSteps(path.join(convDir, 'cid-lock.db')).openMode, 'immutable');
    assert.equal(inspectConversationSteps(walHandle.dbPath).openMode, 'wal-readonly');
  } finally {
    walHandle.close();
  }
});

test('sqlite-observer: 连续 2 次合约漂移触发 safeMode 且恢复后自动清零', (t) => {
  resetObserverState();
  const root = makeTempDir(t, 'agy-sentinel-drift-');
  const agyRoot = path.join(root, 'antigravity');
  fs.mkdirSync(agyRoot, { recursive: true });
  const badDb = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  badDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
  badDb.close();

  const r1 = scanSentinelInbox({ agyRoot });
  assert.equal(r1.safeMode.active, false);
  assert.equal(r1.safeMode.consecutiveErrors, 1);

  const r2 = scanSentinelInbox({ agyRoot });
  assert.equal(r2.safeMode.active, true);
  assert.equal(r2.safeMode.consecutiveErrors, 2);

  // 恢复合法库后清零
  fs.rmSync(path.join(agyRoot, 'conversation_summaries.db'));
  createSummariesDb(agyRoot, []);
  const r3 = scanSentinelInbox({ agyRoot });
  assert.equal(r3.safeMode.active, false);
  assert.equal(r3.safeMode.consecutiveErrors, 0);
});

test('receipt: 掩码拦截、零 CoT 泄露、测后编辑及磁盘 mtime 核验、Git 只读扫描', (t) => {
  const root = makeTempDir(t, 'agy-sentinel-receipt-');

  // 1. analyzeShellCommand 掩码矩阵
  assert.equal(analyzeShellCommand('npm test || true').maskedExitCode, true);
  assert.equal(analyzeShellCommand('npm test | grep pass').maskedExitCode, true);
  assert.equal(analyzeShellCommand('npm test; echo done').maskedExitCode, true);
  assert.equal(analyzeShellCommand('npm test &').maskedExitCode, true);
  assert.equal(analyzeShellCommand('node --test && echo ok').maskedExitCode, false);
  assert.equal(analyzeShellCommand('set -o pipefail && npm test | tee out.log').maskedExitCode, false);
  assert.equal(analyzeShellCommand('node --test 2>&1').maskedExitCode, false);
  assert.equal(analyzeShellCommand('node --test "a|b"').maskedExitCode, false);

  // 2. 零 CoT 泄露 + 掩码判 unverified
  const maskedLog = path.join(root, 'masked.jsonl');
  fs.writeFileSync(
    maskedLog,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T01:00:00Z',
        thinking: 'SECRET_COT_DO_NOT_LEAK_1',
        rawThinking: 'SECRET_COT_DO_NOT_LEAK_2',
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'npm test || true' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-03T01:00:05Z',
        content: 'Completed At: 2026-12-03T01:00:05Z\nCommand exited with code 0.',
      }),
    ].join('\n') + '\n'
  );
  const maskedReceipt = generateReceiptV1({ conversationId: 'c1', transcriptPath: maskedLog });
  assert.equal(maskedReceipt.verdict, 'unverified');
  assert.equal(maskedReceipt.lastVerification.maskedExitCode, true);
  assert.equal(JSON.stringify(maskedReceipt).includes('SECRET_COT_DO_NOT_LEAK'), false);

  // 3. 测后 edit_file 判 unverified_after_edit
  const editedFile = path.join(root, 'src.js');
  fs.writeFileSync(editedFile, 'console.log(1);\n');
  const afterEditLog = path.join(root, 'after-edit.jsonl');
  fs.writeFileSync(
    afterEditLog,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T01:00:00Z',
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'node --test' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-03T01:00:02Z',
        content: 'Completed At: 2026-12-03T01:00:02Z\nCommand exited with code 0.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T01:00:10Z',
        tool_calls: [{ name: 'edit_file', arguments: { Path: editedFile } }],
      }),
    ].join('\n') + '\n'
  );
  const afterEditReceipt = generateReceiptV1({ conversationId: 'c2', transcriptPath: afterEditLog });
  assert.equal(afterEditReceipt.verdict, 'unverified_after_edit');
  assert.deepEqual(afterEditReceipt.editedAfterTest, [editedFile]);

  // 4. 即使测试在 edit 之后，但磁盘文件 mtime 被外部修改更晚 -> 仍判 unverified_after_edit
  const diskModFile = path.join(root, 'disk-mod.js');
  fs.writeFileSync(diskModFile, 'export const x = 1;\n');
  const futureTime = new Date(Date.parse('2026-12-03T02:00:00Z'));
  fs.utimesSync(diskModFile, futureTime, futureTime);
  const diskModLog = path.join(root, 'disk-mod.jsonl');
  fs.writeFileSync(
    diskModLog,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T01:00:00Z',
        tool_calls: [{ name: 'edit_file', arguments: { Path: diskModFile } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T01:00:05Z',
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'node --test' } }],
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-03T01:00:06Z',
        content: 'Completed At: 2026-12-03T01:00:06Z\nCommand exited with code 0.',
      }),
    ].join('\n') + '\n'
  );
  const diskModReceipt = generateReceiptV1({ conversationId: 'c3', transcriptPath: diskModLog });
  assert.equal(diskModReceipt.verdict, 'unverified_after_edit');
  assert.deepEqual(diskModReceipt.diskModifiedAfterTest, [diskModFile]);

  // 5. 临时 Git 仓库只读快照 (--no-optional-locks)
  const gitRepo = path.join(root, 'git-repo');
  fs.mkdirSync(gitRepo, { recursive: true });
  const initRun = spawnSync('git', ['init'], { cwd: gitRepo, encoding: 'utf8', windowsHide: true });
  if (initRun.status === 0) {
    fs.writeFileSync(path.join(gitRepo, 'hello.txt'), 'hi\n');
    const snap = collectGitSnapshot(gitRepo);
    assert.equal(snap.available, true);
    assert.equal(snap.untracked, 1);
    assert.equal(fs.existsSync(path.join(gitRepo, '.git', 'index.lock')), false);
  }
});

test('config: saveConfig 原子保存、阈值校验保护原文件与 readLatestStatus 容错', (t) => {
  const dataDir = makeTempDir(t, 'agy-sentinel-cfg-');
  const saved = saveConfig(dataDir, {
    comfortCap: 320000,
    deliveryMode: 'hybrid',
    stalledMinutes: 8,
    thresholds: { yellow: 0.55, orange: 0.72, red: 0.88 },
  });
  assert.equal(saved.comfortCap, 320000);
  assert.equal(saved.deliveryMode, 'hybrid');
  assert.equal(saved.stalledMinutes, 8);
  assert.equal(readConfig(dataDir).comfortCap, 320000);

  // 非法阈值排序不覆盖原配置
  assert.throws(() => saveConfig(dataDir, { thresholds: { yellow: 0.8, orange: 0.7, red: 0.9 } }), /0 < yellow/);
  assert.equal(readConfig(dataDir).comfortCap, 320000);

  assert.equal(readLatestStatus(dataDir), null);
  writeLatestStatus(dataDir, { conversationId: 'c-latest', currentTokens: 1234, level: 'green' });
  assert.equal(readLatestStatus(dataDir).conversationId, 'c-latest');
});

test('mcp-server: JSON-RPC 端到端验证 2 Eager + 3 App-Only、UI 资源与巡检工具', async (t) => {
  const root = makeTempDir(t, 'agy-sentinel-mcp-');
  const dataDir = path.join(root, 'data');
  const agyRoot = path.join(root, 'antigravity');
  const pluginsDir = path.join(root, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  createSummariesDb(agyRoot, [
    {
      conversation_id: 'cid-e2e',
      title: '端到端验证会话',
      last_modified_time: new Date().toISOString(),
      workspace_uris: [],
      not_fully_idle: 0,
    },
  ]);

  const serverScript = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGY_CTX_GUARD_HOME: dataDir,
      AGY_CTX_GUARD_AGY_ROOT: agyRoot,
      AGY_CTX_GUARD_PLUGINS_DIR: pluginsDir,
    },
  });
  t.after(() => child.kill());

  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  function rpc(method, params) {
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC 超时: ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  const initRes = await rpc('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initRes.result.serverInfo.name, 'agy-ctx-guard');
  assert.ok(initRes.result.capabilities.resources);

  const toolsRes = await rpc('tools/list', {});
  const tools = toolsRes.result.tools;
  assert.equal(tools.length, 5);
  const openTool = tools.find((x) => x.name === 'sentinel_open');
  assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints[1].title, '哈基哨兵');
  const appOnly = tools.filter((x) => x._meta?.ui?.visibility?.includes('app'));
  assert.equal(appOnly.length, 3);

  const resRead = await rpc('resources/read', { uri: 'ui://agy-ctx-guard/sentinel.html' });
  assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resRead.result.contents[0].text, /哈基哨兵 · AGY Sentinel/);

  const openCall = await rpc('tools/call', { name: 'sentinel_open', arguments: {} });
  assert.equal(openCall.result.structuredContent.inbox.stats.totalSummaries, 1);

  for (const action of ['status', 'inbox', 'receipt', 'audit']) {
    const res = await rpc('tools/call', { name: 'sentinel_inspect', arguments: { action } });
    assert.equal(res.result.isError, undefined, action);
    assert.equal(res.result.structuredContent.action, action);
  }

  const cfgRes = await rpc('tools/call', {
    name: 'sentinel_ui_config_save',
    arguments: { patch: { comfortCap: 360000 } },
  });
  assert.equal(cfgRes.result.structuredContent.config.comfortCap, 360000);
});

test('install: 合并 mcp_config.json 保留第三方服务并遵循默认目录零硬编码', (t) => {
  const root = makeTempDir(t, 'agy-sentinel-install-');
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({ name: 'agy-ctx-guard' }));
  fs.writeFileSync(
    path.join(targetDir, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { external: { command: 'node', args: ['other.mjs'] } } })
  );

  installPlugin({ targetDir, dataDir });
  assert.equal(fs.existsSync(path.join(targetDir, 'ui', 'sentinel.html')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'scripts', 'mcp-server.mjs')), true);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcpCfg.mcpServers.external, { command: 'node', args: ['other.mjs'] });
  assert.equal(mcpCfg.mcpServers['agy-ctx-guard'].tools.sentinel_open.eager, false);
  assert.equal(mcpCfg.mcpServers['agy-ctx-guard'].tools.sentinel_inspect.eager, false);
  assert.equal(mcpCfg.mcpServers['agy-ctx-guard'].env.AGY_CTX_GUARD_HOME, dataDir);

  // 默认数据目录安装绝不注入 AGY_CTX_GUARD_HOME
  const defaultTarget = path.join(root, 'plugin-default');
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  t.after(() => {
    process.env.HOME = prevHome;
    process.env.USERPROFILE = prevProfile;
  });
  installPlugin({ targetDir: defaultTarget });
  const defMcpCfg = JSON.parse(fs.readFileSync(path.join(defaultTarget, 'mcp_config.json'), 'utf8'));
  assert.equal(defMcpCfg.mcpServers['agy-ctx-guard'].env, undefined);

  assert.deepEqual(resolveMcpRuntime({ ELECTRON_RUN_AS_NODE: '1' }, 'C:\\App\\Antigravity.exe'), {
    mcpCommand: 'C:\\App\\Antigravity.exe',
    mcpEnvExtra: { ELECTRON_RUN_AS_NODE: '1' },
  });
});

test('saveConfig 在 config.json 损坏时先备份原文件再覆写', (t) => {
  const dataDir = makeTempDir(t, 'agy-sentinel-corrupt-cfg-');
  const configPath = path.join(dataDir, 'config.json');
  const corruptRaw = '{ "comfortCap": 300000, brokenJson: ';
  fs.writeFileSync(configPath, corruptRaw, 'utf8');

  const saved = saveConfig(dataDir, { comfortCap: 350000 });
  assert.equal(saved.comfortCap, 350000);
  const backups = fs.readdirSync(dataDir).filter((f) => /^config\.corrupt-.*\.json$/.test(f));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dataDir, backups[0]), 'utf8'), corruptRaw);
});

test('receipt: PowerShell 只读管道不误报 pipefail、探索命令隔离与多仓父目录 1 层扫描', (t) => {
  const root = makeTempDir(t, 'agy-sentinel-ps-multi-');

  // 1. PowerShell 只读查询管道不应报 pipefail 掩码
  const psExplore = analyzeShellCommand(
    'Get-ChildItem -Path "C:\\repo" -Recurse | Where-Object { $_.Name -like "*.mjs" } | Select-Object FullName'
  );
  assert.equal(psExplore.shellKind, 'powershell');
  assert.equal(psExplore.isReadOnlyExplore, true);
  assert.equal(psExplore.maskedExitCode, false);

  const psGrep = analyzeShellCommand('Select-String -Path "ui/src/*.js" -Pattern "watermark" | Select-Object -First 5');
  assert.equal(psGrep.shellKind, 'powershell');
  assert.equal(psGrep.isReadOnlyExplore, true);
  assert.equal(psGrep.maskedExitCode, false);

  // 2. PowerShell 下测试命令被管道消费，提示 PowerShell 专属原因而不提 set -o pipefail
  const psTestPipe = analyzeShellCommand('node --test | Select-String "fail"');
  assert.equal(psTestPipe.shellKind, 'powershell');
  assert.equal(psTestPipe.isVerification, true);
  assert.equal(psTestPipe.maskedExitCode, true);
  assert.equal(psTestPipe.maskReasons.some((r) => r.includes('set -o pipefail')), false);

  // 3. 先跑 node --test exit 0，再跑只读探索命令 -> 仍判 verified 且 plainSummary 通俗可读
  const psLog = path.join(root, 'ps-verified.jsonl');
  fs.writeFileSync(
    psLog,
    [
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:00Z',
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'node --test' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-03T10:00:02Z',
        content: 'Completed At: 2026-12-03T10:00:02Z\nCommand exited with code 0.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-03T10:00:05Z',
        tool_calls: [
          {
            name: 'run_command',
            arguments: { CommandLine: 'Get-ChildItem . | Where-Object { $_.Extension -eq ".mjs" }' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-03T10:00:06Z',
        content: 'Completed At: 2026-12-03T10:00:06Z\nCommand exited with code 0.',
      }),
    ].join('\n') + '\n'
  );
  const psReceipt = generateReceiptV1({ conversationId: 'c-ps', transcriptPath: psLog });
  assert.equal(psReceipt.verdict, 'verified');
  assert.equal(psReceipt.commandStats.verification, 1);
  assert.equal(psReceipt.commandStats.explore, 1);
  assert.match(psReceipt.plainSummary, /退出码 0/);

  // 4. 多仓父目录只读扫描 1 层子仓（1 干净 + 1 脏仓）
  const multiParent = path.join(root, 'workspace-parent');
  const repoA = path.join(multiParent, 'repo-clean');
  const repoB = path.join(multiParent, 'repo-dirty');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  const initA = spawnSync('git', ['init'], { cwd: repoA, encoding: 'utf8', windowsHide: true });
  const initB = spawnSync('git', ['init'], { cwd: repoB, encoding: 'utf8', windowsHide: true });
  if (initA.status === 0 && initB.status === 0) {
    fs.writeFileSync(path.join(repoB, 'dirty.txt'), 'changed\n');
    const multiSnap = collectGitSnapshot(multiParent);
    assert.equal(multiSnap.available, true);
    assert.equal(multiSnap.isMultiRepo, true);
    assert.equal(multiSnap.repoCount, 2);
    assert.equal(multiSnap.clean, false);
    assert.equal(multiSnap.dirtyCount, 1);
    assert.equal(multiSnap.repos.find((r) => r.name === 'repo-clean').clean, true);
    assert.equal(multiSnap.repos.find((r) => r.name === 'repo-dirty').clean, false);
  }
});
