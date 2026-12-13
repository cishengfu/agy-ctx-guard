import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BUDGET_TOKENS = 20000;
const MAX_RULE_FILE_BYTES = 1024 * 1024;
const MAX_SCHEMA_FILE_BYTES = 256 * 1024;
const MAX_SKILL_FILE_BYTES = 128 * 1024;
const SINGLE_PLUGIN_WARN_TOKENS = 800;
const TOTAL_BUDGET_WARN_PCT = 0.15;
const COMBINED_BUDGET_WARN_PCT = 0.6;
const EAGER_MCP_TOOLS_WARN = 45;
const MCP_SERVERS_WARN = 10;
const HOOK_PLUGINS_WARN = 8;
const SIDECARS_WARN = 3;
// MCP App 单文件 HTML 面板体积红线：> 250 KB 轻提醒，> 850 KB 预警（防 zod/SDK 虚胖回流）
export const UI_HTML_NOTICE_BYTES = 250 * 1024;
export const UI_HTML_WARN_BYTES = 850 * 1024;
// 宿主自动向每个 Eager MCP 工具追加 toolSummary 参数描述与 server 包装说明（实测约 85 tokens/工具）
export const EAGER_TOOL_HOST_OVERHEAD_TOKENS = 85;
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

function readTextBounded(filePath, maxBytes = MAX_RULE_FILE_BYTES) {
  const stat = safeLstat(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  const truncated = stat.size > maxBytes;
  const readBytes = truncated ? maxBytes : stat.size;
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

function readMarkdownBounded(filePath) {
  return readTextBounded(filePath, MAX_RULE_FILE_BYTES);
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

function extractMcpConfig(pluginDir, manifestData) {
  const names = new Set();
  const serverToolsConfig = new Map();

  const collectFromServersObj = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [key, srvDef] of Object.entries(obj)) {
      if (!key) continue;
      names.add(key);
      if (!serverToolsConfig.has(key)) {
        serverToolsConfig.set(key, {
          hasToolsMap: false,
          eagerTools: new Set(),
          lazyTools: new Set(),
          allConfiguredTools: new Set(),
        });
      }
      const cfg = serverToolsConfig.get(key);
      const toolsObj = srvDef && typeof srvDef === 'object' && !Array.isArray(srvDef) ? srvDef.tools : null;
      if (toolsObj && typeof toolsObj === 'object' && !Array.isArray(toolsObj)) {
        cfg.hasToolsMap = true;
        for (const [toolName, toolMeta] of Object.entries(toolsObj)) {
          if (!toolName) continue;
          cfg.allConfiguredTools.add(toolName);
          if (toolMeta && typeof toolMeta === 'object' && toolMeta.eager === true) {
            cfg.eagerTools.add(toolName);
            cfg.lazyTools.delete(toolName);
          } else if (!cfg.eagerTools.has(toolName)) {
            cfg.lazyTools.add(toolName);
          }
        }
      }
    }
  };

  if (manifestData?.mcpServers) {
    collectFromServersObj(manifestData.mcpServers);
  }
  for (const fileName of ['mcp_config.json', '.mcp.json', 'mcp.json']) {
    const res = readJsonSafe(path.join(pluginDir, fileName));
    if (res.data?.mcpServers) {
      collectFromServersObj(res.data.mcpServers);
    }
  }
  return {
    servers: [...names].sort(),
    serverToolsConfig,
  };
}

function isSafeSingleSegment(name) {
  return typeof name === 'string' && name.length > 0 && !name.includes('/') && !name.includes('\\') && !name.includes('\0') && name !== '.' && name !== '..';
}

function resolveMcpServerCacheDir(mcpCacheDir, dirName, pluginName, serverName) {
  if (!mcpCacheDir) return null;
  const candidates = [];
  if (isSafeSingleSegment(dirName) && isSafeSingleSegment(serverName)) {
    candidates.push(`${dirName}_${serverName}`);
  }
  if (isSafeSingleSegment(pluginName) && pluginName !== dirName && isSafeSingleSegment(serverName)) {
    candidates.push(`${pluginName}_${serverName}`);
  }
  for (const cand of candidates) {
    const full = path.join(mcpCacheDir, cand);
    const stat = safeLstat(full);
    if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
      return full;
    }
  }
  return null;
}

function emptyMcpTools() {
  return {
    total: 0,
    eager: 0,
    lazy: 0,
    estimatedTokens: 0,
    eagerTokens: 0,
    lazyTokens: 0,
    instructionsTokens: 0,
    cacheFound: false,
    tools: [],
  };
}

