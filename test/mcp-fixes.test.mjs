import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-public-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  function request(frames, preload) {
    const args = preload ? ['--import', pathToFileURL(preload).href, server] : [server];
    const child = spawnSync(process.execPath, args, {
      cwd: dir, timeout: 8000, windowsHide: true, encoding: 'utf8',
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
        AGY_CTX_GUARD_HOME: dataDir, AGY_CTX_GUARD_AGY_ROOT: path.join(dir, 'antigravity'),
        AGY_CTX_GUARD_PLUGINS_DIR: path.join(dir, 'plugins'),
      },
      input: frames.map((frame, id) => JSON.stringify({ jsonrpc: '2.0', id, ...frame })).join('\n') + '\n',
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim().split('\n').map(line => JSON.parse(line));
  }
  return { dir, dataDir, request };
}

test('MCP 状态、打开、刷新和保存只返回业务数据，磁盘扩展字段原样保留', t => {
  const { dataDir, request } = fixture(t);
  const marker = 'private-fixture-marker';
  const configPath = path.join(dataDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    comfortCap: 260000, stalledMinutes: marker, personalExtension: { credential: marker },
    integrations: { privateSetting: marker }, thresholds: { privateNote: marker },
    modelWindows: { localModel: '320000', settings: { key: marker } },
  }));
  fs.writeFileSync(path.join(dataDir, 'latest-status.json'), JSON.stringify({
    conversationId: 'normal-id', currentTokens: 1100, level: 'green', model: 'localModel',
    extension: { authorization: marker }, integrations: { hasAgyMemory: true, privateSetting: marker },
  }));
  const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } });
  const messages = request([
    call('sentinel_inspect', { action: 'status' }), call('sentinel_open', {}),
    call('sentinel_ui_snapshot', {}), call('sentinel_ui_config_save', { patch: { comfortCap: 280000 } }),
  ]);
  assert.equal(messages.length, 4);
  for (const msg of messages) {
    assert.equal(msg.result.isError, undefined);
    assert.equal(JSON.stringify(msg).includes(marker), false);
    const snap = msg.result.structuredContent;
    assert.equal(snap.config.modelWindows.localModel, 320000);
    assert.equal(snap.config.stalledMinutes, 5);
    assert.equal(snap.latestStatus.currentTokens, 1100);
    assert.equal(snap.latestStatus.integrations.hasAgyMemory, true);
  }
  const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(saved.personalExtension.credential, marker);
  assert.equal(saved.thresholds.privateNote, marker);
  assert.equal(saved.comfortCap, 280000);
});

test('缺少必填补丁时返回工具错误且不初始化配置', t => {
  const { request, dataDir } = fixture(t);
  const [msg] = request([{ method: 'tools/call', params: { name: 'sentinel_ui_config_save', arguments: {} } }]);
  assert.equal(msg.result.isError, true);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('默认资源目录类型异常时在查询子项前返回资源错误，MCP 继续处理 ping', t => {
  const { dir, request } = fixture(t);
  const ui = path.resolve(path.dirname(server), '../ui');
  const preload = path.join(dir, 'observe-directory.mjs');
  const script = [
    "import fs from 'node:fs';",
    'const parent = ' + JSON.stringify(ui) + ';',
    'const leaf = ' + JSON.stringify(path.join(ui, 'sentinel.html')) + ';',
    'const lstat = fs.lstatSync;',
    'const read = fs.readFileSync;',
    'fs.lstatSync = function (p, ...args) {',
    '  if (p === parent) return { isDirectory: () => false, isSymbolicLink: () => true };',
    '  if (p === leaf) process.exitCode = 42;',
    '  return lstat.call(this, p, ...args);',
    '};',
    'fs.readFileSync = function (p, ...args) {',
    '  if (p === leaf) process.exitCode = 43;',
    '  return read.call(this, p, ...args);',
    '};',
  ];
  fs.writeFileSync(preload, script.join('\n'));
  const [resource, ping] = request([
    { method: 'resources/read', params: { uri: 'ui://agy-ctx-guard/sentinel.html' } }, { method: 'ping' },
  ], preload);
  assert.equal(resource.error.code, -32603);
  assert.deepEqual(ping.result, {});
});
