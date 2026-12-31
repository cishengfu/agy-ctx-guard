import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from './mcp-bridge.js';

const app = new App({ name: 'agy-ctx-guard', version: '1.1.1' }, {});

const LEVEL_INFO = {
  green: { label: '绿灯安全', cls: 'ok' },
  yellow: { label: '黄灯过半', cls: 'warn' },
  orange: { label: '橙灯收口', cls: 'warn' },
  red: { label: '红灯告警', cls: 'danger' },
};

const INBOX_CATEGORY_INFO = {
  lock: { label: '锁冲突', cls: 'danger' },
  approval: { label: '待审批', cls: 'danger' },
  question: { label: '待回答', cls: 'warn' },
  stalled: { label: '疑似停滞', cls: 'warn' },
  running: { label: '运行中', cls: 'sentinel' },
};

const VERDICT_TONE = {
  verified: 'ok',
  unverified_after_edit: 'warn',
  unverified: 'warn',
  failed: 'danger',
  no_commands: '',
};

const ICONS = {
  radar:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12l5-5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg>',
  refresh:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
  eye:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
  check:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>',
  copy:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
};

const state = {
  tab: 'watermark',
  loading: true,
  refreshing: false,
  privacyMask: false,
  snapshot: null,
  error: '',
  configDraft: null,
  configDirty: false,
  configSaving: false,
  configError: '',
  selectedCid: '',
  selectedWatermarkCid: '',
  lastAuditAt: 0,
  receiptWorkspace: '',
  receiptLoading: false,
  receiptError: '',
  receipt: null,
  manualCopyMarkdown: '',
  toast: '',
  toastTimer: null,
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTokens(n) {
  const num = Math.max(0, Number(n) || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
  return String(Math.round(num));
}

function formatAge(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s}s 前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m 前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h 前`;
  return `${Math.floor(h / 24)}d 前`;
}

function formatLocalTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    state.toast = '';
    render();
  }, 2400);
  render();
}

function initConfigDraft(cfg) {
  if (!cfg) return;
  state.configDraft = {
    deliveryMode: cfg.deliveryMode === 'hybrid' ? 'hybrid' : 'ai',
    comfortCap: Number(cfg.comfortCap) || 400000,
    stalledMinutes: Number(cfg.stalledMinutes) || 5,
    redAiIntervalTurns: Number(cfg.redAiIntervalTurns) || 2,
    yellowPct: Number(((Number(cfg.thresholds?.yellow) || 0.6) * 100).toFixed(2)),
    orangePct: Number(((Number(cfg.thresholds?.orange) || 0.75) * 100).toFixed(2)),
    redPct: Number(((Number(cfg.thresholds?.red) || 0.9) * 100).toFixed(2)),
    enableAiNotice: cfg.enableAiNotice !== false,
    enableUserBanner: cfg.enableUserBanner !== false,
    enableCompactReliefBanner: cfg.enableCompactReliefBanner !== false,
  };
  state.configDirty = false;
  state.configError = '';
}

let receiptRevision = 0;

function resetReceipt() {
  receiptRevision++;
  state.receipt = null;
  state.manualCopyMarkdown = '';
  state.receiptError = '';
  state.receiptLoading = false;
}

function selectReceiptSession(cid, ws) {
  state.selectedCid = cid;
  state.receiptWorkspace = ws;
  resetReceipt();
}

function applySnapshot(data, fromOpen = false) {
  if (!data || typeof data !== 'object') return;
  const prev = state.snapshot && typeof state.snapshot === 'object' ? state.snapshot : {};
  const merged = {
    ...prev,
    ...data,
    inbox: data.inbox !== undefined ? data.inbox : prev.inbox,
    audit: data.audit !== undefined ? data.audit : prev.audit,
  };
  state.snapshot = merged;
  if (data.audit !== undefined) {
    state.lastAuditAt = Date.now();
  }
  state.loading = false;
  state.error = '';

  if (fromOpen && typeof data.initialTab === 'string') {
    state.tab = data.initialTab;
  }
  if (!state.configDirty && merged.config) {
    initConfigDraft(merged.config);
  }

  const sessions = merged.inbox?.activeSessions || [];
  const cid = (fromOpen && data.initialConversationId) || state.selectedCid ||
    sessions[0]?.conversationId || merged.latestStatus?.conversationId || '';
  if (cid !== state.selectedCid || (!prev.inbox && data.inbox && !state.receiptWorkspace)) {
    const matched = sessions.find((s) => s.conversationId === cid);
    selectReceiptSession(cid, matched?.workspacePath || '');
  }
}

async function callServerTool(name, args = {}) {
  return app.callServerTool({ name, arguments: args });
}

async function refreshSnapshot(silent = false, opts = {}) {
  if (state.refreshing) return;
  if (!silent) {
    state.refreshing = true;
    render();
  }
  const activeTab = typeof opts.tab === 'string' ? opts.tab : state.tab;
  const isManual = !silent;
  const reqArgs = {
    tab: activeTab,
    includeInbox: typeof opts.includeInbox === 'boolean' ? opts.includeInbox : (isManual || activeTab === 'inbox'),
    includeAudit: typeof opts.includeAudit === 'boolean' ? opts.includeAudit : (isManual || activeTab === 'audit'),
    forceAuditRefresh: typeof opts.forceAuditRefresh === 'boolean' ? opts.forceAuditRefresh : isManual,
    ...(state.selectedWatermarkCid ? { conversationId: state.selectedWatermarkCid } : {}),
  };
  try {
    const res = await callServerTool('sentinel_ui_snapshot', reqArgs);
    if (res?.isError) {
      state.error = res.content?.[0]?.text || '刷新快照失败';
    } else if (res?.structuredContent) {
      applySnapshot(res.structuredContent, false);
    }
  } catch (err) {
    if (!silent) {
      state.error = err?.message || '无法连接哈基哨兵后台服务';
    }
  } finally {
    state.refreshing = false;
    state.loading = false;
    render();
  }
}

async function generateReceipt() {
  resetReceipt();
  if (!state.selectedCid) {
    state.receiptError = '请先选择或填写一个会话 ID。';
    render();
    return;
  }
  const revision = receiptRevision;
  state.receiptLoading = true;
  render();
  try {
    const res = await callServerTool('sentinel_ui_receipt', {
      conversationId: state.selectedCid.trim(),
      workspacePath: state.receiptWorkspace.trim() || undefined,
    });
    if (revision !== receiptRevision) return;
    if (res?.isError) {
      state.receiptError = res.content?.[0]?.text || '生成回执失败';
    } else {
      state.receipt = res?.structuredContent || null;
    }
  } catch (err) {
    if (revision === receiptRevision) state.receiptError = err?.message || '请求交付回执失败';
  } finally {
    if (revision === receiptRevision) {
      state.receiptLoading = false;
      render();
    }
  }
}

async function saveConfigForm() {
  const d = state.configDraft;
  if (!d) return;
  state.configSaving = true;
  state.configError = '';
  render();

  const patch = {
    deliveryMode: d.deliveryMode,
    comfortCap: Number(d.comfortCap),
    stalledMinutes: Number(d.stalledMinutes),
    redAiIntervalTurns: Number(d.redAiIntervalTurns),
    thresholds: {
      yellow: Number(d.yellowPct) / 100,
      orange: Number(d.orangePct) / 100,
      red: Number(d.redPct) / 100,
    },
    enableAiNotice: Boolean(d.enableAiNotice),
    enableUserBanner: Boolean(d.enableUserBanner),
    enableCompactReliefBanner: Boolean(d.enableCompactReliefBanner),
  };

  try {
    const res = await callServerTool('sentinel_ui_config_save', { patch });
    if (res?.isError) {
      state.configError = res.content?.[0]?.text || '保存配置失败，请检查参数范围。';
    } else {
      const editedWhileSaving = state.configDraft !== d;
      state.configDirty = editedWhileSaving;
      if (res?.structuredContent) applySnapshot(res.structuredContent, false);
      showToast(editedWhileSaving ? '已保存上一次提交，新修改仍待保存' : '配置已原子保存');
    }
  } catch (err) {
    state.configError = err?.message || '保存配置请求失败';
  } finally {
    state.configSaving = false;
    render();
  }
}

function renderTopbar() {
  const snap = state.snapshot;
  const ver = snap?.version || '1.1.1';
  const latest = snap?.latestStatus;
  const metaText = latest
    ? `${latest.model || 'unknown'} · ${formatTokens(latest.currentTokens)} (${Math.round((latest.comfortPct || 0) * 100)}%)`
    : snap?.dataDir
      ? `配置：${snap.dataDir}`
      : '本地运行时控制面';

  return `
    <header class="header">
      <div class="brand-wrap">
        <div class="brand-icon">${ICONS.radar}</div>
        <div class="brand">
          <div class="brand-title-row">
            <h1 class="brand-title">哈基哨兵 · AGY Sentinel</h1>
            <span class="pill sentinel t-num">v${esc(ver)}</span>
          </div>
          <div class="brand-sub-row">
            <span class="brand-sub">水位预警、只读 SQLite 哨戒与客观交付回执</span>
            <span class="brand-meta-sep" aria-hidden="true">·</span>
            <span class="brand-meta maskable t-num" title="${esc(metaText)}">${esc(metaText)}</span>
          </div>
        </div>
      </div>
      <div class="header-actions">
        <button class="btn btn-sm ${state.privacyMask ? 'btn-active' : ''}" data-action="toggle-mask" title="录屏时模糊路径与命令细节">
          ${ICONS.eye}
          <span>${state.privacyMask ? '隐私已遮罩' : '隐私遮罩'}</span>
        </button>
        <button class="btn btn-sm" data-action="refresh" ${state.refreshing ? 'disabled' : ''}>
          ${ICONS.refresh}
          <span>${state.refreshing ? '巡检中' : '刷新'}</span>
        </button>
      </div>
    </header>
  `;
}

function renderTabs() {
  const snap = state.snapshot;
  const stats = snap?.inbox?.stats || {};
  const attentionCount = (stats.lockCount || 0) + (stats.approvalCount || 0) + (stats.questionCount || 0) + (stats.stalledCount || 0);
  const latestPct = snap?.latestStatus ? `${Math.round((snap.latestStatus.comfortPct || 0) * 100)}%` : '-';
  const latestLevel = snap?.latestStatus?.level || 'green';
  const manifestErrorCount = (snap?.audit?.plugins || []).filter((p) => p.manifestError).length;
  const auditIssues = (snap?.audit?.healthWarnings?.length || 0) + manifestErrorCount;

  const tabs = [
    {
      id: 'watermark',
      label: '水位与配置',
      badge: latestPct,
      badgeCls: latestLevel === 'red' ? 'danger' : latestLevel === 'yellow' || latestLevel === 'orange' ? 'warn' : '',
    },
    {
      id: 'inbox',
      label: '哨戒收件箱',
      badge: attentionCount > 0 ? String(attentionCount) : String(stats.runningCount || 0),
      badgeCls: attentionCount > 0 ? 'danger' : '',
    },
    {
      id: 'receipt',
      label: '交付回执',
      badge: state.receipt ? state.receipt.verdict : 'V1',
      badgeCls: state.receipt?.verdict === 'failed' ? 'danger' : state.receipt?.verdict?.startsWith('unverified') ? 'warn' : '',
    },
    {
      id: 'audit',
      label: '插件审计',
      badge: auditIssues > 0 ? `${auditIssues} 提示` : String(snap?.audit?.totals?.pluginCount ?? '-'),
      badgeCls: manifestErrorCount > 0 ? 'danger' : auditIssues > 0 ? 'warn' : '',
    },
  ];

  return `
    <nav class="tabs" role="tablist" aria-label="哈基哨兵功能视图">
      ${tabs
        .map(
          (t) => `
          <button
            class="tab-btn ${state.tab === t.id ? 'active' : ''}"
            role="tab"
            aria-selected="${state.tab === t.id ? 'true' : 'false'}"
            data-tab="${t.id}"
          >
            <span>${esc(t.label)}</span>
            <span class="tab-badge ${t.badgeCls}">${esc(t.badge)}</span>
          </button>`
        )
        .join('')}
    </nav>
  `;
}

function renderInboxTab() {
  const snap = state.snapshot;
  const inboxReport = snap?.inbox;
  const stats = inboxReport?.stats || {};
  const items = inboxReport?.inbox || [];
  const sessions = inboxReport?.activeSessions || [];

  return `
    <div class="panel-enter">
      ${
        !inboxReport?.sqliteAvailable
          ? '<div class="banner warn"><span>当前 Node 运行时不支持 <code>node:sqlite</code>，只读多会话监控已自动降级，水位与回执仍可正常使用。</span></div>'
          : ''
      }
      ${
        inboxReport?.safeMode?.active
          ? `<div class="banner danger"><span><strong>合约漂移安全模式已激活</strong>：${esc(inboxReport.safeMode.reason)}（连续异常已自动降级为只读保护）。</span></div>`
          : ''
      }

      <div class="stats-row">
        <div class="stat-tile">
          <span class="stat-label">运行中会话</span>
          <span class="stat-value t-num">${stats.runningCount || 0}</span>
          <span class="stat-hint">子代理 ${stats.subagentCount || 0} 个</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">待决策 / 阻断</span>
          <span class="stat-value t-num">${(stats.lockCount || 0) + (stats.approvalCount || 0) + (stats.questionCount || 0)}</span>
          <span class="stat-hint">审批 ${stats.approvalCount || 0} · 提问 ${stats.questionCount || 0} · 锁 ${stats.lockCount || 0}</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">疑似停滞</span>
          <span class="stat-value t-num">${stats.stalledCount || 0}</span>
          <span class="stat-hint">阈值 ≥ ${esc(snap?.config?.stalledMinutes || 5)} 分钟</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">已过滤定时器</span>
          <span class="stat-value t-num">${stats.skippedTimersCount || 0}</span>
          <span class="stat-hint">schedule / daemon 零误报</span>
        </div>
      </div>

      <div class="grid-2">
        <section class="card">
          <div class="card-header">
            <h2 class="card-title">待决策与实时哨戒队列</h2>
            <span class="card-sub t-num">更新时间 ${esc(formatLocalTime(inboxReport?.scannedAt))}</span>
          </div>
          ${
            items.length === 0
              ? '<div class="empty-box">当前无待审批、卡死或运行中告警，所有会话节奏清爽。</div>'
              : `<div class="list">
                  ${items
                    .map((item) => {
                      const info = INBOX_CATEGORY_INFO[item.category] || { label: item.category, cls: '' };
                      return `
                        <article class="item-card">
                          <div class="item-top">
                            <span class="item-title maskable" title="${esc(item.title)}">${esc(item.title)}</span>
                            <div style="display:flex;gap:5px;align-items:center;">
                              ${item.isSubagent ? '<span class="pill accent">子代理 +2</span>' : ''}
                              <span class="pill ${info.cls}">${esc(info.label)}</span>
                            </div>
                          </div>
                          <div class="item-meta t-num">
                            <span class="maskable">${esc(item.workspace)}</span>
                            <span>·</span>
                            <span>${esc(formatAge(item.ageMs))}</span>
                            ${item.stepKind ? `<span>· ${esc(item.stepKind)}</span>` : ''}
                          </div>
                          <div style="font-size:12px;color:var(--fg-2);">${esc(item.summary)}</div>
                          ${
                            item.commandPreview
                              ? `<div class="code-preview maskable">${esc(item.commandPreview)}</div>`
                              : ''
                          }
                          <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:2px;">
                            <button
                              class="btn btn-sm"
                              data-action="open-receipt"
                              data-cid="${esc(item.conversationId)}"
                              data-ws="${esc(item.workspacePath || '')}"
                            >生成交付回执</button>
                          </div>
                        </article>
                      `;
                    })
                    .join('')}
                </div>`
          }
        </section>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">近期会话清单（只读 SQLite）</h2>
            <span class="card-sub t-num">最近 ${sessions.length} 条</span>
          </div>
          ${
            sessions.length === 0
              ? '<div class="empty-box">未发现本地 Antigravity 会话摘要记录。</div>'
              : `<div class="list">
                  ${sessions
                    .slice(0, 10)
                    .map((s) => {
                      const modeTag =
                        s.openMode === 'immutable'
                          ? 'immutable=1'
                          : s.openMode === 'wal-readonly'
                            ? 'WAL只读'
                            : '摘要';
                      return `
                        <div class="item-card">
                          <div class="item-top">
                            <span class="item-title maskable" title="${esc(s.title)}">${esc(s.title)}</span>
                            <span class="pill ${s.status === 'running' ? 'sentinel' : ''}">${s.status === 'running' ? '运行中' : s.status === 'killed' ? '已终止' : '空闲'}</span>
                          </div>
                          <div class="item-meta t-num">
                            <span class="maskable">${esc(s.workspace)}</span>
                            <span>·</span>
                            <span>${s.stepCount} 步</span>
                            <span>·</span>
                            <span>${esc(formatAge(s.ageMs))}</span>
                            <span>·</span>
                            <span>${esc(modeTag)}</span>
                          </div>
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                            <span class="card-sub maskable" style="font-family:var(--mono);">${esc(s.conversationId.slice(0, 13))}…</span>
                            <button
                              class="btn btn-sm"
                              data-action="open-receipt"
                              data-cid="${esc(s.conversationId)}"
                              data-ws="${esc(s.workspacePath || '')}"
                            >核验回执</button>
                          </div>
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
          }
        </section>
      </div>
    </div>
  `;
}

function renderWatermarkTab() {
  const snap = state.snapshot;
  const sessionList = Array.isArray(snap?.sessionStatuses) ? snap.sessionStatuses : [];
  const selectedMatch = state.selectedWatermarkCid
    ? sessionList.find((s) => s.conversationId === state.selectedWatermarkCid)
    : null;
  const latest = selectedMatch || snap?.latestStatus || sessionList[0] || null;
  const d = state.configDraft;
  const integrations = snap?.integrations || {};

  const cPct = latest ? Math.min(100, Math.round((Number(latest.comfortPct) || 0) * 100)) : 0;
  const pPct = latest ? Math.min(100, Math.round((Number(latest.physicalPct) || 0) * 100)) : 0;
  const hitPct = latest ? Math.round((Number(latest.cacheHitRate) || 0) * 100) : 0;
  const lv = LEVEL_INFO[latest?.level || 'green'] || LEVEL_INFO.green;

  return `
    <div class="panel-enter grid-2">
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">当前上下文双标尺水位</h2>
          <div style="display:flex;gap:6px;align-items:center;">
            ${latest?.isSubagent ? '<span class="pill">子代理</span>' : ''}
            <span class="pill ${lv.cls}">${esc(lv.label)}</span>
          </div>
        </div>

        ${
          sessionList.length > 1
            ? `<div class="field" style="margin-bottom:8px;">
                <label for="wm-session">按会话隔离查看（已追踪 ${sessionList.length} 个会话，防多子代理串台）</label>
                <select id="wm-session" class="select" data-watermark-session>
                  <option value="" ${!state.selectedWatermarkCid ? 'selected' : ''}>自动跟随最新活跃会话</option>
                  ${sessionList
                    .map(
                      (s) => `
                        <option value="${esc(s.conversationId || '')}" ${state.selectedWatermarkCid === s.conversationId ? 'selected' : ''}>
                          ${esc((s.conversationId || 'unknown').slice(0, 8))}${s.isSubagent ? ' [子代理]' : ''} · ${esc(formatTokens(s.currentTokens))} (${Math.round((Number(s.comfortPct) || 0) * 100)}%) · ${esc(formatLocalTime(s.updatedAt))}
                        </option>`
                    )
                    .join('')}
                </select>
              </div>`
            : ''
        }

        ${
          !latest
            ? '<div class="empty-box">尚无活跃会话遥测快照（<code>latest-status.json</code>）。完成一轮对话或工具调用后将自动更新。</div>'
            : `
              <div class="meter-wrap">
                <div class="meter-label-row">
                  <span>黄金舒适区（有效预算 ${esc(formatTokens(latest.effectiveBudget))}）</span>
                  <strong class="t-num">${esc(formatTokens(latest.currentTokens))} · ${cPct}%</strong>
                </div>
                <div class="meter-track"><div class="meter-fill ${esc(latest.level)}" style="width:${cPct}%"></div></div>
              </div>
              <div class="meter-wrap">
                <div class="meter-label-row">
                  <span>模型物理窗口（${esc(formatTokens(latest.physicalWindow))}${latest.usedDefaultWindow ? ' · 默认兜底' : ''}）</span>
                  <span class="t-num">${pPct}%</span>
                </div>
                <div class="meter-track"><div class="meter-fill" style="width:${pPct}%"></div></div>
              </div>
              <div class="stats-row" style="grid-template-columns:repeat(3,minmax(0,1fr));">
                <div class="stat-tile">
                  <span class="stat-label">KV 缓存命中</span>
                  <span class="stat-value t-num">${hitPct}%</span>
                  <span class="stat-hint">Read ${esc(formatTokens(latest.cacheReadTokens))}</span>
                </div>
                <div class="stat-tile">
                  <span class="stat-label">本轮新输入</span>
                  <span class="stat-value t-num">${esc(formatTokens(latest.inputTokens))}</span>
                  <span class="stat-hint">Output ${esc(formatTokens(latest.outputTokens))}</span>
                </div>
                <div class="stat-tile">
                  <span class="stat-label">活跃模型</span>
                  <span class="stat-value" style="font-size:13px;word-break:break-all;">${esc(latest.model || 'unknown')}</span>
                  <span class="stat-hint">${latest.usedDefaultWindow ? '未命中 modelWindows，可在 config.json 新增前缀' : esc(formatLocalTime(latest.updatedAt))}</span>
                </div>
              </div>
            `
        }

        <div class="item-card">
          <div class="item-top">
            <span class="item-title">家族生态自动联动</span>
            <span class="card-sub">自动探知，绝不越界写他人账本</span>
          </div>
          <div class="item-meta">
            <span class="pill ${integrations.hasAgyMemory ? 'ok' : ''}">哈基秘书 agy-memory：${integrations.hasAgyMemory ? '已联动' : '未检出'}</span>
            <span class="pill ${integrations.hasBillionContext ? 'ok' : ''}">billion-context：${integrations.hasBillionContext ? '已开启' : '未检出'}</span>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">哨兵阈值与投递配置</h2>
          ${state.configDirty ? '<span class="pill warn">有未保存修改（已暂停自动覆盖）</span>' : '<span class="card-sub">即时原子写入 config.json</span>'}
        </div>

        ${state.configError ? `<div class="banner danger"><span>${esc(state.configError)}</span></div>` : ''}

        ${
          !d
            ? '<div class="empty-box">配置加载中…</div>'
            : `
              <div class="form-grid">
                <div class="field">
                  <label for="cfg-cap">黄金舒适上限 (Tokens)</label>
                  <input id="cfg-cap" class="input t-num" type="number" min="10000" max="2000000" step="10000" data-cfg="comfortCap" value="${esc(d.comfortCap)}" />
                </div>
                <div class="field">
                  <label for="cfg-mode">提醒投递模式</label>
                  <select id="cfg-mode" class="select" data-cfg="deliveryMode">
                    <option value="ai" ${d.deliveryMode === 'ai' ? 'selected' : ''}>ai（100% 宿主兼容纯 systemMessage）</option>
                    <option value="hybrid" ${d.deliveryMode === 'hybrid' ? 'selected' : ''}>hybrid（内联条 + AI 双通道）</option>
                  </select>
                </div>
                <div class="field">
                  <label for="cfg-yellow">黄灯阈值 (%)</label>
                  <input id="cfg-yellow" class="input t-num" type="number" step="0.01" min="10" max="95" data-cfg="yellowPct" value="${esc(d.yellowPct)}" />
                </div>
                <div class="field">
                  <label for="cfg-orange">橙灯阈值 (%)</label>
                  <input id="cfg-orange" class="input t-num" type="number" step="0.01" min="15" max="98" data-cfg="orangePct" value="${esc(d.orangePct)}" />
                </div>
                <div class="field">
                  <label for="cfg-red">红灯阈值 (%)</label>
                  <input id="cfg-red" class="input t-num" type="number" step="0.01" min="20" max="100" data-cfg="redPct" value="${esc(d.redPct)}" />
                </div>
                <div class="field">
                  <label for="cfg-stalled">收件箱停滞判定 (分钟)</label>
                  <input id="cfg-stalled" class="input t-num" type="number" min="1" max="120" data-cfg="stalledMinutes" value="${esc(d.stalledMinutes)}" />
                </div>
              </div>
              <div class="list" style="gap:6px;">
                <label class="check-row">
                  <input type="checkbox" data-cfg-bool="enableAiNotice" ${d.enableAiNotice ? 'checked' : ''} />
                  <span>启用高水位 AI 末尾引用条提示</span>
                </label>
                <label class="check-row">
                  <input type="checkbox" data-cfg-bool="enableCompactReliefBanner" ${d.enableCompactReliefBanner ? 'checked' : ''} />
                  <span>上下文压缩释放回落时重置档位并温和告知</span>
                </label>
              </div>
              <div style="display:flex;justify-content:flex-end;gap:8px;">
                <button class="btn" data-action="reset-cfg" ${!state.configDirty || state.configSaving ? 'disabled' : ''}>还原</button>
                <button class="btn btn-primary" data-action="save-cfg" ${state.configSaving ? 'disabled' : ''}>
                  ${ICONS.check}
                  <span>${state.configSaving ? '保存中…' : '保存配置'}</span>
                </button>
              </div>
            `
        }
      </section>
    </div>
  `;
}

function renderCommandCard(c) {
  const codeBadge =
    c.exitCode === null
      ? '<span class="pill">无退出码</span>'
      : c.exitCode === 0
        ? '<span class="pill ok t-num">exit 0</span>'
        : `<span class="pill danger t-num">exit ${c.exitCode}</span>`;
  return `
    <div class="item-card">
      <div class="item-top">
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
          ${codeBadge}
          ${c.isVerification ? '<span class="pill accent">校验命令</span>' : ''}
          ${c.isReadOnlyExplore ? '<span class="pill">只读探索</span>' : ''}
          ${c.maskedExitCode ? '<span class="pill warn">掩码风险</span>' : ''}
        </div>
        <span class="card-sub t-num">Step #${c.stepIndex}</span>
      </div>
      <div class="code-preview maskable">${esc(c.commandRedacted || '(无命令文本)')}</div>
      ${
        c.maskReasons?.length
          ? `<div style="font-size:11px;color:var(--warn);">${esc(c.maskReasons.join('；'))}</div>`
          : ''
      }
    </div>
  `;
}

function renderReceiptTab() {
  const snap = state.snapshot;
  const sessions = snap?.inbox?.activeSessions || [];
  const r = state.receipt;
  const tone = r ? VERDICT_TONE[r.verdict] || '' : '';
  const allCmds = r?.commands || [];
  const coreCmds = [...allCmds].filter((c) => !c.isReadOnlyExplore).reverse().slice(0, 12);
  const exploreCmds = [...allCmds].filter((c) => c.isReadOnlyExplore).reverse().slice(0, 15);

  return `
    <div class="panel-enter">
      <section class="card">
        <div class="card-header">
          <h2 class="card-title">客观退出码交付回执（ReceiptV1）</h2>
          <span class="card-sub">白名单投影转录日志（零 CoT 泄露）+ PowerShell/POSIX 掩码区分 + 测后修改拦截</span>
        </div>

        <div class="form-grid">
          <div class="field">
            <label for="rcp-cid">目标会话（支持直接选近期会话或粘贴 UUID）</label>
            <select id="rcp-cid" class="select" data-receipt-select>
              <option value="">-- 请选择会话 --</option>
              ${sessions
                .map(
                  (s) => `
                  <option value="${esc(s.conversationId)}" data-ws="${esc(s.workspacePath || '')}" ${state.selectedCid === s.conversationId ? 'selected' : ''}>
                    ${esc(s.title)} (${esc(s.conversationId.slice(0, 8))})
                  </option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label for="rcp-ws">工作区路径（支持单仓与多仓父目录 --no-optional-locks Git 只读检查）</label>
            <input id="rcp-ws" class="input maskable" type="text" placeholder="留空仅检查转录命令与测后编辑" data-receipt-ws value="${esc(state.receiptWorkspace)}" />
          </div>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="card-sub maskable" style="font-family:var(--mono);">当前会话 ID：${esc(state.selectedCid || '未选择')}</span>
          <div style="display:flex;gap:6px;">
            ${
              r?.markdown
                ? `<button class="btn" data-action="copy-receipt">${ICONS.copy}<span>复制 Markdown</span></button>`
                : ''
            }
            <button class="btn btn-primary" data-action="gen-receipt" ${state.receiptLoading ? 'disabled' : ''}>
              <span>${state.receiptLoading ? '核验中…' : '生成回执'}</span>
            </button>
          </div>
        </div>

        ${state.receiptError ? `<div class="banner danger"><span>${esc(state.receiptError)}</span></div>` : ''}
      </section>

      ${
        state.manualCopyMarkdown
          ? `
            <section class="manual-copy-box" aria-label="回执 Markdown 手动复制大框">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong>当前侧边栏沙盒限制自动剪贴板 · 请点「一键全选」或直接在下方大框按 Ctrl+C 复制</strong>
                <div style="display:flex;gap:6px;">
                  <button class="btn btn-sm btn-primary" data-action="select-receipt-copy">一键全选复制</button>
                  <button class="btn btn-sm" data-action="close-receipt-copy">收起</button>
                </div>
              </div>
              <textarea id="sentinel-manual-copy" class="manual-copy-textarea" readonly>${esc(state.manualCopyMarkdown)}</textarea>
            </section>
          `
          : ''
      }

      ${
        !r
          ? '<div class="empty-box">点击上方「生成回执」，核验该会话最后一次测试/校验命令的真实退出码、是否存在 <code>||</code>/管道掩码，以及测后是否改动过文件。</div>'
          : `
            <div class="banner ${tone}">
              <div>
                <strong>${esc(r.verdictLabel)}</strong>
                <div style="margin-top:4px;font-weight:600;">${esc(r.plainSummary || r.summary)}</div>
                ${r.plainSummary && r.summary && r.plainSummary !== r.summary ? `<div style="margin-top:2px;font-size:11.5px;opacity:0.86;">${esc(r.summary)}</div>` : ''}
              </div>
              <span class="pill ${tone}">${esc(r.verdict)}</span>
            </div>

            <div class="grid-2">
              <section class="card">
                <div class="card-header">
                  <h3 class="card-title">核心校验与执行命令</h3>
                  <span class="card-sub t-num">共 ${allCmds.length} 条（核心 ${coreCmds.length} / 只读 ${exploreCmds.length}${r.truncated ? ' · 已尾部截断' : ''}）</span>
                </div>
                ${
                  coreCmds.length === 0
                    ? `<div class="empty-box">${exploreCmds.length > 0 ? '未执行构建/校验或改动命令，下方仅记录了只读查看/检索命令。' : '未观测到 run_command 调用。'}</div>`
                    : `<div class="list">${coreCmds.map(renderCommandCard).join('')}</div>`
                }
                ${
                  exploreCmds.length > 0
                    ? `
                      <details class="explore-fold">
                        <summary class="explore-summary">日常只读查看 / 检索命令（共 ${exploreCmds.length} 条，默认折叠）</summary>
                        <div class="list" style="margin-top:8px;">
                          ${exploreCmds.map(renderCommandCard).join('')}
                        </div>
                      </details>
                    `
                    : ''
                }
              </section>

              <section class="card">
                <div class="card-header">
                  <h3 class="card-title">测后变更与只读 Git 状态</h3>
                  <span class="card-sub t-num">${r.edits.length} 次编辑</span>
                </div>

                ${
                  r.editedAfterTest.length > 0 || r.diskModifiedAfterTest.length > 0
                    ? `<div class="banner warn">
                        <div>
                          <strong>${r.lastVerification ? '检测到测试后修改' : '待校验文件'}</strong>
                          <div class="maskable" style="margin-top:3px;font-family:var(--mono);font-size:11px;">
                            ${[...new Set([...r.editedAfterTest, ...r.diskModifiedAfterTest])].map(esc).join('<br/>')}
                          </div>
                        </div>
                      </div>`
                    : r.lastVerification
                      ? '<div class="banner ok"><span>最近一次校验后未检测到编辑或磁盘文件变更。</span></div>'
                      : '<div class="empty-box">未识别到可供比对的校验命令。</div>'
                }

                ${
                  r.git?.available
                    ? r.git.isMultiRepo
                      ? `<div class="item-card">
                          <div class="item-top">
                            <span class="item-title">多仓父目录（${r.git.repoCount} 个子仓）</span>
                            <span class="pill ${r.git.clean ? 'ok' : 'warn'}">${r.git.clean ? '全部干净' : `${r.git.dirtyCount} 个有改动`}</span>
                          </div>
                          <div class="list" style="margin-top:6px;">
                            ${(r.git.repos || [])
                              .map(
                                (repo) => `
                                  <div class="subrepo-row">
                                    <div style="min-width:0;">
                                      <div class="item-title" style="font-size:12px;">${esc(repo.name)} <span class="pill" style="margin-left:4px;">${esc(repo.branch)}</span></div>
                                      <div class="item-meta t-num">${repo.clean ? '工作区干净' : `暂存 ${repo.staged} · 未暂存 ${repo.modified} · 未追踪 ${repo.untracked}`}</div>
                                    </div>
                                    <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
                                      <span class="pill ${repo.clean ? 'ok' : 'warn'}">${repo.clean ? '干净' : '有改动'}</span>
                                      <button class="btn btn-sm" data-action="focus-repo-ws" data-ws="${esc(repo.workspacePath)}">查此仓</button>
                                    </div>
                                  </div>
                                `
                              )
                              .join('')}
                          </div>
                        </div>`
                      : `<div class="item-card">
                          <div class="item-top">
                            <span class="item-title">Git 分支：${esc(r.git.branch)}</span>
                            <span class="pill ${r.git.clean ? 'ok' : 'warn'}">${r.git.clean ? '工作区干净' : '存在未提交改动'}</span>
                          </div>
                          <div class="item-meta t-num">
                            <span>已暂存 ${r.git.staged}</span>
                            <span>·</span>
                            <span>未暂存 ${r.git.modified}</span>
                            <span>·</span>
                            <span>未追踪 ${r.git.untracked}</span>
                          </div>
                          ${
                            r.git.files.length > 0
                              ? `<div class="code-preview maskable">${r.git.files.map((f) => esc(`${f.status} ${f.path}`)).join('\n')}</div>`
                              : ''
                          }
                        </div>`
                    : `<div class="empty-box">${esc(r.git?.reason || '未提供工作区路径，跳过 Git 只读扫描')}</div>`
                }
              </section>
            </div>
          `
      }
    </div>
  `;
}

function renderAuditTab() {
  const audit = state.snapshot?.audit;
  if (!audit) return '<div class="empty-box">暂无插件审计数据。</div>';
  const t = audit.totals || {};
  const rulePct = Math.min(100, Math.round((Number(t.budgetPct) || 0) * 100));
  const combinedTokens = t.estimatedRealAlwaysOnTokens ?? t.totalCombinedAlwaysOnTokens ?? t.totalRuleTokens ?? 0;
  const combinedPct = Math.min(
    100,
    Math.round((Number(t.realBudgetPct ?? t.combinedBudgetPct ?? t.budgetPct) || 0) * 100)
  );
  const skillDescTokens = t.totalSkillDescTokens || 0;
  const hostTaxTokens = t.totalEagerHostOverheadTokens || 0;
  const healthWarnings = audit.healthWarnings || [];
  const manifestErrors = (audit.plugins || []).filter((p) => p.manifestError);
  const issueCount = healthWarnings.length + manifestErrors.length;
  const eagerTools = t.totalEagerMcpTools || 0;
  const lazyTools = t.totalLazyMcpTools || 0;
  const hookHandlers = t.totalHookHandlers || 0;

  return `
    <div class="panel-enter">
      <div class="stats-row">
        <div class="stat-tile">
          <span class="stat-label">已安装插件</span>
          <span class="stat-value t-num">${t.pluginCount || 0}</span>
          <span class="stat-hint">Skills 共 ${t.totalSkills || 0} 个</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">综合常驻估算</span>
          <span class="stat-value t-num">${esc(formatTokens(combinedTokens))}</span>
          <span class="stat-hint">规则 ${esc(formatTokens(t.totalRuleTokens || 0))} + MCP ${esc(formatTokens(t.totalEagerMcpTokens || 0))} + Skills ${esc(formatTokens(skillDescTokens))}${hostTaxTokens > 0 ? ` + 宿主税 ${esc(formatTokens(hostTaxTokens))}` : ''} · 占预算 ${combinedPct}%</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">MCP 工具 / Hook / Sidecar</span>
          <span class="stat-value t-num">${eagerTools} 常驻${lazyTools > 0 ? ` + ${lazyTools} 懒` : ''}</span>
          <span class="stat-hint">${t.totalMcpServers || 0} 服务${t.globalMcpServers > 0 ? `(含全局${t.globalMcpServers})` : ''} · ${t.totalHookPlugins || 0} Hook/${hookHandlers}挂载${t.totalSidecars > 0 ? ` · ${t.totalSidecars} Sidecar` : ''}</span>
        </div>
        <div class="stat-tile">
          <span class="stat-label">瘦身与健康告警</span>
          <span class="stat-value t-num" style="color:${issueCount > 0 ? (manifestErrors.length > 0 ? 'var(--danger)' : 'var(--warn)') : 'var(--ok)'};">${issueCount}</span>
          <span class="stat-hint">${issueCount > 0 ? (manifestErrors.length > 0 ? '含清单异常或开销偏高' : '建议裁剪常驻开销') : '全部健康'}</span>
        </div>
      </div>

      ${
        manifestErrors.length > 0
          ? `<div class="banner danger"><div><strong>检出清单异常插件：</strong>${manifestErrors.map((p) => esc(`${p.dirName} (${p.manifestError})`)).join('；')}。</div></div>`
          : ''
      }

      ${
        healthWarnings.length > 0
          ? `<div class="banner warn"><div><strong>瘦身提醒：</strong>${healthWarnings.map(esc).join('；')}</div></div>`
          : manifestErrors.length === 0
            ? '<div class="banner ok"><span>插件常驻开销健康：常驻规则、MCP 工具与 Hook 开销均在舒适区间。</span></div>'
            : ''
      }

      <section class="card">
        <div class="card-header">
          <h2 class="card-title">综合常驻预算占比（参考上限 ${esc(formatTokens(t.budgetTokens || 20000))}）</h2>
          <span class="card-sub maskable">${esc(audit.pluginsDir)}</span>
        </div>
        <div class="meter-track">
          <div class="meter-fill ${combinedPct > 60 || rulePct > 15 ? 'orange' : ''}" style="width:${combinedPct}%"></div>
        </div>
        <div class="card-sub t-num">
          构成：常驻规则 ${esc(formatTokens(t.totalRuleTokens || 0))}（${t.totalRuleFiles || 0} 份，占 ${rulePct}%）+ Eager MCP Schema ${esc(formatTokens(t.totalEagerMcpTokens || 0))}（${eagerTools} 工具${hostTaxTokens > 0 ? `，宿主包装约 +${esc(formatTokens(hostTaxTokens))}` : ''}）+ Skills 描述 ${esc(formatTokens(skillDescTokens))}${lazyTools > 0 ? `｜另有 ${lazyTools} 个懒加载工具（约 ${esc(formatTokens(t.totalLazyMcpTokens || 0))} tok，平时不占上下文）` : ''}${t.totalUiPanels > 0 ? `｜HTML面板 ${t.totalUiPanels} 个（${(t.totalUiPanelBytes / 1024).toFixed(1)} KB）` : ''}
        </div>
        ${
          audit.globalMcp && (audit.globalMcp.servers?.length > 0 || audit.globalMcp.disabledServers?.length > 0)
            ? `<div class="item-card" style="margin-bottom:8px;">
                <div class="item-top">
                  <span class="item-title">全局 MCP 配置（mcp_config.json）</span>
                  <span class="pill t-num">${audit.globalMcp.servers.length} 服务 · ${audit.globalMcp.mcpTools?.eager || 0}常驻/${audit.globalMcp.mcpTools?.lazy || 0}懒</span>
                </div>
                <div class="item-meta t-num">
                  <span>启用 [${esc(audit.globalMcp.servers.join(', ') || '无')}]</span>
                  ${audit.globalMcp.mcpTools?.lazyTokens > 0 ? `<span>·</span><span>懒加载约 ${esc(formatTokens(audit.globalMcp.mcpTools.lazyTokens))} tok</span>` : ''}
                  ${audit.globalMcp.disabledServers?.length > 0 ? `<span>·</span><span>已禁用 [${esc(audit.globalMcp.disabledServers.join(', '))}]</span>` : ''}
                </div>
              </div>`
            : ''
        }
        <div class="list">
          ${(audit.plugins || [])
            .map((p) => {
              const hasRisk = Boolean(p.manifestError);
              const alwaysTok = p.alwaysOnTokens ?? p.rules?.estimatedTokens ?? 0;
              const hostTaxItem = p.eagerHostOverheadTokens || 0;
              const skillDescTok = p.skillDescTokens || 0;
              const mt = p.mcpTools || {};
              const mcpDetail =
                p.mcpServers.length > 0
                  ? `${p.mcpServers.length}[${esc(p.mcpServers.join(','))}]${mt.total > 0 ? `(${mt.eager}常驻${mt.lazy > 0 ? `/${mt.lazy}懒` : ''}${mt.eagerTokens > 0 ? `, ${mt.eagerTokens} tok` : ''})` : ''}`
                  : '0';
              const hookHandlersItem = p.hookHandlers ?? p.hooks.length;
              const sc = p.sidecars || { count: 0, names: [] };
              const uiP = p.uiPanels || { count: 0, files: [], overNoticeCount: 0, overWarnCount: 0 };
              const uiBadgeCls = uiP.overWarnCount > 0 ? 'danger' : uiP.overNoticeCount > 0 ? 'warn' : 'ok';
              const maxUiKb = uiP.files?.[0]?.kb;
              return `
                <div class="item-card"${p.disabled ? ' style="opacity:0.62;"' : ''}>
                  <div class="item-top">
                    <span class="item-title">${esc(p.displayName ? `${p.dirName} · ${p.displayName}` : p.dirName)}</span>
                    <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
                      ${p.disabled ? '<span class="pill">已禁用</span>' : ''}
                      ${sc.count > 0 ? `<span class="pill sentinel">Sidecar ${sc.count}</span>` : ''}
                      ${uiP.count > 0 ? `<span class="pill ${uiBadgeCls} t-num">UI ${maxUiKb}KB</span>` : ''}
                      ${p.version ? `<span class="pill t-num">v${esc(p.version)}</span>` : ''}
                      ${hasRisk ? '<span class="pill danger">风险</span>' : `<span class="pill t-num">${alwaysTok}${hostTaxItem > 0 ? `+${hostTaxItem}宿` : ''} tok</span>`}
                    </div>
                  </div>
                  <div class="item-meta t-num">
                    <span>规则 ${p.rules.files} 份 (${p.rules.estimatedTokens} tok)</span>
                    <span>·</span>
                    <span>MCP ${mcpDetail}</span>
                    <span>·</span>
                    <span>Hooks ${p.hooks.length} 类/${hookHandlersItem} 挂载</span>
                    <span>·</span>
                    <span>Skills ${p.skillsCount}${skillDescTok > 0 ? ` (${skillDescTok} tok)` : ''}</span>
                    ${sc.count > 0 ? `<span>·</span><span>Sidecars [${esc(sc.names.join(','))}]</span>` : ''}
                    ${uiP.count > 0 ? `<span>·</span><span>面板 ${esc(uiP.files.map((f) => `${f.relPath}(${f.kb}KB)`).join(', '))}</span>` : ''}
                    ${p.customAgents?.hasCustomAgents ? `<span>·</span><span>Agents ${p.customAgents.files.length}</span>` : ''}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  let bodyHtml = '';
  if (state.loading && !state.snapshot) {
    bodyHtml = '<div class="empty-box">正在连接哈基哨兵后台并只读巡检本地运行态…</div>';
  } else if (state.tab === 'inbox') {
    bodyHtml = renderInboxTab();
  } else if (state.tab === 'watermark') {
    bodyHtml = renderWatermarkTab();
  } else if (state.tab === 'receipt') {
    bodyHtml = renderReceiptTab();
  } else {
    bodyHtml = renderAuditTab();
  }

  root.innerHTML = `
    <div class="shell ${state.privacyMask ? 'privacy-mask' : ''}">
      ${renderTopbar()}
      ${renderTabs()}
      <main class="main">
        ${state.error ? `<div class="banner danger"><span>${esc(state.error)}</span></div>` : ''}
        ${bodyHtml}
      </main>
      ${state.toast ? `<div class="toast" role="status">${esc(state.toast)}</div>` : ''}
    </div>
  `;
}

document.addEventListener('click', (e) => {
  const tabBtn = e.target.closest('[data-tab]');
  if (tabBtn) {
    const nextTab = tabBtn.getAttribute('data-tab') || 'watermark';
    state.tab = nextTab;
    render();
    // 切换到审计或收件箱时若尚无数据或超过 60s 缓存期，按需拉取一次
    if (nextTab === 'audit' && (!state.snapshot?.audit || Date.now() - state.lastAuditAt > 60000)) {
      refreshSnapshot(true, { tab: 'audit', includeInbox: false, includeAudit: true, forceAuditRefresh: false });
    } else if (nextTab === 'inbox' && !state.snapshot?.inbox) {
      refreshSnapshot(true, { tab: 'inbox', includeInbox: true, includeAudit: false, forceAuditRefresh: false });
    }
    return;
  }

  const actionBtn = e.target.closest('[data-action]');
  if (!actionBtn) return;
  const action = actionBtn.getAttribute('data-action');

  if (action === 'toggle-mask') {
    state.privacyMask = !state.privacyMask;
    render();
  } else if (action === 'refresh') {
    refreshSnapshot(false);
  } else if (action === 'open-receipt') {
    selectReceiptSession(actionBtn.getAttribute('data-cid') || '', actionBtn.getAttribute('data-ws') || '');
    state.tab = 'receipt';
    generateReceipt();
  } else if (action === 'focus-repo-ws') {
    const ws = actionBtn.getAttribute('data-ws') || '';
    if (ws) {
      state.receiptWorkspace = ws;
      generateReceipt();
    }
  } else if (action === 'gen-receipt') {
    generateReceipt();
  } else if (action === 'copy-receipt') {
    const md = state.receipt?.markdown || '';
    if (!md) return;
    if (navigator.clipboard?.writeText) {
      const revision = receiptRevision;
      navigator.clipboard.writeText(md).then(
        () => {
          if (revision !== receiptRevision) return;
          state.manualCopyMarkdown = '';
          showToast('已复制回执 Markdown');
        },
        () => {
          if (revision !== receiptRevision) return;
          state.manualCopyMarkdown = md;
          render();
        }
      );
    } else {
      state.manualCopyMarkdown = md;
      render();
    }
  } else if (action === 'select-receipt-copy') {
    const ta = document.getElementById('sentinel-manual-copy');
    if (ta) {
      ta.focus();
      ta.select();
      let copied = false;
      try {
        copied = Boolean(document.execCommand && document.execCommand('copy'));
      } catch {
        copied = false;
      }
      showToast(copied ? '已复制回执 Markdown' : '已全选大框内容，请按 Ctrl+C 复制');
    }
  } else if (action === 'close-receipt-copy') {
    state.manualCopyMarkdown = '';
    render();
  } else if (action === 'reset-cfg') {
    initConfigDraft(state.snapshot?.config);
    render();
  } else if (action === 'save-cfg') {
    saveConfigForm();
  }
});

document.addEventListener('input', (e) => {
  const cfgKey = e.target.getAttribute?.('data-cfg');
  if (cfgKey && state.configDraft) {
    state.configDraft = { ...state.configDraft, [cfgKey]: e.target.value };
    state.configDirty = true;
    return;
  }
  if (e.target.hasAttribute?.('data-receipt-ws')) {
    state.receiptWorkspace = e.target.value;
    if (state.receipt || state.receiptLoading || state.receiptError) {
      const { selectionStart, selectionEnd } = e.target;
      resetReceipt();
      render();
      const input = document.getElementById('rcp-ws');
      input?.focus();
      input?.setSelectionRange(selectionStart, selectionEnd);
    }
  }
});

document.addEventListener('change', (e) => {
  const cfgKey = e.target.getAttribute?.('data-cfg');
  if (cfgKey && state.configDraft) {
    state.configDraft = { ...state.configDraft, [cfgKey]: e.target.value };
    state.configDirty = true;
    render();
    return;
  }
  const boolKey = e.target.getAttribute?.('data-cfg-bool');
  if (boolKey && state.configDraft) {
    state.configDraft = { ...state.configDraft, [boolKey]: Boolean(e.target.checked) };
    state.configDirty = true;
    render();
    return;
  }
  if (e.target.hasAttribute?.('data-watermark-session')) {
    state.selectedWatermarkCid = e.target.value || '';
    render();
    return;
  }
  if (e.target.hasAttribute?.('data-receipt-select')) {
    const opt = e.target.selectedOptions?.[0];
    const ws = opt?.getAttribute?.('data-ws') || '';
    selectReceiptSession(e.target.value, ws);
    render();
  }
});

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    document.documentElement.setAttribute('data-theme', ctx.theme);
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent, true);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostCtx(ctx);
};

async function bootstrap() {
  render();
  try {
    await app.connect();
    applyHostCtx(app.getHostContext());
    if (!state.snapshot) {
      await refreshSnapshot(false);
    }
  } catch (err) {
    state.loading = false;
    state.error = err?.message || '初始化 MCP App 通道失败';
    render();
  }

  setInterval(() => {
    if (
      document.visibilityState === 'visible' &&
      !state.configDirty &&
      !state.refreshing &&
      (state.tab === 'watermark' || state.tab === 'inbox')
    ) {
      refreshSnapshot(true, {
        tab: state.tab,
        includeInbox: state.tab === 'inbox',
        includeAudit: false,
        forceAuditRefresh: false,
      });
    }
  }, 8000);
}

bootstrap();
