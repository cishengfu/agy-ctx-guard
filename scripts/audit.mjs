import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { auditInstalledPlugins, formatAuditReport } from '../lib/audit.mjs';

function printHelp() {
  console.log(`用法: node scripts/audit.mjs [选项]

选项:
  --plugins-dir <path>  指定要扫描的插件目录（默认 ~/.gemini/config/plugins）
  --budget <num>        指定常驻规则参考预算 Token 上限（默认 20000）
  --json                以 JSON 格式输出审计结果
  --help, -h            显示此帮助信息`);
}

export function parseAuditArgs(argv) {
  let pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  let budgetTokens = 20000;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--plugins-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error('参数 --plugins-dir 缺少有效路径。');
      }
      pluginsDir = val;
      i += 1;
    } else if (arg === '--budget') {
      const val = argv[i + 1];
      const num = Number(val);
      if (!val || !Number.isFinite(num) || num <= 0) {
        throw new Error('参数 --budget 必须为正数。');
      }
      budgetTokens = Math.round(num);
      i += 1;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看用法）`);
    }
  }

  return { pluginsDir, budgetTokens, json, help };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseAuditArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
    } else {
      const report = auditInstalledPlugins(opts.pluginsDir, { budgetTokens: opts.budgetTokens });
      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      } else {
        process.stdout.write(formatAuditReport(report) + '\n');
      }
    }
  } catch (err) {
    console.error(`[agy-ctx-guard:audit] ${err?.message || err}`);
    process.exitCode = 1;
  }
}
