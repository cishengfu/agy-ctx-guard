import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readState, withStateLock, writeState } from '../lib/config.mjs';
import { evaluateContextGuard } from '../lib/guard.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ model: 'claude', input_tokens: 190000 }) + '\n');
  const statePath = path.join(dir, 'state.json');
  const previous = '{"schemaVersion":1,"conversations":{"old":{"lastTokens":50}}}\n';
  fs.writeFileSync(statePath, previous);
  const evaluate = () => evaluateContextGuard(dir, { conversationId: 'new', transcriptPath }, {
    agyMemoryInstalled: false,
    billionContextActive: false,
  });
  const backups = () => fs.readdirSync(dir).filter((name) => name.startsWith('state.corrupt-'));
  return { dir, statePath, previous, evaluate, backups };
}

test('state.json 暂时读错时保留已有会话，恢复后正常追加', (t) => {
  const { dir, statePath, previous, evaluate, backups } = fixture(t);
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === statePath) throw Object.assign(new Error('模拟读取失败'), { code: 'EIO' });
    return read(file, ...args);
  });
  assert.throws(evaluate, /暂时无法读取 state\.json/);
  assert.equal(read(statePath, 'utf8'), previous);
  assert.deepEqual(backups(), []);
  mock.mock.restore();
  assert.equal(evaluate().emit, true);
  assert.deepEqual(Object.keys(readState(dir).conversations).sort(), ['new', 'old']);
});

test('坏 JSON 和无效 conversations 原样备份，单纯读取不更动磁盘', (t) => {
  for (const original of [
    Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0xff]),
    Buffer.from('{"extra":"旧字段","conversations":[1,2]}'),
  ]) {
    const { dir, statePath, evaluate, backups } = fixture(t);
    fs.writeFileSync(statePath, original);
    assert.deepEqual(readState(dir).conversations, {});
    assert.deepEqual(backups(), []);
    assert.equal(evaluate().emit, true);
    const names = backups();
    assert.equal(names.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dir, names[0])), original);
    const recovered = readState(dir);
    assert.equal(recovered.conversations.new.lastTokens, 190000);
    if (original[0] === 0x7b) assert.equal(recovered.extra, '旧字段');
    evaluate();
    assert.deepEqual(backups(), names);
  }
});

test('损坏原件备份失败时中止覆盖，允许下轮重试', (t) => {
  const { statePath, evaluate, backups } = fixture(t);
  const original = '{"unfinished":';
  fs.writeFileSync(statePath, original);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to).startsWith('state.corrupt-')) {
      throw Object.assign(new Error('模拟备份写入失败'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  assert.throws(evaluate, /无法备份/);
  assert.equal(fs.readFileSync(statePath, 'utf8'), original);
  assert.deepEqual(backups(), []);
  mock.mock.restore();
  assert.equal(evaluate().emit, true);
  assert.equal(backups().length, 1);
});

test('占锁时仍给出红色提醒，释放后才提交会话更新', (t) => {
  const { dir, statePath, previous, evaluate } = fixture(t);
  const value = withStateLock(dir, (...args) => {
    assert.deepEqual(args, []);
    assert.equal(evaluate().emit, true);
    assert.equal(fs.readFileSync(statePath, 'utf8'), previous);
    return 42;
  });
  assert.equal(value, 42);
  evaluate();
  assert.deepEqual(Object.keys(readState(dir).conversations).sort(), ['new', 'old']);
});

test('owner 目录标记发布失败时仍给提醒，下轮正常加锁；回调异常保留原样', (t) => {
  const { dir, statePath, previous, evaluate } = fixture(t);
  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs, 'mkdirSync', (file, ...args) => {
    if (path.basename(file).startsWith('.agy-owner-')) {
      throw Object.assign(new Error('模拟 owner 标记创建失败'), { code: 'EIO' });
    }
    return mkdir(file, ...args);
  });
  assert.equal(evaluate().emit, true);
  assert.equal(fs.readFileSync(statePath, 'utf8'), previous);
  mock.mock.restore();
  const boom = new Error('模拟回调失败');
  assert.throws(() => withStateLock(dir, () => { throw boom; }), (err) => err === boom);
  assert.equal(fs.existsSync(path.join(dir, '.state.lock')), false);
  assert.equal(evaluate().emit, true);
  assert.ok(readState(dir).conversations.new);
});

