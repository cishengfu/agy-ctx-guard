import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureDataDir } from '../lib/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ctx-guard');
  let dataDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--target', '--data-dir'].includes(arg) || !argv[i + 1]?.trim() || argv[i + 1].startsWith('--')) {
      throw new Error('安装参数无效，请使用 --target 路径 或 --data-dir 路径。');
    }
    const value = argv[++i];
    if (arg === '--target') targetDir = value;
    else dataDir = value;
  }
  return { targetDir, dataDir };
}

function within(root, candidate) {
  const rel = path.relative(root, candidate);
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function resolveInstallDir(dir) {
  if (
    process.platform === 'win32' &&
    (/^\\\\[?.]\\/.test(path.normalize(dir)) || /^[A-Za-z]:(?![\\/])/.test(dir))
  ) {
    throw new Error('安装目录或数据目录不能使用 Windows 设备路径或盘符相对路径。');
  }
  return path.resolve(dir);
}

// 用已有祖先的实际位置检查尚未创建的安装/数据子目录。
function physicalPath(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch (err) {
    const parent = path.dirname(dir);
    if (err.code !== 'ENOENT' || parent === dir) throw err;
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('安装路径中有指向不存在位置的目录链接，请先确认链接目标。');
    }
    return path.join(physicalPath(parent), path.basename(dir));
  }
}

function checkIndependentDir(dir, ...others) {
  if (dir === path.parse(dir).root) {
    throw new Error('安装目录或数据目录不能为磁盘根目录。');
  }
  for (const other of others) {
    if (within(dir, other) || within(other, dir)) {
      throw new Error('插件源码目录、安装目录与数据目录必须相互独立。');
    }
  }
}

function checkChildSymlink(rootDir, relativePath) {
  let current = rootDir;
  for (const part of relativePath.split(/[\\/]/).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(`目标目录内包含符号链接（${relativePath}），已停止安装。`);
    }
  }
}

function collectInstallFiles() {
  const files = [];
  const sourceStat = rel => fs.lstatSync(path.join(REPO_ROOT, rel), { throwIfNoEntry: false });
  function addFile(rel) {
    if (!sourceStat(rel)?.isFile()) throw new Error(`插件源文件缺失或类型异常：${rel}`);
    files.push(rel);
  }
  function visit(relDir, optional = false) {
    const stat = sourceStat(relDir);
    if (optional && !stat) return;
    if (!stat?.isDirectory()) throw new Error(`插件源目录缺失或类型异常：${relDir}`);
    for (const entry of fs.readdirSync(path.join(REPO_ROOT, relDir), { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile()) files.push(rel);
      else throw new Error(`插件源文件异常：${rel}`);
    }
  }

  addFile('plugin.json');
  addFile('README.md');
  if (!sourceStat('ui')?.isDirectory()) throw new Error('插件源目录缺失或类型异常：ui');
  addFile('ui/sentinel.html');
  visit('lib');
  visit('assets', true);
  if (!sourceStat('scripts')?.isDirectory()) throw new Error('插件源目录缺失或类型异常：scripts');
  for (const name of ['hook-pre-invocation.mjs', 'hook-stop.mjs', 'audit.mjs', 'mcp-server.mjs']) {
    addFile(`scripts/${name}`);
  }
  return files;
}

function readConfigJsonSafe(filePath, label) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return {};
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`已有 ${label} 路径类型异常。`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error(`已有 ${label} 损坏，原文件已保留，请先修复或清理后再安装。`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`已有 ${label} 格式无效。`);
  }
  return parsed;
}

function copyMcpObject(parent, key, label) {
  if (!Object.hasOwn(parent, key)) return {};
  const value = parent[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`已有 mcp_config.json 中的 ${label} 格式无法合并，原文件已保留。`);
  }
  return { ...value };
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  function quote(arg) {
    if (process.platform === 'win32') {
      if (/^[\w./:\\-]+$/.test(arg)) return arg;
      if (/[%!"\r\n]/.test(arg)) {
        throw new Error('Hook 命令路径包含宿主命令行无法安全转义的字符。');
      }
      return `"${arg}"`;
    }
    if (/^[\w./:-]+$/.test(arg)) return arg;
    return `'${arg.replaceAll("'", "'\\''")}'`;
  }
  return `${quote(execPath)} ${quote(relativeScript)}`;
}

/**
 * 解析当前 Node 运行时（兼容普通 node 与 Antigravity 内置 agy-node）。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 */
export function resolveNodeRuntime(env = process.env, execPath = process.execPath) {
  if (env?.ELECTRON_RUN_AS_NODE !== '1') {
    return { hookExecPath: execPath };
  }
  let hookExecPath = 'agy-node';
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidate = path.join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      hookExecPath = candidate;
    }
  }
  return { hookExecPath };
}

