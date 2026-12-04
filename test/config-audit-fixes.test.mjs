import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditInstalledPlugins, formatAuditReport } from '../lib/audit.mjs';
import { readConfig, saveConfig } from '../lib/config.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-config-audit-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}

function fsFault(code, syscall) {
  return Object.assign(new Error(code), { code, syscall });
}

test('面板阈值补丁与同一份已验证配置合并，保留三处旧字段', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'config.json');
  const previous = {
    modelWindows: { privateModel: 120000 },
    thresholds: { customBand: { cap: 0.95 } },
    profile: { layout: 'compact' },
  };
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(previous));
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file && ++reads > 1) throw fsFault('EBUSY', 'read');
    return read(target, ...args);
  });
  const saved = saveConfig(root, { thresholds: { yellow: 0.55, orange: 0.7, red: 0.85 } });
  const persisted = JSON.parse(read(file, 'utf8'));
  assert.equal(reads, 1);
  assert.deepEqual(persisted, saved);
  assert.deepEqual(persisted.profile, previous.profile);
  assert.equal(persisted.modelWindows.privateModel, 120000);
  assert.deepEqual(persisted.thresholds, { yellow: 0.55, orange: 0.7, red: 0.85, ...previous.thresholds });
});

test('首次读取失败时保留磁盘原配置，损坏配置的备份失败同样保留原字节', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'config.json');
  const bytes = Buffer.from([0xff, 0x7b, 0x31, 0x00]);
  fs.writeFileSync(file, bytes);
  const read = fs.readFileSync;
  const first = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) throw fsFault('EACCES', 'open');
    return read(target, ...args);
  });
  assert.throws(() => saveConfig(root, { comfortCap: 320000 }), /无法读取现有 config\.json/);
  first.mock.restore();
  assert.deepEqual(read(file), bytes);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to).startsWith('config.corrupt-')) throw fsFault('ENOSPC', 'rename');
    return rename(from, to);
  });
  assert.throws(() => saveConfig(root, { comfortCap: 320000 }), /无法备份损坏的 config\.json/);
  assert.deepEqual(read(file), bytes);
  assert.deepEqual(fs.readdirSync(root), ['config.json']);
});

test('托管配置的文件链接可读，面板保存保留入口和目标', (t) => {
  const root = fixture(t);
  const file = path.join(root, 'config.json');
  const managed = path.join(root, 'managed.json');
  const bytes = JSON.stringify({ comfortCap: 321000, personal: 'layout' });
  fs.writeFileSync(managed, bytes);
  let realLink = true;
  try {
    fs.symlinkSync(managed, file, 'file');
  } catch (err) {
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EACCES'].includes(err.code)) throw err;
    realLink = false;
    t.diagnostic('当前环境没有文件链接权限，用普通配置及 lstat mock 验证面板保存边界。');
    fs.writeFileSync(file, bytes);
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target, ...args) =>
      target === file ? { isSymbolicLink: () => true } : lstat(target, ...args));
  }
  assert.equal(readConfig(root).comfortCap, 321000);
  assert.throws(() => saveConfig(root, { comfortCap: 350000 }), /请直接编辑链接目标/);
  assert.equal(fs.readFileSync(managed, 'utf8'), bytes);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  if (realLink) {
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.realpathSync(file), fs.realpathSync(managed));
  }
});

test('数据目录本身为 Junction 或目录链接时可正常保存', (t) => {
  const root = fixture(t);
  const real = path.join(root, 'personal-data');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(real);
  try {
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EACCES'].includes(err.code)) throw err;
    return t.skip('当前环境无法创建目录链接。');
  }
  saveConfig(alias, { comfortCap: 310000 });
  assert.equal(readConfig(real).comfortCap, 310000);
});

test('一个规则目录持续不可读时仅跳过所属插件，其余统计和 CLI 文本仍可用', (t) => {
  const root = fixture(t);
  const blocked = path.join(root, 'unavailable', 'rules');
  fs.mkdirSync(blocked, { recursive: true });
  fs.mkdirSync(path.join(root, 'working', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'working', 'rules', 'policy.md'), 'sample rule');
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === blocked) throw fsFault('EACCES', 'scandir');
    return list(dir, ...args);
  });
  const report = auditInstalledPlugins(root, { mcpCacheDir: null });
  assert.equal(report.exists, true);
  assert.deepEqual(report.plugins.map((plugin) => plugin.name), ['working']);
  assert.equal(report.totals.totalRuleFiles, 1);
  assert.ok(report.healthWarnings.some((notice) => notice.includes('unavailable')));
  assert.match(formatAuditReport(report), /跳过该插件/);
});

test('插件根目录与缓存目录均暂不可读时返回原有空报告结构及中文提示', (t) => {
  const root = fixture(t);
  const pluginsDir = path.join(root, 'plugins');
  const cacheDir = path.join(root, 'mcp');
  fs.mkdirSync(pluginsDir);
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === cacheDir) throw fsFault('EACCES', 'lstat');
    return stat(target, ...args);
  });
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === pluginsDir) throw fsFault('EACCES', 'scandir');
    return list(dir, ...args);
  });
  const report = auditInstalledPlugins(pluginsDir, { mcpCacheDir: cacheDir });
  assert.equal(report.exists, false);
  assert.equal(report.totals.pluginCount, 0);
  assert.equal(report.totals.mcpCacheAvailable, false);
  assert.deepEqual(report.plugins, []);
  assert.ok(report.healthWarnings.some((notice) => notice.includes('MCP 缓存目录')));
  assert.ok(report.healthWarnings.some((notice) => notice.includes('插件目录')));
});
