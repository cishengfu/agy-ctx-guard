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
    assert.equal(name, '@modelcontextprotocol/ext-apps');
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