/**
 * 解析 MCP Server 运行时命令与环境变量（兼容 agy-node 注入 ELECTRON_RUN_AS_NODE=1）。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 */
export function resolveMcpRuntime(env = process.env, execPath = process.execPath) {
  if (env?.ELECTRON_RUN_AS_NODE !== '1') {
    return { mcpCommand: execPath, mcpEnvExtra: {} };
  }
  return {
    mcpCommand: execPath,
    mcpEnvExtra: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

// 旧安装器写入 node、agy-node 或当时可执行文件的绝对路径，均只带这个脚本参数。
function isInstalledCommand(command, script, current) {
  if (command === current || command === `node ${script}` || command === `agy-node ${script}`) return true;
  const suffix = ' ' + script;
  if (typeof command !== 'string' || !command.endsWith(suffix)) return false;
  const word = command.slice(0, -suffix.length);
  let executable = word;
  if (process.platform === 'win32' && word.startsWith('"') && word.endsWith('"')) {
    executable = word.slice(1, -1);
  } else if (process.platform !== 'win32' && word.startsWith("'") && word.endsWith("'")) {
    executable = word.slice(1, -1).replaceAll("'\\''", "'");
  }
  if (!path.isAbsolute(executable) || !/^(?:node(?:\.exe)?|agy-node(?:\.cmd|\.exe)?)$/i.test(path.basename(executable))) return false;
  // 格式化回原命令才认领，避免错认有包装器、额外参数或其他 shell 语句的命令。
  if (process.platform === 'win32' && /[%!"\r\n]/.test(executable)) return false;
  return formatHookCommand(executable, script) === command ||
    (process.platform !== 'win32' && /^[\w./:\\-]+$/.test(word));
}

function mergeHookEvent(group, event, script, execPath) {
  const entries = Object.hasOwn(group, event) ? group[event] : [];
  if (!Array.isArray(entries)) {
    throw new Error(`已有 hooks.json 中的 ${event} 格式无效，原文件已保留。`);
  }
  const command = formatHookCommand(execPath, script);
  let found = false;
  const merged = entries.map((entry) => {
    if (entry?.type !== 'command' || !isInstalledCommand(entry.command, script, command)) return entry;
    found = true;
    return { timeout: 5, ...entry, command };
  });
  if (!found) merged.push({ type: 'command', command, timeout: 5 });
  return merged;
}

/**
 * 将 agy-ctx-guard 安装到指定插件目录并幂等初始化独立配置目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = resolveInstallDir(opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ctx-guard'));
  checkIndependentDir(targetDir, REPO_ROOT);
  const realSource = physicalPath(REPO_ROOT);
  const realTarget = physicalPath(targetDir);
  checkIndependentDir(realTarget, realSource);

  const targetStat = fs.statSync(targetDir, { throwIfNoEntry: false });
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error('目标安装路径已存在且不是目录。');
  }
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    const manifestPath = path.join(targetDir, 'plugin.json');
    const manifestStat = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
    if (manifestStat?.isSymbolicLink()) {
      throw new Error('目标目录内包含符号链接（plugin.json），已停止安装。');
    }
    if (!manifestStat?.isFile()) {
      throw new Error('非空安装目录缺少可核实归属的普通文件 plugin.json，已停止安装。');
    }
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      manifest = null;
    }
    if (manifest?.name !== 'agy-ctx-guard') {
      throw new Error('目标目录非空且不属于 agy-ctx-guard，已停止安装。');
    }
  }

  const files = collectInstallFiles();
  for (const rel of files) {
    checkChildSymlink(targetDir, rel);
  }
  checkChildSymlink(targetDir, 'hooks.json');
  checkChildSymlink(targetDir, 'mcp_config.json');

  const hooksPath = path.join(targetDir, 'hooks.json');
  const existingHooks = readConfigJsonSafe(hooksPath, 'hooks.json');
  const group = Object.hasOwn(existingHooks, 'agy-ctx-guard') ? existingHooks['agy-ctx-guard'] : {};
  if (!group || typeof group !== 'object' || Array.isArray(group)) {
    throw new Error('已有 hooks.json 中的 agy-ctx-guard 格式无效，原文件已保留。');
  }

  const mcpConfigPath = path.join(targetDir, 'mcp_config.json');
  const existingMcp = readConfigJsonSafe(mcpConfigPath, 'mcp_config.json');
  const existingServers = Object.hasOwn(existingMcp, 'mcpServers') ? existingMcp.mcpServers : {};
  if (!existingServers || typeof existingServers !== 'object' || Array.isArray(existingServers)) {
    throw new Error('已有 mcp_config.json 中的 mcpServers 格式无效，原文件已保留。');
  }
  const ownMcp = Object.hasOwn(existingServers, 'agy-ctx-guard') ? existingServers['agy-ctx-guard'] : {};
  if (!ownMcp || typeof ownMcp !== 'object' || Array.isArray(ownMcp)) {
    throw new Error('已有 mcp_config.json 中的 agy-ctx-guard 格式无效，原文件已保留。');
  }
  const ownEnv = copyMcpObject(ownMcp, 'env', 'agy-ctx-guard.env');
  const defaultDataDir = path.resolve(os.homedir(), '.agy-ctx-guard');
  let home = opts.dataDir;
  if (!home && Object.hasOwn(ownEnv, 'AGY_CTX_GUARD_HOME')) {
    const bound = ownEnv.AGY_CTX_GUARD_HOME;
    home = typeof bound === 'string' ? bound.trim() : '';
    if (!path.isAbsolute(home) || home.includes('\0') ||
        (process.platform === 'win32' && path.parse(home).root.length === 1)) {
      throw new Error('已有 AGY_CTX_GUARD_HOME 不是有效绝对路径，请修复绑定或显式传入 --data-dir。');
    }
  }
  const dataDir = resolveInstallDir(home || defaultDataDir);
  checkIndependentDir(dataDir, REPO_ROOT, targetDir);
  checkIndependentDir(physicalPath(dataDir), realSource, realTarget);

  const ownTools = copyMcpObject(ownMcp, 'tools', 'agy-ctx-guard.tools');
  for (const toolName of ['sentinel_open', 'sentinel_inspect']) {
    const existingTool = copyMcpObject(ownTools, toolName, `agy-ctx-guard.tools.${toolName}`);
    ownTools[toolName] = { ...existingTool, eager: false };
  }

  const runtime = resolveNodeRuntime();
  const mcpRuntime = resolveMcpRuntime();
  const hooksConfig = {
    ...existingHooks,
    'agy-ctx-guard': {
      ...group,
      PreInvocation: mergeHookEvent(group, 'PreInvocation', 'scripts/hook-pre-invocation.mjs', runtime.hookExecPath),
      Stop: mergeHookEvent(group, 'Stop', 'scripts/hook-stop.mjs', runtime.hookExecPath),
    },
  };

  ensureDataDir(dataDir);
  // getDataDir 会 trim 外部覆写，分隔符可保留安装目录名末尾的合法空白。
  const installedHome = /\s$/.test(dataDir) ? dataDir + path.sep : dataDir;
  // 显式选定的目录可能仅在安装当下与默认目录指向同一位置。
  const useDefaultDataDir =
    process.platform === 'win32'
      ? dataDir.toLowerCase() === defaultDataDir.toLowerCase()
      : dataDir === defaultDataDir;

  const nextMcpEnv = { ...ownEnv, ...mcpRuntime.mcpEnvExtra };
  if (!mcpRuntime.mcpEnvExtra.ELECTRON_RUN_AS_NODE) {
    delete nextMcpEnv.ELECTRON_RUN_AS_NODE;
  }
  if (!useDefaultDataDir) {
    nextMcpEnv.AGY_CTX_GUARD_HOME = installedHome;
  } else {
    delete nextMcpEnv.AGY_CTX_GUARD_HOME;
  }

  const mcpServerScript = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const nextOwnMcp = {
    ...ownMcp,
    command: mcpRuntime.mcpCommand,
    args: [mcpServerScript],
    tools: ownTools,
  };
  if (Object.keys(nextMcpEnv).length > 0) {
    nextOwnMcp.env = nextMcpEnv;
  } else {
    delete nextOwnMcp.env;
  }

  const mcpConfig = {
    ...existingMcp,
    mcpServers: {
      ...existingServers,
      'agy-ctx-guard': nextOwnMcp,
    },
  };

  for (const rel of files) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(targetDir, rel);
    if (rel.startsWith('scripts/hook-') && !useDefaultDataDir) {
      const content = fs.readFileSync(src, 'utf8');
      const injected = `if (!process.env.AGY_CTX_GUARD_HOME?.trim()) process.env.AGY_CTX_GUARD_HOME = ${JSON.stringify(installedHome)};\n${content}`;
      atomicWriteFile(dst, injected);
    } else {
      atomicWriteFile(dst, fs.readFileSync(src));
    }
  }
  atomicWriteFile(hooksPath, JSON.stringify(hooksConfig, null, 2) + '\n');
  atomicWriteFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + '\n');

  return { targetDir, dataDir, mcpServerScript };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
    const res = installPlugin({ targetDir, dataDir });
    console.log(`已安装 agy-ctx-guard 插件到: ${res.targetDir}`);
    console.log(`个人配置与状态目录已就绪（未覆盖已有配置）: ${res.dataDir}`);
    console.log('可在 Antigravity 面板的 Customizations 中启用/管理，新开会话即自动生效。');
  } catch (err) {
    console.error(`[agy-ctx-guard:install] ${err?.message || err}`);
    process.exitCode = 1;
  }
}
