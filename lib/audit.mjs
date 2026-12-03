import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BUDGET_TOKENS = 20000;
const MAX_RULE_FILE_BYTES = 1024 * 1024;
const SINGLE_PLUGIN_WARN_TOKENS = 800;
const TOTAL_BUDGET_WARN_PCT = 0.15;
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/g;
const AGENT_FILE_EXT_RE = /\.(md|json|ya?ml)$/i;

/**
 * 估算文本的近似 Token 数（CJK 字符按 0.7 token，其余字符按 0.25 token，向上取整）。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  const str = typeof text === 'string' ? text : String(text || '');
  if (!str) return 0;
  const cjkMatches = str.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = str.length - cjkCount;
  return Math.ceil(cjkCount * 0.7 + otherCount * 0.25);
}

function safeLstat(targetPath) {
  return fs.lstatSync(targetPath, { throwIfNoEntry: false });
}

function readJsonSafe(filePath, maxBytes = MAX_RULE_FILE_BYTES) {
  const stat = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: false, data: null, error: null };
  }
  if (stat.size > maxBytes) {
    return { exists: true, data: null, error: `文件超过 ${maxBytes} 字节上限` };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: 'JSON 根节点不是对象' };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    // JSON.parse 的诊断可能包含出错处的原文，报告只返回错误类别。
    const error = err instanceof SyntaxError ? 'JSON 格式无效' : '无法读取 JSON 文件';
    return { exists: true, data: null, error };
  }
}

function readMarkdownBounded(filePath) {
  const stat = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  const truncated = stat.size > MAX_RULE_FILE_BYTES;
  const readBytes = truncated ? MAX_RULE_FILE_BYTES : stat.size;
  const buf = Buffer.allocUnsafe(readBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < readBytes) {
      const n = fs.readSync(fd, buf, offset, readBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      text: buf.subarray(0, offset).toString('utf8'),
      truncated,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function collectRuleMarkdownFiles(rulesDir) {
  const stat = safeLstat(rulesDir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return { files: 0, chars: 0, estimatedTokens: 0, fileList: [], truncatedFiles: [] };
  }

  let files = 0;
  let chars = 0;
  let estimatedTokens = 0;
  const fileList = [];
  const truncatedFiles = [];

  const visit = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const entryStat = safeLstat(fullPath);
      if (!entryStat || entryStat.isSymbolicLink()) continue;

      if (entryStat.isDirectory()) {
        visit(fullPath, relPath);
      } else if (entryStat.isFile() && /\.md$/i.test(entry.name)) {
        const loaded = readMarkdownBounded(fullPath);
        if (!loaded) continue;
        files += 1;
        chars += loaded.text.length;
        estimatedTokens += estimateTokens(loaded.text);
        fileList.push(relPath);
        if (loaded.truncated) truncatedFiles.push(relPath);
      }
    }
  };

  visit(rulesDir, '');
  return { files, chars, estimatedTokens, fileList, truncatedFiles };
}

function extractMcpServerNames(pluginDir, manifestData) {
  const names = new Set();
  const collectKeys = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const key of Object.keys(obj)) {
      if (key) names.add(key);
    }
  };

  if (manifestData?.mcpServers) {
    collectKeys(manifestData.mcpServers);
  }
  for (const fileName of ['mcp_config.json', '.mcp.json', 'mcp.json']) {
    const res = readJsonSafe(path.join(pluginDir, fileName));
    if (res.data?.mcpServers) {
      collectKeys(res.data.mcpServers);
    }
  }
  return [...names].sort();
}

function extractHookEvents(pluginDir) {
  const res = readJsonSafe(path.join(pluginDir, 'hooks.json'));
  if (!res.data) return [];

  const events = new Set();
  const collectFromGroup = (group) => {
    if (!group || typeof group !== 'object' || Array.isArray(group)) return;
    for (const [key, value] of Object.entries(group)) {
      if (Array.isArray(value)) {
        events.add(key);
      } else if (value && typeof value === 'object') {
        for (const [subKey, subVal] of Object.entries(value)) {
          if (Array.isArray(subVal)) {
            events.add(subKey);
          }
        }
      }
    }
  };

  collectFromGroup(res.data);
  return [...events].sort();
}

function collectSkills(skillsDir) {
  const stat = safeLstat(skillsDir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return [];

  const skills = [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const subDir = path.join(skillsDir, entry.name);
    const subStat = safeLstat(subDir);
    if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue;

    const skillMdStat = safeLstat(path.join(subDir, 'SKILL.md'));
    if (skillMdStat && !skillMdStat.isSymbolicLink() && skillMdStat.isFile()) {
      skills.push(entry.name);
    }
  }
  return skills;
}

function collectCustomAgents(agentsDir) {
  const stat = safeLstat(agentsDir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return { hasCustomAgents: false, files: [] };
  }

  const files = [];
  const visit = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const entryStat = safeLstat(fullPath);
      if (!entryStat || entryStat.isSymbolicLink()) continue;

      if (entryStat.isDirectory()) {
        visit(fullPath, relPath);
      } else if (entryStat.isFile() && AGENT_FILE_EXT_RE.test(entry.name)) {
        files.push(relPath);
      }
    }
  };

  visit(agentsDir, '');
  return {
    hasCustomAgents: files.length > 0,
    files,
  };
}

/**
 * 审计本机已安装 Antigravity 插件的常驻规则 Token、MCP 数量、Hook 事件、Skills 与自定义 Agent 风险。
 * 严格只读、零网络、不读取或返回任何凭据或环境变量值。
 * @param {string} [pluginsDir]
 * @param {{ budgetTokens?: number }} [opts]
 */
