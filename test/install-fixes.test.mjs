import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../scripts/install.mjs';

const sourceUi = fileURLToPath(new URL('../ui', import.meta.url));
const sourcePage = path.join(sourceUi, 'sentinel.html');

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-install-fixes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => root);
  const priorAppData = process.env.APPDATA;
  process.env.APPDATA = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = priorAppData;
  });
  return { root, targetDir: path.join(root, 'plugin'), dataDir: path.join(root, 'data') };
}

function mockPackagedUi(t) {
  // 送审包排除了发布用的 HTML。为这个复制测试仅提供合成页面。
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === sourcePage) return { isFile: () => true };
    return lstat.call(this, file, ...args);
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === sourcePage) return Buffer.from('<main>fixture</main>');
    return read.call(this, file, ...args);
  });
}

function prepareInstalled(targetDir) {
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-ctx-guard"}');
  return path.join(targetDir, 'mcp_config.json');
}

test('源包 UI 父目录类型异常时，在读取页面和初始化安装位置前停止', (t) => {
  const { root, targetDir, dataDir } = sandbox(t);
  const lstat = fs.lstatSync;
  const read = fs.readFileSync;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (file === sourceUi) return { isDirectory: () => false, isSymbolicLink: () => true };
    assert.notEqual(file, sourcePage, '不应查询异常目录的子文件');
    return lstat.call(this, file, ...args);
  });
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    assert.notEqual(file, sourcePage, '不应读取异常目录的页面');
    return read.call(this, file, ...args);
  });
  assert.throws(() => installPlugin({ targetDir, dataDir }), /插件源目录.*ui/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('升级遇到无法合并的 MCP 字段时，保留原字节并在落盘前停止', (t) => {
  const { targetDir, dataDir } = sandbox(t);
  mockPackagedUi(t);
  const configPath = prepareInstalled(targetDir);
  for (const ownServer of [
    { env: ['legacy-setting'] },
    { env: null },
    { tools: ['custom-tool'] },
    { tools: { sentinel_open: 'custom-setting' } },
    { tools: { sentinel_inspect: false } },
  ]) {
    const config = { mcpServers: { other: { args: ['custom'] }, 'agy-ctx-guard': ownServer } };
    const original = '\uFEFF' + JSON.stringify(config, null, 4) + '\n';
    fs.writeFileSync(configPath, original);
    assert.throws(() => installPlugin({ targetDir, dataDir }), /mcp_config\.json.*原文件已保留/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), original);
    assert.equal(fs.existsSync(dataDir), false);
    assert.deepEqual(fs.readdirSync(targetDir).sort(), ['mcp_config.json', 'plugin.json']);
  }
});

test('普通包的重复升级保留第三方服务、用户环境变量和已有工具元数据', (t) => {
  const { targetDir, dataDir } = sandbox(t);
  mockPackagedUi(t);
  const configPath = prepareInstalled(targetDir);
  const thirdParty = { command: 'other', args: ['one'], env: { PROFILE: 'demo' } };
  const customTools = { sentinel_open: { label: '保留' }, mine: { mode: 'custom' } };
  fs.writeFileSync(configPath, JSON.stringify({
    vendorField: 'keep',
    mcpServers: { other: thirdParty, 'agy-ctx-guard': { env: { PROFILE: 'local' }, tools: customTools } },
  }));
  installPlugin({ targetDir, dataDir });
  const installed = fs.readFileSync(configPath, 'utf8');
  const config = JSON.parse(installed);
  const own = config.mcpServers['agy-ctx-guard'];
  assert.equal(config.vendorField, 'keep');
  assert.deepEqual(config.mcpServers.other, thirdParty);
  assert.equal(own.env.PROFILE, 'local');
  assert.equal(own.env.AGY_CTX_GUARD_HOME, dataDir);
  assert.deepEqual(own.tools, {
    sentinel_open: { label: '保留', eager: false }, mine: { mode: 'custom' }, sentinel_inspect: { eager: false },
  });
  assert.equal(fs.readFileSync(path.join(targetDir, 'ui', 'sentinel.html'), 'utf8'), '<main>fixture</main>');
  installPlugin({ targetDir, dataDir });
  assert.equal(fs.readFileSync(configPath, 'utf8'), installed);
});

test('Windows 安装入口以 CRLF 分行写入分发文件', () => {
  const script = fs.readFileSync(new URL('../install.bat', import.meta.url), 'utf8');
  assert.ok(script.includes('\r\n'), '批处理文件缺少 CRLF');
  assert.doesNotMatch(script.replaceAll('\r\n', ''), /[\r\n]/, '发现单独的 CR 或 LF');
});
