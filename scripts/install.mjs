import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureDataDir } from '../lib/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ctx-guard');
  let dataDir = path.join(os.homedir(), '.agy-ctx-guard');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--target', '--data-dir'].includes(arg) || !argv[i + 1]?.trim() || argv[i + 1].startsWith('--')) {
      throw new Error('安装参数无效，请使用 --target 路径 或 --data-dir 路径。');
    }
    const value = path.resolve(argv[++i]);
    if (arg === '--target') targetDir = value;
    else dataDir = value;
  }
  return { targetDir, dataDir };
}

function within(root, candidate) {
  const rel = path.relative(root, candidate);
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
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
  const files = ['plugin.json', 'README.md'];
  const visit = (relDir) => {
    const absDir = path.join(REPO_ROOT, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile()) files.push(rel);
      else throw new Error(`插件源文件异常：${rel}`);
    }
  };
  visit('lib');
  if (fs.statSync(path.join(REPO_ROOT, 'assets'), { throwIfNoEntry: false })?.isDirectory()) {
    visit('assets');
  }
  for (const scriptName of ['hook-pre-invocation.mjs', 'hook-stop.mjs']) {
    files.push(`scripts/${scriptName}`);
  }
  return files;
}

function readHooksJson(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return {};
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('已有 hooks.json 路径类型异常。');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('已有 hooks.json 损坏，原文件已保留，请先修复或清理后再安装。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('已有 hooks.json 格式无效。');
  }
  return parsed;
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  function quote(arg) {
    if (/^[\w./:\\-]+$/.test(arg)) return arg;
    if (process.platform === 'win32') {
      if (/[%!"\r\n]/.test(arg)) {
        throw new Error('Hook 命令路径包含宿主命令行无法安全转义的字符。');
      }
      return `"${arg}"`;
    }
    return `'${arg.replaceAll("'", "'\\''")}'`;
  }
  return `${quote(execPath)} ${quote(relativeScript)}`;
}

/**
 * 将 agy-ctx-guard 安装到指定插件目录并幂等初始化独立配置目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = path.resolve(opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ctx-guard'));
  const dataDir = path.resolve(opts.dataDir || path.join(os.homedir(), '.agy-ctx-guard'));

  for (const dir of [targetDir, dataDir]) {
    if (dir === path.parse(dir).root) {
      throw new Error('安装目录或数据目录不能为磁盘根目录。');
    }
  }
  if (
    within(targetDir, REPO_ROOT) ||
    within(REPO_ROOT, targetDir) ||
    within(dataDir, targetDir) ||
    within(targetDir, dataDir) ||
    within(REPO_ROOT, dataDir) ||
    within(dataDir, REPO_ROOT)
  ) {
    throw new Error('插件源码目录、安装目录与数据目录必须相互独立。');
  }

  const targetStat = fs.statSync(targetDir, { throwIfNoEntry: false });
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error('目标安装路径已存在且不是目录。');
  }
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    const manifestPath = path.join(targetDir, 'plugin.json');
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

  const hooksPath = path.join(targetDir, 'hooks.json');
  const existingHooks = readHooksJson(hooksPath);

  const hooksConfig = {
    ...existingHooks,
    'agy-ctx-guard': {
      PreInvocation: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-pre-invocation.mjs'),
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-stop.mjs'),
          timeout: 5,
        },
      ],
    },
  };

  ensureDataDir(dataDir);
  for (const rel of files) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(targetDir, rel);
    if (rel.startsWith('scripts/hook-')) {
      const content = fs.readFileSync(src, 'utf8');
      const injected = `process.env.AGY_CTX_GUARD_HOME = process.env.AGY_CTX_GUARD_HOME || ${JSON.stringify(dataDir)};\n${content}`;
      atomicWriteFile(dst, injected);
    } else {
      atomicWriteFile(dst, fs.readFileSync(src));
    }
  }
  atomicWriteFile(hooksPath, JSON.stringify(hooksConfig, null, 2) + '\n');

  return { targetDir, dataDir };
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