test('旧锁里的未知 owner 和普通文件均保留，公共回调继续正常返回', (t) => {
  const { dir } = fixture(t);
  const lock = path.join(dir, '.state.lock');
  fs.mkdirSync(lock);
  const ownerFile = path.join(lock, 'owner.json');
  const old = new Date(Date.now() - 60000);
  fs.writeFileSync(ownerFile, '{"source":"用户记录"}');
  fs.utimesSync(lock, old, old);
  assert.equal(withStateLock(dir, () => 5, 30), 5);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), '{"source":"用户记录"}');
  fs.unlinkSync(ownerFile);
  const keep = path.join(lock, 'notes.txt');
  fs.writeFileSync(keep, '保留');
  fs.utimesSync(lock, old, old);
  assert.equal(withStateLock(dir, () => 6, 30), 6);
  assert.equal(fs.readFileSync(keep, 'utf8'), '保留');
  fs.unlinkSync(keep);
  // 空的过期锁可以清除。
  fs.utimesSync(lock, old, old);
  assert.equal(withStateLock(dir, () => fs.readdirSync(lock).some((n) => n.startsWith('.agy-owner-')), 100), true);
  assert.equal(fs.existsSync(lock), false);
});

test('新旧两种有效锁标记都可在主人退出后回收', (t) => {
  const { dir, statePath, previous, evaluate } = fixture(t);
  const lock = path.join(dir, '.state.lock');
  const staleStart = Math.round(performance.timeOrigin) - 1000;
  for (const oldFormat of [true, false]) {
    fs.mkdirSync(lock);
    if (oldFormat) {
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, started: staleStart }));
    } else {
      fs.mkdirSync(path.join(lock, `.agy-owner-${process.pid}-${staleStart}`));
    }
    fs.writeFileSync(statePath, previous);
    assert.equal(evaluate().emit, true);
    assert.ok(readState(dir).conversations.new);
    assert.equal(fs.existsSync(lock), false);
  }
});

test('状态替换连续失败时复用逐字节核实的备份，保护用户同名文件', (t) => {
  const { dir, statePath, evaluate, backups } = fixture(t);
  const raw = '{"conversations":';
  fs.writeFileSync(statePath, raw);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === statePath) throw Object.assign(new Error('模拟不能替换状态文件'), { code: 'EIO' });
    return rename(from, to);
  });
  assert.throws(evaluate, /不能替换状态文件/);
  assert.throws(evaluate, /不能替换状态文件/);
  assert.equal(backups().length, 1);
  const first = path.join(dir, backups()[0]);
  assert.equal(fs.readFileSync(first, 'utf8'), raw);
  const sameSize = 'z'.repeat(Buffer.byteLength(raw));
  fs.writeFileSync(first, sameSize);
  mock.mock.restore();
  assert.equal(evaluate().emit, true);
  assert.equal(backups().length, 2);
  assert.equal(fs.readFileSync(first, 'utf8'), sameSize);
  const second = backups().find((name) => path.join(dir, name) !== first);
  assert.equal(fs.readFileSync(path.join(dir, second), 'utf8'), raw);
});

test('从 A 读取的坏状态写入 B 时不把 A 的原文复制给 B', (t) => {
  const a = fixture(t);
  const b = fixture(t);
  fs.writeFileSync(a.statePath, '{"schemaVersion":{"toString":null,"valueOf":null}}');
  const state = readState(a.dir);
  assert.deepEqual(state.conversations, {});
  writeState(b.dir, state);
  assert.deepEqual(b.backups(), []);
  assert.deepEqual(a.backups(), []);
  writeState(a.dir, state);
  assert.equal(a.backups().length, 1);
});
