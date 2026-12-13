import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setImmediate } from 'node:timers/promises';

test('一次保存等待期间继续编辑并切卡，下一次提交仍含这些修改', async () => {
  if (typeof vm.SourceTextModule !== 'function') {
    const res = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    return;
  }

  const listeners = new Map();
  const submissions = [];
  let finishSave;
  const config = { comfortCap: 240000, stalledMinutes: 5, thresholds: { yellow: 0.605, orange: 0.7531, red: 0.9 } };
  class App {
    async connect() {}
    getHostContext() { return {}; }
    async callServerTool({ name, arguments: args }) {
      if (name === 'sentinel_ui_snapshot') return { structuredContent: { config } };
      assert.equal(name, 'sentinel_ui_config_save');
      submissions.push(args.patch);
      return new Promise(resolve => { finishSave = resolve; });
    }
  }
  const context = vm.createContext({
    document: {
      addEventListener: (name, handler) => listeners.set(name, handler),
      getElementById: () => null,
    },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
  });
  const sdk = new vm.SyntheticModule(['App', 'applyDocumentTheme', 'applyHostStyleVariables'], function () {
    this.setExport('App', App);
    this.setExport('applyDocumentTheme', () => {});
    this.setExport('applyHostStyleVariables', () => {});
  }, { context });
  const code = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(code, { context });
  await module.link(name => {
    assert.equal(name, './mcp-bridge.js');
    return sdk;
  });
  await module.evaluate();
  await setImmediate();

  function dispatch(kind, attributes, value, checked = false) {
    const target = {
      value, checked,
      getAttribute: key => attributes[key] ?? null,
      hasAttribute: key => Object.hasOwn(attributes, key),
      closest: selector => Object.hasOwn(attributes, selector.slice(1, -1)) ? target : null,
    };
    listeners.get(kind)({ target });
  }
  dispatch('input', { 'data-cfg': 'comfortCap' }, '310000');
  dispatch('click', { 'data-action': 'save-cfg' });
  assert.equal(submissions[0].comfortCap, 310000);
  assert.equal(submissions[0].thresholds.yellow, 0.605);
  assert.equal(submissions[0].thresholds.orange, 0.7531);
  dispatch('input', { 'data-cfg': 'comfortCap' }, '320000');
  dispatch('change', { 'data-cfg-bool': 'enableAiNotice' }, '', false);
  dispatch('click', { 'data-tab': 'audit' });
  finishSave({ structuredContent: { config: { ...config, ...submissions[0] } } });
  await setImmediate();
  dispatch('click', { 'data-tab': 'watermark' });
  dispatch('click', { 'data-action': 'save-cfg' });
  assert.equal(submissions[1].comfortCap, 320000);
  assert.equal(submissions[1].enableAiNotice, false);
  finishSave({ structuredContent: { config: { ...config, ...submissions[1] } } });
  await setImmediate();
});

test('构建产物 ui/sentinel.html 体积不超过 100 KB 且不含 zod/ext-apps 依赖', () => {
  const htmlPath = new URL('../ui/sentinel.html', import.meta.url);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes > 0 && bytes <= 100 * 1024, `预期 ui/sentinel.html <= 100 KB，实际 ${(bytes / 1024).toFixed(1)} KB`);
  assert.equal(html.includes('@modelcontextprotocol/ext-apps'), false);
  assert.equal(html.includes('ZodError'), false);
});

