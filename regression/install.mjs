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

test('默认目录迁移后，已安装的 Hook 仍向显式选定的数据目录写入', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, '个人数据');
  const defaultDir = path.join(root, '.agy-ctx-guard');
  fs.mkdirSync(dataDir);
  try {
    fs.symlinkSync(dataDir, defaultDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    return t.skip('当前环境无法创建临时目录链接。');
  }

  t.mock.method(os, 'homedir', () => root);
  installPlugin({ targetDir, dataDir });
  fs.renameSync(defaultDir, path.join(root, '旧默认目录链接'));
  fs.mkdirSync(defaultDir);
  runInstalledStop(root, targetDir, 'keep-custom-home', '');

  assert.deepEqual(fs.readdirSync(defaultDir), []);
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, 'latest-status.json'), 'utf8'));
  assert.equal(snapshot.conversationId, 'keep-custom-home');
});

test('安装预检在读取异常源文件、遍历异常源目录或写入前停止', (t) => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  const repo = path.dirname(path.dirname(installer));
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  const readdir = fs.readdirSync;
  const invalidType = { isFile: () => false, isDirectory: () => false };
  let invalidPath;
  let accesses = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === invalidPath) return invalidType;
    if (path.dirname(file) === invalidPath) accesses++;
    return lstat.call(this, file, ...args);
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === invalidPath) accesses++;
    return read.call(this, file, ...args);
  });
  t.mock.method(fs, 'readdirSync', function (dir, ...args) {
    if (dir === invalidPath) accesses++;
    return readdir.call(this, dir, ...args);
  });

  for (const rel of [
    'plugin.json', 'README.md', 'lib', 'assets', 'scripts',
    'scripts/hook-pre-invocation.mjs', 'scripts/hook-stop.mjs', 'scripts/audit.mjs',
  ]) {
    invalidPath = path.join(repo, rel);
    assert.throws(() => installPlugin({ targetDir, dataDir }), /插件源.*类型异常/, rel);
    assert.equal(accesses, 0, rel);
    assert.deepEqual(fs.readdirSync(root), [], rel);
  }
});

test('非空安装目标的身份清单须为普通文件，检查失败时不读取正文或初始化数据', (t) => {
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
    if (file === manifest) return { isSymbolicLink: () => false, isFile: () => false };
    return lstat.call(this, file, ...args);
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === manifest) manifestReads++;
    return read.call(this, file, ...args);
  });
  assert.throws(() => installPlugin({ targetDir, dataDir }), /普通文件 plugin\.json/);
  assert.equal(manifestReads, 0);
  assert.deepEqual(fs.readdirSync(targetDir), ['plugin.json']);
  assert.equal(fs.existsSync(dataDir), false);
});

for (const mode of ['node', 'agy-cmd', 'missing']) {
  test(`Windows install.bat 单文件入口原样保留特殊路径参数与退出码 (${mode})`, { skip: process.platform !== 'win32' }, (t) => {
    const tmp = fs.realpathSync(os.tmpdir());
    const root = fs.mkdtempSync(path.join(tmp, 'ctx-bat-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repoRoot = fileURLToPath(new URL('../', import.meta.url));
    const plugin = path.join(root, '中文 安装包 ! %TEST_WORD% & (本机)');
    const profile = path.join(root, '个人目录 & ! %TEST_WORD%');
    const appData = path.join(profile, 'AppData', 'Roaming');
    const bin = path.join(appData, 'Antigravity', 'bin');
    const scriptDir = path.join(plugin, 'scripts');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'install.bat'), path.join(plugin, 'install.bat'));
    fs.writeFileSync(
      path.join(scriptDir, 'install.mjs'),
      "import fs from 'node:fs';\nfs.writeFileSync(process.env.TEST_RECORD, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\nprocess.exitCode = Number(process.env.TEST_STATUS);\n"
    );
    if (mode === 'agy-cmd') {
      fs.writeFileSync(path.join(bin, 'agy-node.cmd'), '@echo off\r\n"%TEST_NODE%" %*\r\nexit /b %errorlevel%\r\n');
    }
    const sys = process.env.SystemRoot;
    const shell = path.join(sys, 'System32', 'cmd.exe');
    const runtimeDir = mode === 'node' ? path.dirname(process.execPath) : root;
    const status = mode === 'agy-cmd' ? 7 : 0;
    const env = {
      SystemRoot: sys, ComSpec: shell, Path: runtimeDir + ';' + path.dirname(shell), PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: profile, HOME: profile, APPDATA: appData, LOCALAPPDATA: profile, TEMP: root, TMP: root,
      TEST_NODE: process.execPath, TEST_RECORD: path.join(root, 'argv.json'), TEST_STATUS: String(status),
      TEST_BATCH: path.join(plugin, 'install.bat'), TEST_WORD: 'ordinary',
      TEST_TARGET: '相对位置\\中文 & (甲) ! %TEST_WORD%\\',
      TEST_DATA: path.join(root, '哨兵 ! %TEST_WORD% & (乙)'),
    };
    const cli = mode === 'missing'
      ? '"%TEST_BATCH%" --no-pause'
      : '"%TEST_BATCH%" --target "%TEST_TARGET%" --no-pause --data-dir "%TEST_DATA%"';
    const child = spawnSync(shell, ['/d', '/v:off', '/s', '/c', '"' + cli + '"'], {
      cwd: root, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 10000,
    });
    assert.ifError(child.error);
    const out = child.stdout + child.stderr;
    if (mode === 'missing') {
      assert.equal(child.status, 1, out);
      assert.match(out, /未检测到/);
      assert.equal(fs.existsSync(env.TEST_RECORD), false);
      return;
    }
    assert.equal(child.status, status, out);
    const logged = JSON.parse(fs.readFileSync(env.TEST_RECORD, 'utf8'));
    assert.deepEqual(logged.args, ['--target', env.TEST_TARGET, '--data-dir', env.TEST_DATA]);
    assert.equal(logged.cwd, root);
  });
}
