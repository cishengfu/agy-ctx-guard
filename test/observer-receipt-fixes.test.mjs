import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { collectGitSnapshot, evaluateVerificationState, generateReceiptV1 } from '../lib/receipt.mjs';
import { existingChild, isConversationId } from '../lib/observer-paths.mjs';
import {
  openReadOnlyDb,
  redactCommandText,
  redactSensitiveText,
  resetObserverState,
  scanSentinelInbox,
} from '../lib/sqlite-observer.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function transcript(root, id, command) {
  const dir = path.join(root, 'brain', id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const entries = [
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL',
      tool_calls: [{ name: 'run_command', arguments: { CommandLine: command } }] },
    { step_index: 2, type: 'GENERIC', source: 'MODEL', content: 'Command exited with code 0.' },
  ];
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n'));
}

test('ReceiptV1 的命令列表、末次验证和可复制 Markdown 共用原地脱敏结果', (t) => {
  const agyRoot = fixture(t);
  const secret = 'fixture credential 5803';
  transcript(agyRoot, 'case-1', 'npm test -- --headers \'{"X-Api-Key":"' + secret + '"}\'');
  const receipt = generateReceiptV1({ agyRoot, conversationId: 'case-1' });
  assert.equal(receipt.verdict, 'verified');
  assert.ok(receipt.lastVerification.commandRedacted.startsWith('npm test'));
  assert.match(receipt.lastVerification.commandRedacted, /\[REDACTED\]/);
  assert.match(receipt.commands[0].commandRedacted, /\[REDACTED\]/);
  assert.ok(receipt.markdown.includes('[REDACTED]'));
  assert.ok(!JSON.stringify(receipt).includes(secret));

  transcript(agyRoot, 'case-2', 'node --test test/example.mjs');
  const plain = generateReceiptV1({ agyRoot, conversationId: 'case-2' });
  assert.equal(plain.lastVerification.commandRedacted, 'node --test test/example.mjs');
});

test('合成 SQLite 收件箱和会话摘要均隐藏带凭据标题、URI 以及命令且保留前缀可读性', (t) => {
  resetObserverState();
  t.after(resetObserverState);
  const agyRoot = fixture(t);
  const cid = '会话-01';
  const secret = 'synthetic-token-5803';
  const db = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, status, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
      cid, 'access_token=' + secret, 1, new Date().toISOString(),
      JSON.stringify(['file:///workspace/test?access_token=' + secret]), 'RUNNING', '助手', '', 0, 1, 0,
    );
  } finally { db.close(); }
  fs.mkdirSync(path.join(agyRoot, 'conversations'));
  const steps = new DatabaseSync(path.join(agyRoot, 'conversations', cid + '.db'));
  try {
    steps.exec('CREATE TABLE steps (idx, step_type, status, has_subtrajectory, permissions, task_details, step_payload)');
    steps.prepare('INSERT INTO steps VALUES (1,1,8,0,?,?,?)').run(
      '', '', 'run_command ' + JSON.stringify({ CommandLine: 'curl -H "X-Api-Key: ' + secret + '"' }),
    );
  } finally { steps.close(); }
  const report = scanSentinelInbox({ agyRoot });
  assert.equal(report.inbox[0].category, 'approval');
  assert.ok(report.inbox[0].commandPreview.startsWith('curl -H'));
  assert.match(report.inbox[0].commandPreview, /\[REDACTED\]/);
  assert.equal(report.activeSessions[0].conversationId, cid);
  assert.equal(report.activeSessions[0].title, 'access_token=[REDACTED]');
  assert.equal(report.activeSessions[0].workspacePath, '');
  assert.ok(!JSON.stringify(report).includes(secret));
});

test('原地脱敏精准覆盖各类凭据且不误伤常规命令与中文标题', () => {
  // 正常文本与非凭据命令保持原样可读
  assert.equal(redactSensitiveText('Basic auth 排查'), 'Basic auth 排查');
  assert.equal(redactSensitiveText('Basic Project'), 'Basic Project');
  assert.equal(redactCommandText('node -e "console.log({key:1})"'), 'node -e "console.log({key:1})"');
  assert.equal(redactCommandText('curl -H "Accept: application/json" https://api.example.com'), 'curl -H "Accept: application/json" https://api.example.com');
  assert.equal(redactCommandText('git push -u origin main'), 'git push -u origin main');
  assert.equal(redactCommandText('git checkout -b feat/auth'), 'git checkout -b feat/auth');

  // 真实凭据命中原地局部打码并保留命令名
  const curlCmd = redactCommandText('curl -s -u alice:pw123 -b "sid=xyz" -H "Authorization: Basic abc" https://api.example.com');
  assert.ok(curlCmd.startsWith('curl -s '));
  assert.ok(!curlCmd.includes('pw123') && !curlCmd.includes('sid=xyz') && !curlCmd.includes('Basic abc'));
  assert.match(curlCmd, /\[REDACTED\]/);

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  assert.equal(redactSensitiveText(`token is ${jwt}`), 'token is [REDACTED]');
  assert.equal(
    redactSensitiveText('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----'),
    '[REDACTED]'
  );
  assert.equal(redactSensitiveText('Basic dXNlcjpwYXNz'), 'Basic [REDACTED]');
});

test('会话 ID 须为单段，非法 ID 在接触转录路径前即返回未找到', (t) => {
  const agyRoot = fixture(t);
  for (const id of ['.', '..', 'group/session', 'group\\session']) {
    assert.equal(isConversationId(id), false);
  }
  const stat = t.mock.method(fs, 'lstatSync', () => { throw new Error('不应访问磁盘'); });
  assert.equal(generateReceiptV1({ agyRoot, conversationId: 'group/session' }).transcriptFound, false);
  assert.equal(stat.mock.callCount(), 0);
});

