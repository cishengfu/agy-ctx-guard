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
    if (arg === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]);
    }
  }
  return { targetDir, dataDir };
}

function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      copyFileEnsure(srcPath, dstPath);
    }
  }
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  const quotedNode = /\s/.test(execPath) ? `"${execPath}"` : execPath;
  return `${quotedNode} ${relativeScript}`;
}

/**
 * 将 agy-ctx-guard 安装到指定插件目录并幂等初始化独立配置目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir =
    opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-ctx-guard');
  const dataDir = opts.dataDir || path.join(os.homedir(), '.agy-ctx-guard');

  fs.mkdirSync(targetDir, { recursive: true });

  copyFileEnsure(path.join(REPO_ROOT, 'plugin.json'), path.join(targetDir, 'plugin.json'));
  copyFileEnsure(path.join(REPO_ROOT, 'README.md'), path.join(targetDir, 'README.md'));
  copyDirRecursive(path.join(REPO_ROOT, 'lib'), path.join(targetDir, 'lib'));
  if (fs.existsSync(path.join(REPO_ROOT, 'assets'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'assets'), path.join(targetDir, 'assets'));
  }
  for (const scriptName of ['hook-pre-invocation.mjs', 'hook-stop.mjs']) {
    copyFileEnsure(
      path.join(REPO_ROOT, 'scripts', scriptName),
      path.join(targetDir, 'scripts', scriptName)
    );
  }

  const hooksConfig = {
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
  atomicWriteFile(path.join(targetDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n');

  ensureDataDir(dataDir);

  return { targetDir, dataDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
  const res = installPlugin({ targetDir, dataDir });
  console.log(`已安装 agy-ctx-guard 插件到: ${res.targetDir}`);
  console.log(`个人配置与状态目录已就绪（未覆盖已有配置）: ${res.dataDir}`);
  console.log('可在 Antigravity 面板的 Customizations 中启用/管理，新开会话即自动生效。');
}
