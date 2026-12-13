import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { atomicWriteFile } from '../lib/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(REPO_ROOT, 'ui');
const SRC_DIR = path.join(UI_DIR, 'src');
const OUT_FILE = path.join(UI_DIR, 'sentinel.html');
// 零依赖轻量桥接后的单文件面板硬上限（100 KB），防外部重型依赖回流
const MAX_BYTES = 100 * 1024;

function assertNotSymlink(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`路径不能是符号链接：${target}`);
  }
}

async function main() {
  const entryJs = path.join(SRC_DIR, 'app.js');
  const templatePath = path.join(SRC_DIR, 'template.html');
  const stylesPath = path.join(SRC_DIR, 'styles.css');
  for (const file of [UI_DIR, SRC_DIR, entryJs, templatePath, stylesPath, OUT_FILE]) {
    assertNotSymlink(file);
  }

  const bundled = await esbuild.build({
    entryPoints: [entryJs],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });

  const jsCode = bundled.outputFiles?.[0]?.text || '';
  if (!jsCode.trim()) {
    throw new Error('esbuild 打包结果为空');
  }

  const template = fs.readFileSync(templatePath, 'utf8');
  const cssCode = fs.readFileSync(stylesPath, 'utf8');
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script');

  const html = template
    .replace('/*__CSS__*/', () => cssCode)
    .replace('/*__JS__*/', () => safeJs);

  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen === 0 || byteLen >= MAX_BYTES) {
    throw new Error(`sentinel.html 体积异常：${byteLen} bytes（上限 ${MAX_BYTES} bytes）`);
  }

  atomicWriteFile(OUT_FILE, html);
  console.log(`已打包哈基哨兵单文件面板: ${OUT_FILE} (${(byteLen / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error('[agy-ctx-guard:build-ui]', err);
  process.exit(1);
});
