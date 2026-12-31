import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readLatestStatus, writeLatestStatus } from '../lib/config.mjs';
import { evaluateContextGuard } from '../lib/guard.mjs';
import { generateReceiptV1 } from '../lib/receipt.mjs';
import { redactCommandText, redactSensitiveText } from '../lib/sqlite-observer.mjs';
import { installPlugin } from '../scripts/install.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-phase2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runScript(root, name, args, input = '') {
  const script = path.isAbsolute(name) ? name : fileURLToPath(new URL('../scripts/' + name, import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, input, encoding: 'utf8', timeout: 8000, windowsHide: true,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, TMPDIR: root,
      AGY_CTX_GUARD_AGY_ROOT: path.join(root, 'host'), AGY_CTX_GUARD_PLUGINS_DIR: path.join(root, 'plugins'),
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('G-01 裁剪只淘汰超额的自有快照，保留改名副本、坏件及同名外来文件', t => {
  const root = fixture(t);
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions);
  const updatedAt = '2026-01-01T00:00:00Z';
  const legacy = { schemaVersion: 1, conversationId: 'old', updatedAt };
  const marked = { ...legacy, managedBy: 'agy-ctx-guard', conversationId: 'model' };
  const keep = {
    'notes.json': '{"note":"keep"}',
    'broken.json': '{',
    'copy.json': JSON.stringify(legacy),
    'backup.json': JSON.stringify(marked),
    'foreign.json': JSON.stringify({ ...legacy, conversationId: 'foreign', managedBy: 'another' }),
    'partial.json': JSON.stringify({ schemaVersion: 1, conversationId: 'partial' }),
  };
  function seed(name, bytes, seconds) {
    const file = path.join(sessions, name);
    fs.writeFileSync(file, bytes);
    fs.utimesSync(file, seconds, seconds);
  }
  for (const [name, bytes] of Object.entries(keep)) seed(name, bytes, 1000);
  seed('old.json', JSON.stringify(legacy), 2000);
  seed('model.json', JSON.stringify(marked), 3000);
  assert.equal(readLatestStatus(root, { conversationId: 'old' }).updatedAt, updatedAt);
  const ids = Array.from({ length: 24 }, (_, i) => 's-' + i);
  for (const conversationId of ids) writeLatestStatus(root, { conversationId, updatedAt });
  assert.deepEqual(fs.readdirSync(sessions).sort(), [...Object.keys(keep), ...ids.map(id => id + '.json')].sort());
  assert.equal(readLatestStatus(root, { conversationId: ids[0] }).managedBy, 'agy-ctx-guard');
  writeLatestStatus(root, { conversationId: 'notes', updatedAt });
  assert.equal(readLatestStatus(root).conversationId, 'notes');
  for (const [name, bytes] of Object.entries(keep)) assert.equal(fs.readFileSync(path.join(sessions, name), 'utf8'), bytes);
});

const action = (name, args) => ({ type: 'PLANNER_RESPONSE', tool_calls: [{ name, arguments: args }] });
const command = CommandLine => action('run_command', { CommandLine });
const edit = action('edit_file', { TargetFile: 'demo.js' });
const done = code => ({ type: 'GENERIC', content: 'Command exited with code ' + code + '.' });
function log(root, rows) {
  const dir = path.join(root, 'host', 'brain', 'demo', '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, rows.map((row, i) => JSON.stringify({ source: 'MODEL', step_index: i, ...row })).join('\n'));
  return { transcriptPath, conversationId: 'demo' };
}

test('G-02 普通动作和截窗孤码仅供排查，纯编辑及编辑后查看都需补测', t => {
  const root = fixture(t);
  for (const rows of [[edit], [edit, command('node --version'), done(0)], [edit, command('Get-Content demo.js'), done(0)]]) {
    const r = generateReceiptV1(log(root, rows));
    assert.equal(r.verdict, 'unverified_after_edit');
    assert.equal(r.commandStats.verification, 0);
    assert.equal(r.lastVerification, null);
    assert.deepEqual(r.editedAfterTest, ['demo.js']);
    assert.match(r.markdown, /demo\.js/);
    assert.doesNotMatch(r.markdown, /验证通过|上轮校验|测后修改|测试后又改/);
  }
  const excerpt = log(root, [command('node --test'), { content: 'x'.repeat(1024) }, done(0)]);
  const tail = generateReceiptV1({ ...excerpt, maxBytes: 256 });
  assert.equal(tail.truncated, true);
  const ordinary = generateReceiptV1(log(root, [command('node --version'), done(0)]));
  for (const r of [tail, ordinary]) {
    assert.equal(r.verdict, 'unverified');
    assert.equal(r.lastVerification, null);
    assert.equal(r.commands.at(-1).exitCode, 0);
    assert.doesNotMatch(r.markdown, /验证通过|最近校验命令|掩码/);
  }
});

test('G-02 明确校验的成功、失败、缺结果、掩码、测后编辑与重测仍可区分', t => {
  const root = fixture(t);
  const check = command('node --test');
  for (const [rows, verdict] of [
    [[], 'no_commands'], [[command('git status'), done(0)], 'no_commands'],
    [[edit, check, done(0)], 'verified'], [[check, done(1)], 'failed'], [[check], 'unverified'],
    [[command('node --test || true'), done(0)], 'unverified'],
    [[check, done(0), edit], 'unverified_after_edit'], [[check, done(1), edit, check, done(0)], 'verified'],
  ]) {
    const r = generateReceiptV1(log(root, rows));
    assert.equal(r.verdict, verdict);
    assert.equal(r.markdown.includes('客观验证通过'), verdict === 'verified');
  }
});

test('G-02 两个 MCP 入口对编辑后仅查询版本均不给通过回执', t => {
  const root = fixture(t);
  log(root, [edit, command('node --version'), done(0)]);
  const input = ['sentinel_inspect', 'sentinel_ui_receipt'].map((name, id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call', params: {
      name, arguments: { conversationId: 'demo', ...(id ? {} : { action: 'receipt' }) },
    },
  })).join('\n') + '\n';
  const frames = runScript(root, 'mcp-server.mjs', [], input).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(f => f.id).sort(), [0, 1]);
  for (const { result } of frames) {
    assert.equal(result.structuredContent.verdict, 'unverified_after_edit');
    assert.equal(result.structuredContent.commandStats.verification, 0);
    assert.doesNotMatch(result.content[0].text, /验证通过|上轮校验/);
  }
});