function collectSingleServerCache(srvCacheDir, srv, srvCfg, defaultEager) {
  let total = 0;
  let eager = 0;
  let lazy = 0;
  let eagerTokens = 0;
  let lazyTokens = 0;
  let instructionsTokens = 0;
  let cacheFound = false;
  const tools = [];

  if (srvCacheDir) {
    cacheFound = true;
    const entries = fs.readdirSync(srvCacheDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    let srvEagerCount = 0;
    let srvLazyCount = 0;
    let srvInstrTokens = 0;

    for (const entry of entries) {
      const fullPath = path.join(srvCacheDir, entry.name);
      const entryStat = safeLstat(fullPath);
      if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) continue;

      if (entry.name.toLowerCase() === 'instructions.md') {
        const loaded = readTextBounded(fullPath, MAX_SCHEMA_FILE_BYTES);
        if (loaded) {
          srvInstrTokens += estimateTokens(loaded.text);
        }
        continue;
      }

      if (/\.json$/i.test(entry.name)) {
        const toolName = entry.name.slice(0, -5);
        const loaded = readTextBounded(fullPath, MAX_SCHEMA_FILE_BYTES);
        if (!loaded) continue;
        const tok = estimateTokens(loaded.text);
        const isEager = srvCfg?.hasToolsMap ? srvCfg.eagerTools.has(toolName) : defaultEager;
        total += 1;
        if (isEager) {
          eager += 1;
          srvEagerCount += 1;
          eagerTokens += tok;
        } else {
          lazy += 1;
          srvLazyCount += 1;
          lazyTokens += tok;
        }
        tools.push({ name: toolName, server: srv, eager: isEager, estimatedTokens: tok });
      }
    }

    if (srvInstrTokens > 0) {
      instructionsTokens += srvInstrTokens;
      if (srvEagerCount > 0 || (defaultEager && !srvCfg?.hasToolsMap) || (defaultEager && srvLazyCount === 0)) {
        eagerTokens += srvInstrTokens;
      } else {
        lazyTokens += srvInstrTokens;
      }
    }
  } else if (srvCfg && srvCfg.allConfiguredTools.size > 0) {
    for (const toolName of [...srvCfg.allConfiguredTools].sort()) {
      const isEager = srvCfg.eagerTools.has(toolName);
      total += 1;
      if (isEager) eager += 1;
      else lazy += 1;
      tools.push({ name: toolName, server: srv, eager: isEager, estimatedTokens: 0 });
    }
  }

  return {
    total,
    eager,
    lazy,
    estimatedTokens: eagerTokens + lazyTokens,
    eagerTokens,
    lazyTokens,
    instructionsTokens,
    cacheFound,
    tools,
  };
}

function collectMcpToolsFromCache(mcpCacheDir, dirName, pluginName, servers, serverToolsConfig) {
  const agg = emptyMcpTools();

  for (const srv of servers) {
    const srvCfg = serverToolsConfig.get(srv);
    const srvCacheDir = resolveMcpServerCacheDir(mcpCacheDir, dirName, pluginName, srv);
    const part = collectSingleServerCache(srvCacheDir, srv, srvCfg, true);
    agg.total += part.total;
    agg.eager += part.eager;
    agg.lazy += part.lazy;
    agg.eagerTokens += part.eagerTokens;
    agg.lazyTokens += part.lazyTokens;
    agg.instructionsTokens += part.instructionsTokens;
    if (part.cacheFound) agg.cacheFound = true;
    agg.tools.push(...part.tools);
  }
  agg.estimatedTokens = agg.eagerTokens + agg.lazyTokens;
  return agg;
}

function auditGlobalMcpConfig(globalMcpConfigPath, activeMcpCacheDir, healthWarnings) {
  const empty = {
    configPath: globalMcpConfigPath || null,
    exists: false,
    error: null,
    servers: [],
    disabledServers: [],
    mcpTools: emptyMcpTools(),
    eagerHostOverheadTokens: 0,
  };
  if (!globalMcpConfigPath) return empty;

  const res = scanAvailable(
    () => readJsonSafe(globalMcpConfigPath, MAX_SCHEMA_FILE_BYTES),
    healthWarnings,
    '无法读取全局 mcp_config.json，全局 MCP 统计已跳过。'
  );
  if (!res || !res.exists) return empty;
  if (res.error || !res.data) {
    if (res.error) healthWarnings.push(`全局 mcp_config.json 读取异常：${res.error}。`);
    return { ...empty, exists: true, error: res.error || null };
  }

  const serversObj = res.data.mcpServers;
  if (!serversObj || typeof serversObj !== 'object' || Array.isArray(serversObj)) {
    return { ...empty, exists: true };
  }

  const enabledServers = [];
  const disabledServers = [];
  const agg = emptyMcpTools();

  for (const [srv, srvDef] of Object.entries(serversObj).sort(([a], [b]) => a.localeCompare(b))) {
    if (!srv) continue;
    const isObj = srvDef && typeof srvDef === 'object' && !Array.isArray(srvDef);
    if (isObj && srvDef.disabled === true) {
      disabledServers.push(srv);
      continue;
    }
    enabledServers.push(srv);

    const cfg = {
      hasToolsMap: false,
      eagerTools: new Set(),
      lazyTools: new Set(),
      allConfiguredTools: new Set(),
    };
    const toolsObj = isObj && srvDef.tools && typeof srvDef.tools === 'object' && !Array.isArray(srvDef.tools)
      ? srvDef.tools
      : null;
    if (toolsObj) {
      cfg.hasToolsMap = true;
      for (const [toolName, toolMeta] of Object.entries(toolsObj)) {
        if (!toolName) continue;
        cfg.allConfiguredTools.add(toolName);
        if (toolMeta && typeof toolMeta === 'object' && toolMeta.eager === true) {
          cfg.eagerTools.add(toolName);
        } else {
          cfg.lazyTools.add(toolName);
        }
      }
    }

    let srvCacheDir = null;
    if (activeMcpCacheDir && isSafeSingleSegment(srv)) {
      const full = path.join(activeMcpCacheDir, srv);
      const st = safeLstat(full);
      if (st && !st.isSymbolicLink() && st.isDirectory()) {
        srvCacheDir = full;
      }
    }

    // 全局 MCP 服务未显式声明 eager 时，Antigravity 默认按 Lazy 按需加载（如 dsh-baton）
    const defaultEager = Boolean(isObj && srvDef.eager === true);
    const part = collectSingleServerCache(srvCacheDir, srv, cfg, defaultEager);
    agg.total += part.total;
    agg.eager += part.eager;
    agg.lazy += part.lazy;
    agg.eagerTokens += part.eagerTokens;
    agg.lazyTokens += part.lazyTokens;
    agg.instructionsTokens += part.instructionsTokens;
    if (part.cacheFound) agg.cacheFound = true;
    agg.tools.push(...part.tools);
  }

  agg.estimatedTokens = agg.eagerTokens + agg.lazyTokens;
  return {
    configPath: globalMcpConfigPath,
    exists: true,
    error: null,
    servers: enabledServers,
    disabledServers,
    mcpTools: agg,
    eagerHostOverheadTokens: agg.eager * EAGER_TOOL_HOST_OVERHEAD_TOKENS,
  };
}

