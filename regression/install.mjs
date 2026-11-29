import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatHookCommand, installPlugin } from '../scripts/install.mjs';

const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const pre = 'scripts/hook-pre-invocation.mjs';
const stop = 'scripts/hook-stop.mjs';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-install-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runInstalledStop(root, targetDir, conversationId, override) {
  const transcriptPath = path.join(root, 'session.jsonl');
  fs.writeFileSync(transcriptPath, '{"input_tokens":128,"model":"local-model"}\n');
  const run = spawnSync(process.execPath, [path.join(targetDir, stop)], {
    cwd: targetDir, encoding: 'utf8', timeout: 5000,
    input: JSON.stringify({ transcriptPath, conversationId }),
    env: { ...process.env, HOME: root, USERPROFILE: root, AGY_CTX_GUARD_HOME: override },
  });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {});
}

test('已安装 Stop 对空白环境变量使用安装数据目录，有效外部覆写仍优先', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'installed-data');
  const override = path.join(root, 'external-data');
  const status = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'latest-status.json'), 'utf8')).conversationId;
  installPlugin({ targetDir, dataDir });
  runInstalledStop(root, targetDir, 'use-installed', ' \t ');
  assert.equal(status(dataDir), 'use-installed');
  assert.equal(fs.existsSync(path.join(root, '.agy-ctx-guard')), false);
  runInstalledStop(root, targetDir, 'use-override', override);
  assert.equal(status(override), 'use-override');
  assert.equal(status(dataDir), 'use-installed');
});

test('POSIX 安装数据目录名末尾有空格时，实际 Stop 写入用户选定的位置', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'with-space ');
  installPlugin({ targetDir, dataDir });
  runInstalledStop(root, targetDir, 'keep-space', '');
  const status = JSON.parse(fs.readFileSync(path.join(dataDir, 'latest-status.json'), 'utf8'));
  assert.equal(status.conversationId, 'keep-space');
  assert.equal(fs.existsSync(dataDir.trimEnd()), false);
});

test('安装位置按实际目录检查，允许独立 Junction，包括尚未建立的子路径', (t) => {
  const root = sandbox(t);
  const real = path.join(root, 'real');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(real);
  try {
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    return t.skip('当前环境无法创建临时目录链接。');
  }
  const targetDir = path.join(alias, 'plugin');
  assert.throws(() => installPlugin({ targetDir, dataDir: path.join(real, 'plugin', 'data') }), /相互独立/);
  assert.deepEqual(fs.readdirSync(real), []);
  const dataDir = path.join(root, 'independent-data');
  installPlugin({ targetDir, dataDir });
  assert.ok(fs.existsSync(path.join(real, 'plugin', 'hooks.json')));
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
});

test('安装前遇到悬空的目录链接祖先时，保留待建目录的原状', (t) => {
  const root = sandbox(t);
  const planned = path.join(root, 'planned');
  const alias = path.join(root, 'alias');
  try {
    fs.symlinkSync(planned, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    return t.skip('当前环境无法创建临时目录链接。');
  }
  const targetDir = path.join(alias, 'plugin');
  const dataDir = path.join(planned, 'plugin', 'data');
  assert.throws(() => installPlugin({ targetDir, dataDir }), /链接目标/);
  assert.deepEqual(fs.readdirSync(root), ['alias']);
});

test('重装保留同组自定义 Hook、字段和顺序，并原位更新旧版命令', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-ctx-guard"}');
  const hooksPath = path.join(targetDir, 'hooks.json');
  const oldNode = path.join(root, 'old node', process.platform === 'win32' ? 'node.exe' : 'node');
  const first = { type: 'command', command: 'user-runner --input ' + pre };
  const last = { type: 'command', command: formatHookCommand(process.execPath, 'scripts/mine.mjs') };
  const extra = [{ type: 'command', command: 'my-observer' }];
  const managed = { type: 'command', command: formatHookCommand(oldNode, pre), timeout: 9, custom: 'keep' };
  const oldStop = { type: 'command', command: 'node ' + stop, timeout: 5 };
  const group = { PreInvocation: [first, managed, last], Stop: [oldStop], MyEvent: extra };
  fs.writeFileSync(hooksPath, JSON.stringify({ other: { Stop: extra }, 'agy-ctx-guard': group }));
  const expected = {
    other: { Stop: extra },
    'agy-ctx-guard': {
      ...group,
      PreInvocation: [first, { ...managed, command: formatHookCommand(process.execPath, pre) }, last],
      Stop: [{ ...oldStop, command: formatHookCommand(process.execPath, stop) }],
    },
  };
  for (let i = 0; i < 2; i++) {
    installPlugin({ targetDir, dataDir });
    assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, 'utf8')), expected);
  }
});

test('同组或受管事件形状无法合并时，原文件和未创建的数据目录均受保护', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-ctx-guard"}');
  const hooksPath = path.join(targetDir, 'hooks.json');
  for (const group of [[], { Stop: { custom: true } }]) {
    const original = JSON.stringify({ 'agy-ctx-guard': group }, null, 2);
    fs.writeFileSync(hooksPath, original);
    assert.throws(() => installPlugin({ targetDir, dataDir }), /原文件已保留/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), original);
    assert.equal(fs.existsSync(dataDir), false);
  }
});

test('判定非空安装目录的归属前先检查清单文件类型', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  const manifest = path.join(targetDir, 'plugin.json');
  fs.mkdirSync(targetDir);
  fs.writeFileSync(manifest, '{"name":"agy-ctx-guard"}');
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  let manifestReads = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === manifest) return { isSymbolicLink: () => true };
    return lstat.call(this, file, ...args);
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === manifest) manifestReads++;
    return read.call(this, file, ...args);
  });
  assert.throws(() => installPlugin({ targetDir, dataDir }), /符号链接/);
  assert.equal(manifestReads, 0);
  assert.equal(fs.existsSync(dataDir), false);
});

test('Windows CLI 和模块入口在路径解析前拒绝盘符相对路径及设备路径', {
  skip: process.platform !== 'win32',
}, (t) => {
  const root = sandbox(t);
  const drive = path.parse(root).root.slice(0, 2);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  assert.throws(() => installPlugin({ targetDir: drive + 'relative', dataDir }), /盘符相对路径/);
  assert.throws(() => installPlugin({ targetDir, dataDir: '\\\\?\\' + dataDir }), /设备路径/);
  const run = spawnSync(process.execPath, [installer, '--target', targetDir, '--data-dir', drive + 'relative'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /盘符相对路径/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('POSIX Hook 命令将合法的反斜杠文件名作为一个完整参数保留', {
  skip: process.platform === 'win32' || !fs.existsSync('/bin/sh'),
}, (t) => {
  const root = sandbox(t);
  const script = 'hook\\sample.mjs';
  fs.writeFileSync(path.join(root, script), 'process.stdout.write("ok");\n');
  const run = spawnSync('/bin/sh', ['-c', formatHookCommand(process.execPath, script)], {
    cwd: root, encoding: 'utf8', env: { ...process.env, HOME: root },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'ok');
});