test('G-04 Cookie 多值和带空格赋值在预览与回执中局部脱敏，普通诊断可读', t => {
  const root = fixture(t);
  const text = [
    'Cookie: sid=sampleOne; pref=sampleTwo',
    'Set-Cookie: lang=sampleThree; Path=/; HttpOnly',
    '$env:API_KEY = "sampleFour more"',
    "$env:MY_AUTH  =  'sampleFive'",
    'Accept: application/json',
  ].join('\n');
  const cmd = 'npm test\n' + text;
  const r = generateReceiptV1(log(root, [command(cmd), done(0)]));
  for (const output of [redactSensitiveText(text), redactCommandText(cmd), r.markdown, JSON.stringify(r)]) {
    assert.doesNotMatch(output, /sample|more/);
    assert.match(output, /Cookie: \[REDACTED\]/);
    assert.match(output, /MY_AUTH=\[REDACTED\]/);
  }
  assert.match(redactSensitiveText(text), /Accept: application\/json/);
  assert.equal(redactCommandText('curl -H "Cookie: sid=example" https://example.test/ok'), 'curl -H "Cookie: [REDACTED]" https://example.test/ok');
  assert.match(r.lastVerification.commandRedacted, /^npm test /);
});

test('X-01 CLI 未传数据目录时沿用旧绑定，显式迁移后两个 Hook 与 MCP 一致', t => {
  const root = fixture(t);
  const targetDir = path.join(root, '安装包 (测试) ! & %demo%');
  const dataDir = path.join(root, '旧目录 (甲)');
  const next = path.join(root, '新目录 (乙) ! & %demo%');
  installPlugin({ targetDir, dataDir });
  const configPath = path.join(targetDir, 'mcp_config.json');
  const transcriptPath = path.join(root, 'metrics.jsonl');
  fs.writeFileSync(transcriptPath, '{"input_tokens":1234}');
  let seq = 0;
  for (const [args, expected] of [[[], dataDir], [['--data-dir', next + path.sep], next], [[], next]]) {
    runScript(root, 'install.mjs', ['--target', targetDir + path.sep, ...args]);
    const own = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers['agy-ctx-guard'];
    assert.equal(own.env?.AGY_CTX_GUARD_HOME, expected);
    for (const name of ['hook-stop.mjs', 'hook-pre-invocation.mjs']) {
      const conversationId = 'check-' + ++seq;
      runScript(root, path.join(targetDir, 'scripts', name), [], JSON.stringify({ conversationId, transcriptPath }));
      assert.equal(readLatestStatus(expected)?.conversationId, conversationId);
    }
    assert.equal(fs.existsSync(path.join(root, '.agy-ctx-guard')), false);
  }
});