function extractHookDetails(pluginDir) {
  const res = readJsonSafe(path.join(pluginDir, 'hooks.json'));
  if (!res.data) return { events: [], handlerCount: 0 };

  const events = new Set();
  let handlerCount = 0;
  const collectFromGroup = (group) => {
    if (!group || typeof group !== 'object' || Array.isArray(group)) return;
    for (const [key, value] of Object.entries(group)) {
      if (Array.isArray(value)) {
        events.add(key);
        handlerCount += value.filter(Boolean).length;
      } else if (value && typeof value === 'object') {
        for (const [subKey, subVal] of Object.entries(value)) {
          if (Array.isArray(subVal)) {
            events.add(subKey);
            handlerCount += subVal.filter(Boolean).length;
          }
        }
      }
    }
  };

  collectFromGroup(res.data);
  return {
    events: [...events].sort(),
    handlerCount,
  };
}

function extractSkillFrontmatterDescription(markdownText) {
  if (typeof markdownText !== 'string' || !markdownText) return '';
  const fmMatch = markdownText.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) return '';
  const fm = fmMatch[1];
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^description\s*:\s*(.*)$/i);
    if (!m) continue;
    const inlineVal = m[1].trim();
    if (inlineVal && !/^[>|][+-]?$/.test(inlineVal)) {
      return inlineVal.replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
    }
    const blockLines = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (/^[a-zA-Z0-9_-]+\s*:/.test(lines[j])) break;
      blockLines.push(lines[j].trim());
    }
    return blockLines.filter(Boolean).join(' ').trim();
  }
  return '';
}

function collectSkills(skillsDir) {
  const stat = safeLstat(skillsDir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    return { names: [], chars: 0, estimatedTokens: 0 };
  }

  const names = [];
  let chars = 0;
  let estimatedTokens = 0;
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const subDir = path.join(skillsDir, entry.name);
    const subStat = safeLstat(subDir);
    if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue;

    const skillMdPath = path.join(subDir, 'SKILL.md');
    const skillMdStat = safeLstat(skillMdPath);
    if (skillMdStat && !skillMdStat.isSymbolicLink() && skillMdStat.isFile()) {
      names.push(entry.name);
      const loaded = readTextBounded(skillMdPath, MAX_SKILL_FILE_BYTES);
      if (loaded) {
        const desc = extractSkillFrontmatterDescription(loaded.text);
        if (desc) {
          chars += desc.length;
          estimatedTokens += estimateTokens(desc);
        }
      }
    }
  }
  return { names, chars, estimatedTokens };
}

function readHostConfigMeta(hostConfigPath) {
  const disabledSet = new Set();
  const registeredSidecars = new Map();
  if (!hostConfigPath) return { disabledSet, registeredSidecars };
  const res = readJsonSafe(hostConfigPath, MAX_SCHEMA_FILE_BYTES);
  const pluginsCfg = res.data?.plugins;
  if (pluginsCfg && typeof pluginsCfg === 'object' && !Array.isArray(pluginsCfg)) {
    for (const [key, val] of Object.entries(pluginsCfg)) {
      if (val && typeof val === 'object' && val.enabled === false) {
        disabledSet.add(key);
      }
    }
  }
  const sidecarsCfg = res.data?.sidecars;
  if (sidecarsCfg && typeof sidecarsCfg === 'object' && !Array.isArray(sidecarsCfg)) {
    for (const fullKey of Object.keys(sidecarsCfg)) {
      const slashIdx = fullKey.indexOf('/');
      if (slashIdx <= 0 || slashIdx === fullKey.length - 1) continue;
      const plugKey = fullKey.slice(0, slashIdx).trim();
      const scName = fullKey.slice(slashIdx + 1).trim();
      if (!plugKey || !scName) continue;
      if (!registeredSidecars.has(plugKey)) registeredSidecars.set(plugKey, new Set());
      registeredSidecars.get(plugKey).add(scName);
    }
  }
  return { disabledSet, registeredSidecars };
}