test('mcp-bridge: 零依赖 postMessage JSON-RPC 2.0 握手、工具调用、主题联动与 teardown', async () => {
  const { App, applyDocumentTheme, applyHostStyleVariables } = await import('../ui/src/mcp-bridge.js');

  const attrs = new Map();
  const styles = new Map();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  const winListeners = new Map();
  const posted = [];
  const fakeParent = {
    postMessage(msg) {
      posted.push(msg);
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() => {
          winListeners.get('message')?.({
            source: fakeParent,
            data: {
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                hostCapabilities: { serverTools: {} },
                hostInfo: { name: 'test-host', version: '1.0' },
                hostContext: { theme: 'dark', styles: { variables: { '--bg': '#111' } } },
              },
            },
          });
        });
      } else if (msg.method === 'tools/call') {
        queueMicrotask(() => {
          winListeners.get('message')?.({
            source: fakeParent,
            data: {
              jsonrpc: '2.0',
              id: msg.id,
              result: { structuredContent: { ok: true, tool: msg.params.name } },
            },
          });
        });
      }
    },
  };

  globalThis.document = {
    documentElement: {
      setAttribute: (k, v) => attrs.set(k, v),
      style: {
        colorScheme: '',
        setProperty: (k, v) => styles.set(k, v),
      },
    },
  };
  globalThis.window = {
    parent: fakeParent,
    addEventListener: (ev, fn) => winListeners.set(ev, fn),
    removeEventListener: (ev) => winListeners.delete(ev),
  };

  try {
    const app = new App({ name: 'agy-ctx-guard', version: '1.1.0' }, {}, { autoResize: false });
    let lastCtx = null;
    let lastResult = null;
    app.onhostcontextchanged = (ctx) => { lastCtx = ctx; };
    app.ontoolresult = (r) => { lastResult = r; };

    await app.connect();
    assert.equal(app.getHostContext().theme, 'dark');
    assert.ok(posted.some((m) => m.method === 'ui/notifications/initialized'));

    applyDocumentTheme('dark');
    applyHostStyleVariables({ '--accent': '#22c55e' });
    assert.equal(attrs.get('data-theme'), 'dark');
    assert.equal(globalThis.document.documentElement.style.colorScheme, 'dark');
    assert.equal(styles.get('--accent'), '#22c55e');

    const callRes = await app.callServerTool({ name: 'sentinel_ui_snapshot', arguments: { tab: 'watermark' } });
    assert.equal(callRes.structuredContent.ok, true);

    // 宿主下发通知与 ping / teardown 请求
    winListeners.get('message')({
      source: fakeParent,
      data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } },
    });
    assert.equal(lastCtx.theme, 'light');
    assert.equal(app.getHostContext().theme, 'light');

    winListeners.get('message')({
      source: fakeParent,
      data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { x: 1 } } },
    });
    assert.equal(lastResult.structuredContent.x, 1);

    winListeners.get('message')({ source: fakeParent, data: { jsonrpc: '2.0', id: 99, method: 'ping' } });
    assert.ok(posted.some((m) => m.id === 99 && m.result && typeof m.result === 'object'));

    app.close();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test('8 秒定时轮询按当前激活 Tab 裁剪参数，不在非审计页全盘重扫插件', async () => {
  if (typeof vm.SourceTextModule !== 'function') {
    const res = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    return;
  }

  const listeners = new Map();
  const calls = [];
  let intervalCb = null;
  class App {
    async connect() {}
    getHostContext() { return {}; }
    async callServerTool({ name, arguments: args }) {
      calls.push({ name, args });
      return { structuredContent: { config: { comfortCap: 400000, thresholds: { yellow: 0.6, orange: 0.75, red: 0.9 } }, audit: { totals: {} }, inbox: { activeSessions: [] } } };
    }
  }
  const context = vm.createContext({
    document: {
      visibilityState: 'visible',
      addEventListener: (name, handler) => listeners.set(name, handler),
      getElementById: () => null,
    },
    setInterval(fn) { intervalCb = fn; },
    setTimeout() {},
    clearTimeout() {},
  });
  const sdk = new vm.SyntheticModule(['App', 'applyDocumentTheme', 'applyHostStyleVariables'], function () {
    this.setExport('App', App);
    this.setExport('applyDocumentTheme', () => {});
    this.setExport('applyHostStyleVariables', () => {});
  }, { context });
  const code = fs.readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(code, { context });
  await module.link(name => {
    assert.equal(name, './mcp-bridge.js');
    return sdk;
  });
  await module.evaluate();
  await setImmediate();

  assert.equal(typeof intervalCb, 'function');
  calls.length = 0;

  // 1. watermark 页定时轮询：不扫收件箱、不扫插件审计
  intervalCb();
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.tab, 'watermark');
  assert.equal(calls[0].args.includeAudit, false);
  assert.equal(calls[0].args.includeInbox, false);

  // 2. 切到 inbox 页定时轮询：仅刷收件箱、不扫插件审计
  function click(attributes) {
    const target = {
      getAttribute: key => attributes[key] ?? null,
      hasAttribute: key => Object.hasOwn(attributes, key),
      closest: selector => Object.hasOwn(attributes, selector.slice(1, -1)) ? target : null,
    };
    listeners.get('click')({ target });
  }
  calls.length = 0;
  click({ 'data-tab': 'inbox' });
  intervalCb();
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.tab, 'inbox');
  assert.equal(calls[0].args.includeInbox, true);
  assert.equal(calls[0].args.includeAudit, false);

  // 3. 切到 audit 页定时轮询：跳过后台 8s 轮询；手动点刷新则强制重扫
  calls.length = 0;
  click({ 'data-tab': 'audit' });
  intervalCb();
  await setImmediate();
  assert.equal(calls.length, 0);

  click({ 'data-action': 'refresh' });
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.includeAudit, true);
  assert.equal(calls[0].args.forceAuditRefresh, true);
});