test('X-01 旧绑定无效或重叠时不丢失原件，显式目录可纠正', t => {
  const root = fixture(t);
  t.mock.method(os, 'homedir', () => root);
  const targetDir = path.join(root, 'plugin');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-ctx-guard"}');
  const configPath = path.join(targetDir, 'mcp_config.json');
  for (const value of [null, 1, '', 'relative', '\\root-relative', path.join(targetDir, 'data')]) {
    const raw = JSON.stringify({ mcpServers: { 'agy-ctx-guard': { env: { AGY_CTX_GUARD_HOME: value } } } });
    fs.writeFileSync(configPath, raw);
    assert.throws(() => installPlugin({ targetDir }), /AGY_CTX_GUARD_HOME|相互独立/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), raw);
    assert.deepEqual(fs.readdirSync(targetDir).sort(), ['mcp_config.json', 'plugin.json']);
    assert.equal(fs.existsSync(path.join(root, '.agy-ctx-guard')), false);
  }
  const dataDir = path.join(root, 'new');
  assert.equal(installPlugin({ targetDir, dataDir }).dataDir, dataDir);
});

test('三档 AI 提醒各保留一组指标、未知模型标识和分级建议', t => {
  const root = fixture(t);
  const transcriptPath = path.join(root, 'metrics.jsonl');
  for (const [level, tokens, badge] of [['yellow', 130000, '水位过半'], ['orange', 160000, '建议收口'], ['red', 190000, '严重告警']]) {
    fs.writeFileSync(transcriptPath, JSON.stringify({ input_tokens: tokens, model: 'sample-model' }));
    const result = evaluateContextGuard(root, { conversationId: level, transcriptPath },
      { agyMemoryInstalled: false, billionContextActive: false });
    assert.equal(result.level, level);
    const notice = result.aiNotice;
    for (const label of ['舒适上限', '物理窗', '缓存命中', '未识别模型 sample-model 暂按默认窗']) {
      assert.equal(notice.split(label).length - 1, 1);
    }
    assert.ok(notice.split('\n\n> ')[1].includes(badge));
    assert.equal(notice.includes('紧急提醒'), level === 'red');
    assert.equal(notice.includes('简明现状交接'), level === 'red');
  }
});