function collectSidecars(pluginDir, dirName, pluginName, registeredSidecars) {
  const names = new Set();
  const regSet = new Set();
  if (registeredSidecars) {
    for (const key of [dirName, pluginName]) {
      const s = registeredSidecars.get(key);
      if (s) {
        for (const sc of s) {
          names.add(sc);
          regSet.add(sc);
        }
      }
    }
  }

  const sidecarsDir = path.join(pluginDir, 'sidecars');
  const stat = safeLstat(sidecarsDir);
  if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
    const entries = fs.readdirSync(sidecarsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    let hasRootManifest = false;
    for (const entry of entries) {
      const fullPath = path.join(sidecarsDir, entry.name);
      const entryStat = safeLstat(fullPath);
      if (!entryStat || entryStat.isSymbolicLink()) continue;
      if (entryStat.isDirectory()) {
        names.add(entry.name);
      } else if (entryStat.isFile() && entry.name.toLowerCase() === 'sidecar.json') {
        hasRootManifest = true;
      }
    }
    if (hasRootManifest && names.size === 0) {
      names.add('default');
    }
  }

  const sorted = [...names].sort();
  return {
    count: sorted.length,
    names: sorted,
    registeredCount: regSet.size,
  };
}

function collectUiHtmlPanels(pluginDir) {
  const files = [];

  const recordHtml = (fullPath, relPath) => {
    const st = safeLstat(fullPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    const bytes = st.size;
    const kb = Number((bytes / 1024).toFixed(1));
    const status =
      bytes > UI_HTML_WARN_BYTES ? 'warn' : bytes > UI_HTML_NOTICE_BYTES ? 'notice' : 'ok';
    files.push({ relPath, bytes, kb, status });
  };

  // 1. MCP App 单文件构建产物：ui/*.html（跳过 ui/src 源码模板目录）
  const uiDir = path.join(pluginDir, 'ui');
  const uiStat = safeLstat(uiDir);
  if (uiStat && !uiStat.isSymbolicLink() && uiStat.isDirectory()) {
    const entries = fs.readdirSync(uiDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!/\.html?$/i.test(entry.name)) continue;
      recordHtml(path.join(uiDir, entry.name), `ui/${entry.name}`);
    }
  }

  // 2. Sidecar 单文件前端面板：sidecars/<name>/*.html
  const sidecarsDir = path.join(pluginDir, 'sidecars');
  const scStat = safeLstat(sidecarsDir);
  if (scStat && !scStat.isSymbolicLink() && scStat.isDirectory()) {
    const scEntries = fs.readdirSync(sidecarsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const scEntry of scEntries) {
      const subDir = path.join(sidecarsDir, scEntry.name);
      const subStat = safeLstat(subDir);
      if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
      const subFiles = fs.readdirSync(subDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const f of subFiles) {
        if (!/\.html?$/i.test(f.name)) continue;
        recordHtml(path.join(subDir, f.name), `sidecars/${scEntry.name}/${f.name}`);
      }
    }
  }

  files.sort((a, b) => b.bytes - a.bytes || a.relPath.localeCompare(b.relPath));
  let totalBytes = 0;
  let overNoticeCount = 0;
  let overWarnCount = 0;
  for (const f of files) {
    totalBytes += f.bytes;
    if (f.status === 'warn') overWarnCount += 1;
    else if (f.status === 'notice') overNoticeCount += 1;
  }

  return {
    count: files.length,
    totalBytes,
    maxBytes: files.length > 0 ? files[0].bytes : 0,
    files,
    overNoticeCount,
    overWarnCount,
  };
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

function scanAvailable(read, warnings, notice) {
  try {
    return read();
  } catch (err) {
    if (typeof err?.syscall !== 'string') throw err;
    warnings.push(notice);
    return null;
  }
}

function inspectPlugin(resolvedDir, entry, activeMcpCacheDir, disabledSet, registeredSidecars) {
  const pluginDir = path.join(resolvedDir, entry.name);
  const pluginStat = safeLstat(pluginDir);
  if (!pluginStat || pluginStat.isSymbolicLink() || !pluginStat.isDirectory()) {
    return null;
  }

  const manifestRes = readJsonSafe(path.join(pluginDir, 'plugin.json'));
  const manifest = manifestRes.data;
  const pluginName = typeof manifest?.name === 'string' && manifest.name.trim() ? manifest.name.trim() : entry.name;
  const disabled = Boolean(disabledSet && (disabledSet.has(entry.name) || disabledSet.has(pluginName)));
  const rules = collectRuleMarkdownFiles(path.join(pluginDir, 'rules'));
  const mcpCfg = extractMcpConfig(pluginDir, manifest);
  const mcpTools = collectMcpToolsFromCache(
    activeMcpCacheDir,
    entry.name,
    pluginName,
    mcpCfg.servers,
    mcpCfg.serverToolsConfig
  );
  const hookInfo = extractHookDetails(pluginDir);
  const skillInfo = collectSkills(path.join(pluginDir, 'skills'));
  const customAgents = collectCustomAgents(path.join(pluginDir, 'agents'));
  const sidecars = collectSidecars(pluginDir, entry.name, pluginName, registeredSidecars);
  const uiPanels = collectUiHtmlPanels(pluginDir);
  const alwaysOnTokens = rules.estimatedTokens + mcpTools.eagerTokens + skillInfo.estimatedTokens;
  const eagerHostOverheadTokens = mcpTools.eager * EAGER_TOOL_HOST_OVERHEAD_TOKENS;

  return {
    dirName: entry.name,
    name: pluginName,
    displayName:
      typeof manifest?.displayName === 'string' && manifest.displayName.trim() ? manifest.displayName.trim() : '',
    version: typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '',
    disabled,
    manifestError: manifestRes.error || null,
    rules,
    mcpServers: mcpCfg.servers,
    mcpTools,
    hooks: hookInfo.events,
    hookHandlers: hookInfo.handlerCount,
    skills: skillInfo.names,
    skillDetails: {
      count: skillInfo.names.length,
      chars: skillInfo.chars,
      estimatedTokens: skillInfo.estimatedTokens,
    },
    customAgents,
    sidecars,
    uiPanels,
    alwaysOnTokens,
    eagerHostOverheadTokens,
  };
}

/**
 * 审计本机已安装 Antigravity 插件的常驻规则 Token、MCP 工具数量与 Schema 开销、全局 MCP、Skills 描述、Hook、Sidecar 与单文件 HTML 面板体积。
 * 严格只读、零网络、不读取或返回任何凭据或环境变量值。
 * @param {string} [pluginsDir]
 * @param {{ budgetTokens?: number, mcpCacheDir?: string | null, hostConfigPath?: string | null, globalMcpConfigPath?: string | null }} [opts]
 */
export function auditInstalledPlugins(
  pluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins'),
  opts = {}
) {
  const defaultPluginsDir = path.resolve(path.join(os.homedir(), '.gemini', 'config', 'plugins'));
  const resolvedDir = path.resolve(pluginsDir);
  const isDefaultPluginsDir =
    process.platform === 'win32'
      ? resolvedDir.toLowerCase() === defaultPluginsDir.toLowerCase()
      : resolvedDir === defaultPluginsDir;
  const rawBudget = Number(opts?.budgetTokens);
  const budgetTokens = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.round(rawBudget) : DEFAULT_BUDGET_TOKENS;

  let resolvedMcpCacheDir = null;
  if (Object.hasOwn(opts || {}, 'mcpCacheDir')) {
    if (typeof opts.mcpCacheDir === 'string' && opts.mcpCacheDir.trim()) {
      resolvedMcpCacheDir = path.resolve(opts.mcpCacheDir.trim());
    }
  } else {
    resolvedMcpCacheDir = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp');
  }

  let resolvedHostConfigPath = null;
  if (Object.hasOwn(opts || {}, 'hostConfigPath')) {
    if (typeof opts.hostConfigPath === 'string' && opts.hostConfigPath.trim()) {
      resolvedHostConfigPath = path.resolve(opts.hostConfigPath.trim());
    }
  } else if (isDefaultPluginsDir) {
    resolvedHostConfigPath = path.join(os.homedir(), '.gemini', 'config', 'config.json');
  }

  let resolvedGlobalMcpConfigPath = null;
  if (Object.hasOwn(opts || {}, 'globalMcpConfigPath')) {
    if (typeof opts.globalMcpConfigPath === 'string' && opts.globalMcpConfigPath.trim()) {
      resolvedGlobalMcpConfigPath = path.resolve(opts.globalMcpConfigPath.trim());
    }
  } else if (isDefaultPluginsDir) {
    resolvedGlobalMcpConfigPath = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
  }

  const { disabledSet, registeredSidecars } = readHostConfigMeta(resolvedHostConfigPath);
  const healthWarnings = [];
  const cacheDirStat = resolvedMcpCacheDir
    ? scanAvailable(() => safeLstat(resolvedMcpCacheDir), healthWarnings, '无法读取 MCP 缓存目录，Schema 开销未计入。')
    : null;
  const activeMcpCacheDir =
    cacheDirStat && !cacheDirStat.isSymbolicLink() && cacheDirStat.isDirectory() ? resolvedMcpCacheDir : null;

  const globalMcp = auditGlobalMcpConfig(resolvedGlobalMcpConfigPath, activeMcpCacheDir, healthWarnings);

  const dirEntries = scanAvailable(() => {
    const root = safeLstat(resolvedDir);
    if (!root || root.isSymbolicLink() || !root.isDirectory()) return null;
    return fs.readdirSync(resolvedDir, { withFileTypes: true });
  }, healthWarnings, '无法读取插件目录，本次未取得插件统计。');
  const plugins = [];
  for (const entry of dirEntries ?? []) {
    const plugin = scanAvailable(
      () => inspectPlugin(resolvedDir, entry, activeMcpCacheDir, disabledSet, registeredSidecars),
      healthWarnings,
      `插件 ${entry.name} 部分文件暂不可读，本次统计已跳过该插件。`
    );
    if (plugin) plugins.push(plugin);
  }

  plugins.sort((a, b) => {
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    const realDiff = b.alwaysOnTokens + b.eagerHostOverheadTokens - (a.alwaysOnTokens + a.eagerHostOverheadTokens);
    if (realDiff !== 0) return realDiff;
    const tokenDiff = b.rules.estimatedTokens - a.rules.estimatedTokens;
    if (tokenDiff !== 0) return tokenDiff;
    return a.dirName.localeCompare(b.dirName);
  });

  const totals = {
    pluginCount: plugins.length,
    enabledPluginCount: 0,
    disabledPluginCount: 0,
    totalRuleFiles: 0,
    totalRuleChars: 0,
    totalRuleTokens: 0,
    budgetTokens,
    budgetPct: 0,
    totalMcpServers: 0,
    totalMcpTools: 0,
    totalEagerMcpTools: 0,
    totalLazyMcpTools: 0,
    totalMcpSchemaTokens: 0,
    totalEagerMcpTokens: 0,
    totalLazyMcpTokens: 0,
    totalEagerHostOverheadTokens: 0,
    globalMcpServers: globalMcp.servers.length,
    globalMcpTools: globalMcp.mcpTools.total,
    globalEagerMcpTools: globalMcp.mcpTools.eager,
    globalLazyMcpTools: globalMcp.mcpTools.lazy,
    globalEagerMcpTokens: globalMcp.mcpTools.eagerTokens,
    globalLazyMcpTokens: globalMcp.mcpTools.lazyTokens,
    totalSkillDescChars: 0,
    totalSkillDescTokens: 0,
    totalCombinedAlwaysOnTokens: 0,
    estimatedRealAlwaysOnTokens: 0,
    combinedBudgetPct: 0,
    realBudgetPct: 0,
    totalHookPlugins: 0,
    totalHookHandlers: 0,
    totalSkills: 0,
    totalSidecarPlugins: 0,
    totalSidecars: 0,
    totalUiPanels: 0,
    totalUiPanelBytes: 0,
    uiPanelNoticeCount: 0,
    uiPanelWarnCount: 0,
    mcpCacheAvailable: Boolean(activeMcpCacheDir),
    customAgentWarnings: [],
  };

  for (const item of plugins) {
    if (item.disabled) {
      totals.disabledPluginCount += 1;
      continue;
    }
    totals.enabledPluginCount += 1;
    totals.totalRuleFiles += item.rules.files;
    totals.totalRuleChars += item.rules.chars;
    totals.totalRuleTokens += item.rules.estimatedTokens;
    totals.totalMcpServers += item.mcpServers.length;
    totals.totalMcpTools += item.mcpTools.total;
    totals.totalEagerMcpTools += item.mcpTools.eager;
    totals.totalLazyMcpTools += item.mcpTools.lazy;
    totals.totalMcpSchemaTokens += item.mcpTools.estimatedTokens;
    totals.totalEagerMcpTokens += item.mcpTools.eagerTokens;
    totals.totalLazyMcpTokens += item.mcpTools.lazyTokens;
    totals.totalEagerHostOverheadTokens += item.eagerHostOverheadTokens;
    totals.totalSkillDescChars += item.skillDetails.chars;
    totals.totalSkillDescTokens += item.skillDetails.estimatedTokens;
    totals.totalCombinedAlwaysOnTokens += item.alwaysOnTokens;
    if (item.hooks.length > 0) totals.totalHookPlugins += 1;
    totals.totalHookHandlers += item.hookHandlers;
    totals.totalSkills += item.skills.length;
    if (item.sidecars.count > 0) {
      totals.totalSidecarPlugins += 1;
      totals.totalSidecars += item.sidecars.count;
    }
    if (item.uiPanels.count > 0) {
      totals.totalUiPanels += item.uiPanels.count;
      totals.totalUiPanelBytes += item.uiPanels.totalBytes;
      totals.uiPanelNoticeCount += item.uiPanels.overNoticeCount;
      totals.uiPanelWarnCount += item.uiPanels.overWarnCount;
    }
    if (item.customAgents.hasCustomAgents) {
      totals.customAgentWarnings.push({
        dirName: item.dirName,
        name: item.name,
        files: item.customAgents.files,
      });
    }
  }

  // 合并全局 mcp_config.json（如 dsh-baton）的活跃服务与工具统计
  totals.totalMcpServers += globalMcp.servers.length;
  totals.totalMcpTools += globalMcp.mcpTools.total;
  totals.totalEagerMcpTools += globalMcp.mcpTools.eager;
  totals.totalLazyMcpTools += globalMcp.mcpTools.lazy;
  totals.totalMcpSchemaTokens += globalMcp.mcpTools.estimatedTokens;
  totals.totalEagerMcpTokens += globalMcp.mcpTools.eagerTokens;
  totals.totalLazyMcpTokens += globalMcp.mcpTools.lazyTokens;
  totals.totalEagerHostOverheadTokens += globalMcp.eagerHostOverheadTokens;
  totals.totalCombinedAlwaysOnTokens += globalMcp.mcpTools.eagerTokens;

  totals.estimatedRealAlwaysOnTokens = totals.totalCombinedAlwaysOnTokens + totals.totalEagerHostOverheadTokens;
  totals.budgetPct = budgetTokens > 0 ? Number((totals.totalRuleTokens / budgetTokens).toFixed(4)) : 0;
  totals.combinedBudgetPct =
    budgetTokens > 0 ? Number((totals.totalCombinedAlwaysOnTokens / budgetTokens).toFixed(4)) : 0;
  totals.realBudgetPct =
    budgetTokens > 0 ? Number((totals.estimatedRealAlwaysOnTokens / budgetTokens).toFixed(4)) : 0;

  if (totals.budgetPct > TOTAL_BUDGET_WARN_PCT) {
    healthWarnings.push(
      `常驻规则总占用约 ${totals.totalRuleTokens} tokens（已超过参考预算 ${totals.budgetTokens} 的 15%），建议将工具用法与详细工作流下沉到 MCP Schema 或按需 Skills。`
    );
  }
  for (const hp of plugins) {
    if (!hp.disabled && hp.rules.estimatedTokens > SINGLE_PLUGIN_WARN_TOKENS) {
      healthWarnings.push(
        `${hp.dirName} 常驻规则约 ${hp.rules.estimatedTokens} tokens（>${SINGLE_PLUGIN_WARN_TOKENS}），建议精简 rules/*.md 为核心红线。`
      );
    }
    if (!hp.disabled && hp.uiPanels?.files?.length > 0) {
      for (const panel of hp.uiPanels.files) {
        if (panel.status === 'warn') {
          healthWarnings.push(
            `[面板红线预警] ${hp.dirName}/${panel.relPath} 体积 ${panel.kb} KB（超过 850 KB 红线），疑似打入 zod 或重型 SDK，建议改用零依赖轻量桥接瘦身。`
          );
        } else if (panel.status === 'notice') {
          healthWarnings.push(
            `[面板体积轻提醒] ${hp.dirName}/${panel.relPath} 体积 ${panel.kb} KB（超过 250 KB 建议值），建议排查冗余前端依赖。`
          );
        }
      }
    }
  }
  if (totals.realBudgetPct > COMBINED_BUDGET_WARN_PCT) {
    healthWarnings.push(
      `插件综合常驻估算约 ${totals.estimatedRealAlwaysOnTokens} tokens（规则 ${totals.totalRuleTokens} + Eager MCP ${totals.totalEagerMcpTokens} + Skills描述 ${totals.totalSkillDescTokens} + 宿主包装约 ${totals.totalEagerHostOverheadTokens}，已超过参考预算 ${totals.budgetTokens} 的 60%），建议将低频工具从 eager:true 转为懒加载或按需开关不常用插件。`
    );
  }
  if (totals.totalEagerMcpTools > EAGER_MCP_TOOLS_WARN) {
    healthWarnings.push(
      `Eager 常驻 MCP 工具已达 ${totals.totalEagerMcpTools} 个（建议 ≤ ${EAGER_MCP_TOOLS_WARN} 个），建议把低频工具改为按需懒加载或合并接口。`
    );
  }
  if (totals.totalMcpServers > MCP_SERVERS_WARN) {
    healthWarnings.push(
      `已挂载 ${totals.totalMcpServers} 个常驻 MCP 服务（建议 ≤ ${MCP_SERVERS_WARN} 个），建议优先以纯 Skill 壳子扩展新能力。`
    );
  }
  if (totals.totalHookPlugins > HOOK_PLUGINS_WARN) {
    healthWarnings.push(
      `Hook 插件已达 ${totals.totalHookPlugins} 个（建议 ≤ ${HOOK_PLUGINS_WARN} 个），注意防范每轮前后脚本累积拖慢响应。`
    );
  }
  if (totals.totalSidecars > SIDECARS_WARN) {
    healthWarnings.push(
      `常驻 Sidecar 后台进程已达 ${totals.totalSidecars} 个（建议 ≤ ${SIDECARS_WARN} 个），虽不占对话 Token，但会持续占用后台内存与端口，建议按需启停。`
    );
  }

  return {
    schemaVersion: 1,
    pluginsDir: resolvedDir,
    exists: dirEntries !== null,
    plugins,
    globalMcp,
    healthWarnings,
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
  lines.push(`=== Antigravity 插件常驻开销与健康审计 ===`);
  lines.push(`扫描目录: ${report.pluginsDir}`);

  if (!report.exists) {
    lines.push('状态: 目录不存在或不可访问，未发现已安装插件。');
    return lines.join('\n');
  }

  const rulePctStr = `${(t.budgetPct * 100).toFixed(1)}%`;
  const realTok = t.estimatedRealAlwaysOnTokens ?? t.totalCombinedAlwaysOnTokens;
  const realPctStr = `${((t.realBudgetPct ?? t.combinedBudgetPct) * 100).toFixed(1)}%`;
  const hostTaxStr =
    t.totalEagerHostOverheadTokens > 0 ? ` + Eager宿主包装约 ${t.totalEagerHostOverheadTokens} tok` : '';
  const disabledSummary = t.disabledPluginCount > 0 ? `（含 ${t.disabledPluginCount} 个已禁用，未计入常驻）` : '';
  const mcpToolSummary =
    t.totalLazyMcpTools > 0
      ? `${t.totalEagerMcpTools} 常驻 + ${t.totalLazyMcpTools} 懒`
      : `${t.totalEagerMcpTools} 常驻`;
  const mcpTokenSummary =
    t.totalEagerMcpTokens > 0 || t.totalLazyMcpTokens > 0
      ? `（约 ${t.totalEagerMcpTokens} 常驻 tok` +
        (t.totalLazyMcpTokens > 0 ? ` / ${t.totalLazyMcpTokens} 懒加载 tok` : '') +
        `）`
      : '';
  const skillSummary =
    t.totalSkillDescTokens > 0
      ? `Skills ${t.totalSkills} 个（描述约 ${t.totalSkillDescTokens} tok）`
      : `Skills ${t.totalSkills} 个`;
  const sidecarSummary =
    t.totalSidecars > 0 ? `｜Sidecar ${t.totalSidecarPlugins} 插件/${t.totalSidecars} 常驻进程` : '';
  const uiPanelSummary =
    t.totalUiPanels > 0
      ? `｜HTML面板 ${t.totalUiPanels} 个（合计 ${(t.totalUiPanelBytes / 1024).toFixed(1)} KB${
          t.uiPanelWarnCount > 0
            ? `，${t.uiPanelWarnCount} 超850KB红线`
            : t.uiPanelNoticeCount > 0
              ? `，${t.uiPanelNoticeCount} 超250KB提醒`
              : ''
        }）`
      : '';
  lines.push(
    `总览: 共 ${t.pluginCount} 个插件${disabledSummary}｜常驻规则 ${t.totalRuleFiles} 份（${t.totalRuleChars} 字符，约 ${t.totalRuleTokens} tokens，占 ${rulePctStr}）｜MCP ${t.totalMcpServers} 服务 / ${mcpToolSummary}工具${mcpTokenSummary}｜${skillSummary}｜综合常驻约 ${realTok} tokens（纯内容 ${t.totalCombinedAlwaysOnTokens} tok${hostTaxStr}，占预算 ${t.budgetTokens} 的 ${realPctStr}）｜Hook 插件 ${t.totalHookPlugins} 个（${t.totalHookHandlers} 挂载）${sidecarSummary}${uiPanelSummary}`
  );

  if (report.globalMcp && (report.globalMcp.servers.length > 0 || report.globalMcp.disabledServers.length > 0)) {
    const gm = report.globalMcp;
    const gmTools = gm.mcpTools || {};
    const gmToolDesc =
      gmTools.total > 0
        ? `${gmTools.eager} 常驻 / ${gmTools.lazy} 懒（${gmTools.eagerTokens} 常驻 tok / ${gmTools.lazyTokens} 懒加载 tok）`
        : '无缓存工具统计';
    const gmDisabled = gm.disabledServers.length > 0 ? `；已禁用 [${gm.disabledServers.join(', ')}]` : '';
    lines.push(
      `全局 MCP（${gm.configPath}）: 启用 ${gm.servers.length} 服务 [${gm.servers.join(', ')}]｜工具 ${gmToolDesc}${gmDisabled}`
    );
  }

  const sidecarPlugins = (report.plugins || []).filter((p) => !p.disabled && p.sidecars?.count > 0);
  if (sidecarPlugins.length > 0) {
    lines.push(
      `常驻 Sidecar 进程: 共 ${t.totalSidecarPlugins} 个插件 / ${t.totalSidecars} 个常驻进程（${sidecarPlugins.map((p) => `${p.dirName}[${p.sidecars.names.join(',')}]`).join('；')}）— 零对话 Token，但持续占用后台内存与端口`
    );
  }

  if (t.customAgentWarnings.length > 0) {
    lines.push(
      `自定义 Agent: 检出 ${t.customAgentWarnings.length} 个插件包含 agents/ 定义（${t.customAgentWarnings.map((w) => `${w.dirName}: ${w.files.join(', ')}`).join('；')}）`
    );
  }

  lines.push('');
  lines.push('插件明细（按综合常驻估算 Token 降序）:');
  if (report.plugins.length === 0) {
    lines.push('  （空目录，暂无已安装插件）');
  } else {
    for (const p of report.plugins) {
      const label = p.displayName ? `${p.dirName} (${p.displayName})` : p.dirName;
      const ver = p.version ? ` v${p.version}` : '';
      let mcpStr = 'MCP:0';
      if (p.mcpServers.length > 0) {
        const toolDetail =
          p.mcpTools.total > 0
            ? `(${p.mcpTools.eager}常驻${p.mcpTools.lazy > 0 ? `/${p.mcpTools.lazy}懒` : ''}, ${p.mcpTools.eagerTokens} tok)`
            : '';
        mcpStr = `MCP:${p.mcpServers.length}[${p.mcpServers.join(',')}]${toolDetail}`;
      }
      const hookStr =
        p.hooks.length > 0 ? `Hooks:[${p.hooks.join(',')}](${p.hookHandlers}挂载)` : 'Hooks:0';
      const skillTok = p.skillDetails?.estimatedTokens || 0;
      const skillStr =
        p.skills.length > 0 && skillTok > 0 ? `Skills:${p.skills.length}(${skillTok} tok)` : `Skills:${p.skills.length}`;
      const sidecarStr = p.sidecars?.count > 0 ? ` | Sidecars:${p.sidecars.count}[${p.sidecars.names.join(',')}]` : '';
      const uiStr =
        p.uiPanels?.count > 0
          ? ` | UI:${p.uiPanels.files.map((f) => `${f.relPath}(${f.kb}KB)`).join(',')}`
          : '';
      const agentStr = p.customAgents.hasCustomAgents ? ` | Agents:${p.customAgents.files.length}` : '';
      const disabledStr = p.disabled ? ' [已禁用]' : '';
      const hostTaxItem = p.eagerHostOverheadTokens > 0 ? `+${p.eagerHostOverheadTokens}宿` : '';
      const risks = [];
      if (p.manifestError) risks.push(`清单异常:${p.manifestError}`);
      if (p.rules.truncatedFiles?.length > 0) risks.push('规则超1MB已截断');
      if (p.uiPanels?.overWarnCount > 0) risks.push('面板超850KB红线');
      else if (p.uiPanels?.overNoticeCount > 0) risks.push('面板超250KB提醒');
      const riskStr = risks.length > 0 ? ` ⚠️ ${risks.join('; ')}` : '';

      lines.push(
        `  - ${label}${ver}${disabledStr} | 综合常驻 ${p.alwaysOnTokens}${hostTaxItem} tok | 规则 ${p.rules.estimatedTokens} tok (${p.rules.chars} 字符/${p.rules.files} 份) | ${mcpStr} | ${hookStr} | ${skillStr}${sidecarStr}${uiStr}${agentStr}${riskStr}`
      );
    }
  }

  const warnings = report.healthWarnings || [];
  if (warnings.length > 0) {
    lines.push('');
    lines.push('瘦身建议:');
    for (const w of warnings) {
      lines.push(`  - ${w}`);
    }
  } else {
    lines.push('');
    lines.push('瘦身评估: 常驻规则、MCP 工具与 Hook 开销均在健康区间，无需额外裁剪。');
  }

  return lines.join('\n');
}