export function auditInstalledPlugins(
  pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins'),
  opts = {}
) {
  const resolvedDir = path.resolve(pluginsDir);
  const rawBudget = Number(opts?.budgetTokens);
  const budgetTokens = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.round(rawBudget) : DEFAULT_BUDGET_TOKENS;

  const rootStat = safeLstat(resolvedDir);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      schemaVersion: 1,
      pluginsDir: resolvedDir,
      exists: false,
      plugins: [],
      totals: {
        pluginCount: 0,
        totalRuleFiles: 0,
        totalRuleChars: 0,
        totalRuleTokens: 0,
        budgetTokens,
        budgetPct: 0,
        totalMcpServers: 0,
        totalHookPlugins: 0,
        totalSkills: 0,
        customAgentWarnings: [],
      },
    };
  }

  const dirEntries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const plugins = [];

  for (const entry of dirEntries) {
    const pluginDir = path.join(resolvedDir, entry.name);
    const pluginStat = safeLstat(pluginDir);
    if (!pluginStat || pluginStat.isSymbolicLink() || !pluginStat.isDirectory()) {
      continue;
    }

    const manifestRes = readJsonSafe(path.join(pluginDir, 'plugin.json'));
    const manifest = manifestRes.data;
    const rules = collectRuleMarkdownFiles(path.join(pluginDir, 'rules'));
    const mcpServers = extractMcpServerNames(pluginDir, manifest);
    const hooks = extractHookEvents(pluginDir);
    const skills = collectSkills(path.join(pluginDir, 'skills'));
    const customAgents = collectCustomAgents(path.join(pluginDir, 'agents'));

    plugins.push({
      dirName: entry.name,
      name: typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : entry.name,
      displayName:
        typeof manifest?.displayName === 'string' && manifest.displayName.trim() ? manifest.displayName.trim() : '',
      version: typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '',
      manifestError: manifestRes.error || null,
      rules,
      mcpServers,
      hooks,
      skills,
      customAgents,
    });
  }

  plugins.sort((a, b) => {
    const tokenDiff = b.rules.estimatedTokens - a.rules.estimatedTokens;
    if (tokenDiff !== 0) return tokenDiff;
    return a.dirName.localeCompare(b.dirName);
  });

  const totals = {
    pluginCount: plugins.length,
    totalRuleFiles: 0,
    totalRuleChars: 0,
    totalRuleTokens: 0,
    budgetTokens,
    budgetPct: 0,
    totalMcpServers: 0,
    totalHookPlugins: 0,
    totalSkills: 0,
    customAgentWarnings: [],
  };

  for (const item of plugins) {
    totals.totalRuleFiles += item.rules.files;
    totals.totalRuleChars += item.rules.chars;
    totals.totalRuleTokens += item.rules.estimatedTokens;
    totals.totalMcpServers += item.mcpServers.length;
    if (item.hooks.length > 0) totals.totalHookPlugins += 1;
    totals.totalSkills += item.skills.length;
    if (item.customAgents.hasCustomAgents) {
      totals.customAgentWarnings.push({
        dirName: item.dirName,
        name: item.name,
        files: item.customAgents.files,
      });
    }
  }
  totals.budgetPct = budgetTokens > 0 ? Number((totals.totalRuleTokens / budgetTokens).toFixed(4)) : 0;

  return {
    schemaVersion: 1,
    pluginsDir: resolvedDir,
    exists: true,
    plugins,
    totals,
  };
}

