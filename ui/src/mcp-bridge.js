/**
 * 零依赖原生 MCP App postMessage JSON-RPC 2.0 轻量客户端桥接。
 * 与 @modelcontextprotocol/ext-apps 2.x 宿主协议对齐，彻底剥离 zod 与完整 MCP Client 体积。
 */

const PROTOCOL_VERSION = '2026-01-26';

export function applyDocumentTheme(theme) {
  if (!theme || typeof document === 'undefined') return;
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute('data-theme', theme);
  if (root.style) root.style.colorScheme = theme;
}

export function applyHostStyleVariables(variables, root = document.documentElement) {
  if (!variables || typeof variables !== 'object' || !root?.style) return;
  for (const [key, value] of Object.entries(variables)) {
    if (value !== undefined) root.style.setProperty(key, String(value));
  }
}

export class App {
  constructor(appInfo = { name: 'mcp-app', version: '0.1.0' }, appCapabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo;
    this._appCapabilities = appCapabilities || {};
    this._options = { autoResize: true, ...(options || {}) };
    this._target = null;
    this._source = null;
    this._nextId = 1;
    this._pending = new Map();
    this._connected = false;
    this._initialized = false;
    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;
    this._stopResize = null;

    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolresult = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;
    this.onteardown = undefined;

    this._onMessage = this._handleMessage.bind(this);
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  getHostContext() {
    return this._hostContext;
  }

  _post(message) {
    if (!this._target || typeof this._target.postMessage !== 'function') {
      throw new Error('宿主消息通道未就绪。');
    }
    this._target.postMessage(message, '*');
  }

  _replyResult(id, result) {
    try {
      this._post({ jsonrpc: '2.0', id, result });
    } catch {
      // 宿主已断开时静默忽略
    }
  }

  _replyError(id, code, message) {
    try {
      this._post({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // 宿主已断开时静默忽略
    }
  }

  _notify(method, params) {
    const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
    this._post(payload);
  }

  _request(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`宿主响应超时：${method}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._post({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _handleMessage(event) {
    if (this._source && event?.source && event.source !== this._source) return;
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    // 1. 宿主对本端请求的响应
    if (typeof msg.method !== 'string') {
      if (msg.id === undefined || msg.id === null) return;
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this._pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || '宿主请求失败。'));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. 宿主下发的单向通知
    if (msg.id === undefined || msg.id === null) {
      const params = msg.params || {};
      switch (msg.method) {
        case 'ui/notifications/tool-input':
          this.ontoolinput?.(params);
          break;
        case 'ui/notifications/tool-input-partial':
          this.ontoolinputpartial?.(params);
          break;
        case 'ui/notifications/tool-result':
          this.ontoolresult?.(params);
          break;
        case 'ui/notifications/tool-cancelled':
          this.ontoolcancelled?.(params);
          break;
        case 'ui/notifications/host-context-changed':
          this._hostContext = { ...(this._hostContext || {}), ...params };
          this.onhostcontextchanged?.(params);
          break;
        default:
          break;
      }
      return;
    }

    // 3. 宿主发起的需要响应的请求
    if (msg.method === 'ping') {
      this._replyResult(msg.id, {});
      return;
    }
    if (msg.method === 'ui/resource-teardown') {
      Promise.resolve()
        .then(() => (this.onteardown ? this.onteardown(msg.params || {}) : {}))
        .then(
          (res) => this._replyResult(msg.id, res && typeof res === 'object' ? res : {}),
          (err) => this._replyError(msg.id, -32603, err?.message || 'Teardown failed')
        );
      return;
    }
    this._replyError(msg.id, -32601, `Method not found: ${msg.method}`);
  }

  _setupAutoResize() {
    if (
      typeof ResizeObserver !== 'function' ||
      typeof requestAnimationFrame !== 'function' ||
      typeof document === 'undefined'
    ) {
      return null;
    }
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const report = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const root = document.documentElement;
        if (!root) return;
        const prev = root.style.height;
        root.style.height = 'max-content';
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prev;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastW || height !== lastH) {
          lastW = width;
          lastH = height;
          try {
            this._notify('ui/notifications/size-changed', { width, height });
          } catch {
            // 忽略断开期间尺寸通知失败
          }
        }
      });
    };
    report();
    const ro = new ResizeObserver(report);
    if (document.documentElement) ro.observe(document.documentElement);
    if (document.body) ro.observe(document.body);
    return () => ro.disconnect();
  }

  async connect(target = typeof window !== 'undefined' ? window.parent : null, source = target) {
    if (this._connected) throw new Error('App already connected.');
    this._target = target;
    this._source = source;
    this._connected = true;
    this._initialized = false;
    window.addEventListener('message', this._onMessage);

    try {
      const initResult = await this._request(
        'ui/initialize',
        {
          appCapabilities: this._appCapabilities,
          appInfo: this._appInfo,
          protocolVersion: PROTOCOL_VERSION,
        },
        15000
      );
      if (!initResult || typeof initResult !== 'object') {
        throw new Error('Invalid ui/initialize result.');
      }
      this._hostCapabilities = initResult.hostCapabilities;
      this._hostInfo = initResult.hostInfo;
      this._hostContext = initResult.hostContext;
      this._notify('ui/notifications/initialized');
      this._initialized = true;
      if (this._options.autoResize) {
        this._stopResize = this._setupAutoResize();
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async callServerTool(params) {
    if (!params || typeof params !== 'object') {
      throw new Error('callServerTool expects a params object.');
    }
    return this._request('tools/call', params, 30000);
  }

  async sendMessage(params) {
    return this._request('ui/message', params, 15000);
  }

  close() {
    if (this._stopResize) {
      this._stopResize();
      this._stopResize = null;
    }
    if (this._connected && typeof window !== 'undefined') {
      window.removeEventListener('message', this._onMessage);
    }
    this._connected = false;
    this._initialized = false;
    for (const [id, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('连接已关闭。'));
      this._pending.delete(id);
    }
  }
}