test('G-03 随仓面板换会话清除旧路径、回执与复制框，迟到响应不得覆盖新目标', async t => {
  const root = fixture(t);
  const page = fs.readFileSync(new URL('../ui/sentinel.html', import.meta.url), 'utf8');
  const app = {};
  const events = {};
  const requests = [];
  const parent = { postMessage(msg) { if (msg.id !== undefined) requests.push(msg); } };
  const addEventListener = (type, cb) => { events[type] = cb; };
  const send = data => events.message({ source: parent, data: { jsonrpc: '2.0', ...data } });
  const navigator = {};
  vm.runInNewContext(page.match(/<script>([\s\S]+?)<\/script>/)[1], {
    window: { parent, addEventListener }, navigator,
    document: { getElementById: id => id === 'app' ? app : null, addEventListener },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
  });
  const sessions = [{ conversationId: 'A', workspacePath: 'alpha' }, { conversationId: 'B' },
    { conversationId: 'C', workspacePath: 'gamma' }];
  const open = initialConversationId => send({
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { initialTab: 'receipt', initialConversationId, inbox: { activeSessions: sessions } } },
  });
  const click = (action, attrs = {}) => {
    const target = {
      closest: selector => selector === '[data-action]' ? target : null,
      getAttribute: key => key === 'data-action' ? action : attrs[key],
    };
    events.click({ target });
  };
  const select = index => events.change({ target: {
    hasAttribute: key => key === 'data-receipt-select', value: sessions[index].conversationId,
    selectedOptions: [{ getAttribute: () => sessions[index].workspacePath }],
  } });
  const request = (conversationId, workspacePath) => {
    const msg = requests.shift();
    assert.equal(msg.params.name, 'sentinel_ui_receipt');
    assert.equal(msg.params.arguments.conversationId, conversationId);
    assert.equal(msg.params.arguments.workspacePath, workspacePath);
    return msg.id;
  };
  const receipt = (conversationId, code) =>
    generateReceiptV1({ ...log(root, [command('node --test'), done(code)]), conversationId });
  const success = receipt('A', 0);
  const failure = receipt('B', 1);
  const reply = async (id, structuredContent) => {
    send({ id, result: { structuredContent } });
    await setImmediate();
  };

  send({ id: requests.shift().id, result: {} });
  open('A');
  await setImmediate();
  click('gen-receipt');
  await reply(request('A', 'alpha'), success);
  click('copy-receipt');
  assert.match(app.innerHTML, /sentinel-manual-copy/);
  assert.ok(app.innerHTML.includes(success.verdictLabel));
  select(1);
  assert.doesNotMatch(app.innerHTML, /sentinel-manual-copy|data-action="copy-receipt"|客观验证通过/);
  click('gen-receipt');
  await reply(request('B', undefined), failure);
  assert.ok(app.innerHTML.includes(failure.verdictLabel));

  open('C');
  assert.ok(!app.innerHTML.includes(failure.verdictLabel));
  click('gen-receipt');
  const pending = request('C', 'gamma');
  click('open-receipt', { 'data-cid': 'B' });
  await reply(request('B', undefined), failure);
  await reply(pending, success);
  assert.ok(app.innerHTML.includes(failure.verdictLabel));
  assert.ok(!app.innerHTML.includes(success.verdictLabel));

  let rejectCopy;
  navigator.clipboard = { writeText: () => new Promise((_, reject) => { rejectCopy = reject; }) };
  click('copy-receipt');
  select(0);
  rejectCopy(new Error('剪贴板不可用'));
  await setImmediate();
  assert.doesNotMatch(app.innerHTML, /sentinel-manual-copy/);
  events.input({ target: { hasAttribute: key => key === 'data-receipt-ws', value: '' } });
  open('A');
  click('gen-receipt');
  await reply(request('A', undefined), success);
  events.input({ target: { hasAttribute: key => key === 'data-receipt-ws', value: 'custom' } });
  assert.doesNotMatch(app.innerHTML, /data-action="copy-receipt"/);
  select(1);
  click('gen-receipt');
  await reply(request('B', undefined), failure);
  assert.equal(requests.length, 0);
});