/**
 * 将插件审计报告格式化为简体中文终端可读文本。
 * @param {ReturnType<typeof auditInstalledPlugins>} report
 * @returns {string}
 */
export function formatAuditReport(report) {
  const lines = [];
  const t = report.totals;
  lines.push(`=== Antigravity 插件常驻开销与风险审计 ===`);
  lines.push(`扫描目录: ${report.pluginsDir}`);

  if (!report.exists) {
    lines.push('状态: 目录不存在或不可访问，未发现已安装插件。');
    return lines.join('\n');
  }

  const pctStr = `${(t.budgetPct * 100).toFixed(1)}%`;
  lines.push(
    `总览: 共 ${t.pluginCount} 个插件｜常驻规则 ${t.totalRuleFiles} 份（${t.totalRuleChars} 字符，约 ${t.totalRuleTokens} tokens / 预算 ${t.budgetTokens}，占 ${pctStr}）｜MCP ${t.totalMcpServers} 个｜Hook 插件 ${t.totalHookPlugins} 个｜Skills ${t.totalSkills} 个`
  );

  if (t.customAgentWarnings.length > 0) {
    lines.push('');
    lines.push(`⚠️ 4 倍扣额风险告警：检出 ${t.customAgentWarnings.length} 个插件包含 agents/ 自定义 Agent 定义：`);
    for (const warn of t.customAgentWarnings) {
      lines.push(`  - ${warn.dirName} (${warn.name}): ${warn.files.join(', ')}`);
    }
    lines.push('  建议：迁入 AGENTS.md / skills 并移除 agents/ 目录，避免触发 4 倍额度消耗。');
  } else {
    lines.push('4 倍扣额检查: 安全（未发现 plugins/*/agents/ 自定义 Agent 定义）');
  }

  lines.push('');
  lines.push('插件明细（按常驻规则估算 Token 降序）:');
  if (report.plugins.length === 0) {
    lines.push('  （空目录，暂无已安装插件）');
  } else {
    for (const p of report.plugins) {
      const label = p.displayName ? `${p.dirName} (${p.displayName})` : p.dirName;
      const ver = p.version ? ` v${p.version}` : '';
      const mcpStr = p.mcpServers.length > 0 ? `MCP:${p.mcpServers.length}[${p.mcpServers.join(',')}]` : 'MCP:0';
      const hookStr = p.hooks.length > 0 ? `Hooks:[${p.hooks.join(',')}]` : 'Hooks:0';
      const skillStr = `Skills:${p.skills.length}`;
      const risks = [];
      if (p.customAgents.hasCustomAgents) risks.push('4倍扣额风险');
      if (p.manifestError) risks.push(`清单异常:${p.manifestError}`);
      if (p.rules.truncatedFiles?.length > 0) risks.push('规则超1MB已截断');
      const riskStr = risks.length > 0 ? ` ⚠️ ${risks.join('; ')}` : '';

      lines.push(
        `  - ${label}${ver} | 规则 ${p.rules.estimatedTokens} tok (${p.rules.chars} 字符/${p.rules.files} 份) | ${mcpStr} | ${hookStr} | ${skillStr}${riskStr}`
      );
    }
  }

  const heavyPlugins = report.plugins.filter((p) => p.rules.estimatedTokens > SINGLE_PLUGIN_WARN_TOKENS);
  const overBudgetRatio = t.budgetPct > TOTAL_BUDGET_WARN_PCT;
  if (heavyPlugins.length > 0 || overBudgetRatio) {
    lines.push('');
    lines.push('瘦身建议:');
    if (overBudgetRatio) {
      lines.push(
        `  - 常驻规则总占用约 ${t.totalRuleTokens} tokens（已超过参考预算 ${t.budgetTokens} 的 15%），建议将工具用法与详细工作流下沉到 MCP Schema 或按需 Skills。`
      );
    }
    for (const hp of heavyPlugins) {
      lines.push(
        `  - ${hp.dirName} 常驻规则约 ${hp.rules.estimatedTokens} tokens（>${SINGLE_PLUGIN_WARN_TOKENS}），建议精简 rules/*.md 为核心红线。`
      );
    }
  } else {
    lines.push('');
    lines.push('瘦身评估: 常驻规则开销健康，无需额外裁剪。');
  }

  return lines.join('\n');
}