test('显式根及其内部普通文件可用，重定向到边界外的后代停在链接处', (t) => {
  const agyRoot = fixture(t);
  fs.mkdirSync(path.join(agyRoot, 'brain'));
  const candidate = path.join(agyRoot, 'brain', 'record');
  fs.writeFileSync(candidate, 'fixture');
  assert.equal(existingChild(agyRoot, 'brain', 'record'), candidate);

  // 只模拟链接元数据，不创建实际外部文件或访问链接目标。
  const realpath = fs.realpathSync.native;
  const canonical = realpath(agyRoot);
  const component = path.join(canonical, 'brain');
  const touched = [];
  t.mock.method(fs, 'lstatSync', (value) => {
    touched.push(value);
    assert.equal(value, component);
    return { isSymbolicLink: () => true };
  });
  t.mock.method(fs.realpathSync, 'native', (value) =>
    value === component ? path.join(path.dirname(canonical), 'mock-sibling') : canonical);
  assert.equal(existingChild(agyRoot, 'brain', 'record'), '');
  assert.deepEqual(touched, [component]);
});

test('Git 状态只查询所选路径，禁用会执行程序的工作区设置，保留普通 Git 状态', (t) => {
  const workspace = fixture(t);
  const calls = [];
  const coordinates = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];
  const saved = coordinates.map((key) => [key, process.env[key]]);
  t.after(() => {
    for (const [key, old] of saved) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  });
  for (const key of coordinates) process.env[key] = path.join(workspace, 'inherited-hook-coordinate');
  const spawn = t.mock.method(childProcess, 'spawnSync', (exe, args, options) => {
    calls.push({ exe, args, options });
    const config = args.includes('config');
    return { status: 0, stdout: config ? 'filter.example.clean\0filter.example.process\0' : '## main\n?? main.js\n' };
  });
  syncBuiltinESMExports();
  try {
    const status = collectGitSnapshot(workspace);
    assert.equal(status.available, true);
    assert.equal(status.untracked, 1);
    for (const { exe, args, options } of calls) {
      assert.equal(exe, 'git');
      assert.equal(options.shell, false);
      for (const key of coordinates) assert.equal(options.env[key], undefined);
      assert.equal(options.cwd, path.dirname(process.execPath));
      assert.equal(args[0], '--no-optional-locks');
      assert.equal(args[1], '-C');
      assert.equal(args[2], fs.realpathSync.native(workspace));
    }
    const statusArgs = calls.find(({ args }) => args.includes('status')).args;
    assert.ok(statusArgs.includes('core.fsmonitor=false'));
    assert.ok(statusArgs.includes('filter.example.clean='));
    assert.ok(statusArgs.includes('filter.example.process='));
    assert.ok(statusArgs.includes('filter.example.required=true'));
    assert.ok(statusArgs.includes('--ignore-submodules=dirty'));
    assert.deepEqual(statusArgs.slice(-2), ['--', '.']);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('SQLite 任一特殊 WAL/SHM sidecar 都在打开数据库前跳过', (t) => {
  const dbPath = path.join(fixture(t), 'summary.db');
  fs.writeFileSync(dbPath, 'fixture, never opened');
  const stat = fs.lstatSync;
  let specialPath;
  t.mock.method(fs, 'lstatSync', (value, options) => value === specialPath
    ? { isSymbolicLink: () => true, isFile: () => false }
    : stat(value, options));
  for (const tail of ['-wal', '-shm']) {
    specialPath = dbPath + tail;
    assert.equal(openReadOnlyDb(dbPath), null);
  }
});

test('指定工作区时仅查询其内编辑目标的 mtime，仍识别测后修改', (t) => {
  const root = fixture(t);
  const workspacePath = path.join(root, 'workspace');
  fs.mkdirSync(workspacePath);
  const inside = path.join(workspacePath, 'main.mjs');
  const sibling = path.join(root, 'outside.mjs');
  fs.writeFileSync(inside, 'fixture');
  const anchor = Date.now() - 60_000;
  const observed = [];
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (value, options) => {
    observed.push(value);
    assert.notEqual(value, sibling);
    return stat(value, options);
  });
  const state = evaluateVerificationState({
    workspacePath,
    commands: [{ isVerification: true, completedStepIndex: 3, timestampMs: anchor, exitCode: 0 }],
    edits: [inside, sibling].map((filePath) => ({ filePath, stepIndex: 1, timestampMs: anchor - 1 })),
  });
  assert.equal(state.verdict, 'unverified_after_edit');
  assert.deepEqual(state.diskModifiedAfterTest, [inside]);
  assert.ok(observed.includes(inside));
  assert.ok(!observed.includes(sibling));
});

test('索引含子模块时返回明确降级，回执不宣称工作区干净', (t) => {
  const workspace = fixture(t);
  fs.mkdirSync(path.join(workspace, '.git'));
  const spawn = t.mock.method(childProcess, 'spawnSync', (_exe, args) => {
    if (args.includes('config')) return { status: 1, stdout: '' };
    if (args.includes('ls-files')) {
      assert.ok(args.includes('-z'));
      assert.ok(args.includes('--stage'));
      return {
        status: 0,
        stdout: '100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\ta.txt\x00160000 1111111111111111111111111111111111111111 0\tsub\x00',
      };
    }
    return { status: 0, stdout: '## main\n' };
  });
  syncBuiltinESMExports();
  try {
    const receipt = generateReceiptV1({ workspacePath: workspace });
    assert.equal(receipt.git.available, false);
    assert.equal(receipt.git.clean, undefined);
    assert.match(receipt.git.reason, /子模块/);
    assert.match(receipt.markdown, /子模块/);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});
