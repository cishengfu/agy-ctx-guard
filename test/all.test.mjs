import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  atomicWriteFile,
  ensureDataDir,
  getDataDir,
  readConfig,
  readLatestStatus,
  readState,
  resolveModelBudget,
  writeState,
} from '../lib/config.mjs';
import { readHookStdin } from '../lib/hook-io.mjs';
import { readLatestContextMetrics } from '../lib/transcript.mjs';
import { detectIntegrations, evaluateContextGuard, recordStopTelemetry } from '../lib/guard.mjs';
import { auditInstalledPlugins, estimateTokens, formatAuditReport } from '../lib/audit.mjs';
import { installPlugin, resolveNodeRuntime } from '../scripts/install.mjs';
import '../regression/install.mjs';
import '../regression/state.mjs';
import '../regression/transcript.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 自动探测集成插件的用例及其子进程共用一个临时用户目录。
const homeEnv = ['HOME', 'USERPROFILE', 'AGY_CTX_GUARD_HOME', 'CLOUD_CODE_URL'];
let previousEnv;
let testHome;
before(() => {
  previousEnv = Object.fromEntries(homeEnv.map((key) => [key, process.env[key]]));
  testHome = makeTempDir('agy-test-home-');
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.AGY_CTX_GUARD_HOME = path.join(testHome, 'data');
  delete process.env.CLOUD_CODE_URL;
});

after(() => {
  if (!testHome) return;
  for (const key of homeEnv) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  fs.rmSync(testHome, { recursive: true, force: true });
});

function writeTranscriptLines(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8');
}

function plannerStep(step, model, inputTokens, cacheReadTokens, outputTokens = 400) {
  return {
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-11-28T07:00:00Z',
    model,
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
  };
}

function userStep(step, text = '继续') {
  return {
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: '2026-11-28T07:00:00Z',
    content: text,
  };
}

test('config: resolveModelBudget 按物理窗与黄金舒适上限取小，且缺省/坏配置兜底', () => {
  const dir = makeTempDir('agy-ctx-cfg-');
  try {
    ensureDataDir(dir);
    assert.equal(fs.existsSync(path.join(dir, 'config.json')), true);

    const cfg = readConfig(dir);
    assert.equal(cfg.comfortCap, 400000);

    const bGem4 = resolveModelBudget('gemini-4-neon-high', cfg);
    assert.equal(bGem4.physicalWindow, 512000);
    assert.equal(bGem4.effectiveBudget, 400000);

    const bGem3 = resolveModelBudget('gemini-3-pro', cfg);
    assert.equal(bGem3.physicalWindow, 1000000);
    assert.equal(bGem3.effectiveBudget, 400000);

    const bOrch = resolveModelBudget('gemini-pro-orchestrator-neon', cfg);
    assert.equal(bOrch.physicalWindow, 512000);
    assert.equal(bOrch.effectiveBudget, 400000);
    assert.equal(bOrch.usedDefaultWindow, false);

    const bUnknown = resolveModelBudget('mystery-next-v1', cfg);
    assert.equal(bUnknown.physicalWindow, 200000);
    assert.equal(bUnknown.effectiveBudget, 200000);
    assert.equal(bUnknown.usedDefaultWindow, true);

    const bClaude = resolveModelBudget('claude-sonnet-4', cfg);
    assert.equal(bClaude.physicalWindow, 200000);
    assert.equal(bClaude.effectiveBudget, 200000);

    const bDeepSeek = resolveModelBudget('deepseek-chat', cfg);
    assert.equal(bDeepSeek.physicalWindow, 128000);
    assert.equal(bDeepSeek.effectiveBudget, 128000);

    // 兼容 Windows 工具写入的 UTF-8 BOM
    fs.writeFileSync(path.join(dir, 'config.json'), '\uFEFF' + JSON.stringify({ comfortCap: 350000 }), 'utf8');
    assert.equal(readConfig(dir).comfortCap, 350000);

    // 坏 JSON 安全兜底回默认值
    fs.writeFileSync(path.join(dir, 'config.json'), '{bad-json', 'utf8');
    assert.deepEqual(readConfig(dir).thresholds, DEFAULT_CONFIG.thresholds);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript: 毫秒级读取真实 input_tokens + cache_read_tokens 并容错尾部坏行', () => {
  const dir = makeTempDir('agy-ctx-tr-');
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    assert.equal(readLatestContextMetrics(trPath), null);

    writeTranscriptLines(trPath, [
      userStep(0, '第一句'),
      plannerStep(2, 'gemini-4-neon-high', 4000, 36000, 300),
      userStep(5, '第二句'),
      plannerStep(8, 'gemini-4-neon-high', 6000, 194000, 520),
      '{broken-tail-line',
    ]);

    const m = readLatestContextMetrics(trPath);
    assert.ok(m);
    assert.equal(m.model, 'gemini-4-neon-high');
    assert.equal(m.stepIndex, 8);
    assert.equal(m.lastUserStep, 5);
    assert.equal(m.currentContextTokens, 200000);
    assert.equal(Math.round(m.cacheHitRate * 100), 97);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function assertTailQuoteFormat(aiNotice) {
  assert.equal(aiNotice.includes('另起一行'), false);
  assert.match(aiNotice, /仅限本轮一次性提醒/);
  assert.match(aiNotice, /必须留一个空行独立成块/);
  assert.equal(aiNotice.includes('\n\n> '), true);
}

test('guard (默认 deliveryMode=ai): 绿静默 -> 黄/橙/红纯 systemMessage 提醒 + 单轮防刷屏', () => {
  const dir = makeTempDir('agy-ctx-guard-ai-');
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    const convId = 'conv-ai-levels';

    // 1. 绿灯 -> 静默
    writeTranscriptLines(trPath, [userStep(0), plannerStep(2, 'gemini-4-neon-high', 5000, 95000)]);
    let res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'green');
    assert.equal(res.emit, false);

    // 2. 黄灯 (246K / 400K = 61.5%) -> aiNotice 含精确数字且 userMarkdown 为空（不含 metadata）
    writeTranscriptLines(trPath, [userStep(4), plannerStep(6, 'gemini-4-neon-high', 6000, 240000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'yellow');
    assert.equal(res.emit, true);
    assert.equal(res.userMarkdown, '');
    assert.match(res.aiNotice, /246\.0K/);
    assert.match(res.aiNotice, /水位过半/);
    assertTailQuoteFormat(res.aiNotice);

    // 同轮工具调用不刷屏
    writeTranscriptLines(trPath, [
      userStep(4),
      plannerStep(6, 'gemini-4-neon-high', 6000, 240000),
      plannerStep(7, 'gemini-4-neon-high', 5000, 250000),
    ]);
    res = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath });
    assert.equal(res.emit, false);

    // 3. 橙灯 (308K / 400K = 77%) -> 跨档升级立即提醒（已装哈基秘书时不提示手写 3 要素交接）
    writeTranscriptLines(trPath, [userStep(4), plannerStep(9, 'gemini-4-neon-high', 8000, 300000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'orange');
    assert.equal(res.emit, true);
    assert.equal(res.userMarkdown, '');
    assert.match(res.aiNotice, /308\.0K/);
    assert.match(res.aiNotice, /billion-context/);
    assert.match(res.aiNotice, /哈基秘书/);
    assert.match(res.aiNotice, /无需手写交接/);
    assert.equal(/3 要素/.test(res.aiNotice), false);
    assert.equal(/简明现状交接/.test(res.aiNotice), false);
    assert.match(res.aiNotice, /兜底/);
    assertTailQuoteFormat(res.aiNotice);

    // 4. 红灯 (366K / 400K = 91.5%) -> 已装哈基秘书时每轮仅吹哨，不附手写 3 要素交接要求
    writeTranscriptLines(trPath, [userStep(14), plannerStep(16, 'gemini-4-neon-high', 6000, 360000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.level, 'red');
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /366\.0K/);
    assert.match(res.aiNotice, /哈基秘书/);
    assert.match(res.aiNotice, /无需手写交接/);
    assert.match(res.aiNotice, /兜底/);
    assert.equal(/3 要素/.test(res.aiNotice), false);
    assert.equal(/简明现状交接/.test(res.aiNotice), false);
    assert.equal(res.aiNotice.includes('。，'), false);
    assertTailQuoteFormat(res.aiNotice);

    writeTranscriptLines(trPath, [userStep(18), plannerStep(20, 'gemini-4-neon-high', 6000, 368000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /374\.0K/);
    assert.equal(/3 要素/.test(res.aiNotice), false);
    assert.equal(/简明现状交接/.test(res.aiNotice), false);

    writeTranscriptLines(trPath, [userStep(22), plannerStep(24, 'gemini-4-neon-high', 6000, 376000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.emit, true);
    assert.equal(/3 要素/.test(res.aiNotice), false);
    assert.equal(/简明现状交接/.test(res.aiNotice), false);
    assert.equal(res.aiNotice.includes('未识别模型'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: 未识别模型落入默认窗时在提醒与状态中标明模型名', () => {
  const dir = makeTempDir('agy-ctx-unknown-model-');
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    writeTranscriptLines(trPath, [
      userStep(0),
      plannerStep(2, 'mystery-next-v1', 10000, 120000),
    ]);
    const res = evaluateContextGuard(dir, { conversationId: 'conv-unknown', transcriptPath: trPath });
    assert.equal(res.level, 'yellow');
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /未识别模型 mystery-next-v1 暂按默认窗/);
    const latest = readLatestStatus(dir);
    assert.equal(latest.model, 'mystery-next-v1');
    assert.equal(latest.physicalWindow, 200000);
    assert.equal(latest.usedDefaultWindow, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard (uninstalled agy-memory): 纯开源用户仍保留 3 要素交接提示与红灯每 2 轮交接节律', () => {
  const dir = makeTempDir('agy-ctx-guard-');
  try {
    ensureDataDir(dir);
    const trPath = path.join(dir, 'transcript.jsonl');
    const convId = 'conv-oss-handoff';
    const opts = { agyMemoryInstalled: false, billionContextActive: false };

    // 橙灯 (308K / 400K = 77%) -> 保留 3 要素交接提示
    writeTranscriptLines(trPath, [userStep(0), plannerStep(2, 'gemini-4-neon-high', 8000, 300000)]);
    let res = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath }, opts);
    assert.equal(res.level, 'orange');
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /3 要素/);
    assertTailQuoteFormat(res.aiNotice);

    // 红灯第 1 轮 -> 含 3 要素与简明现状交接
    writeTranscriptLines(trPath, [userStep(4), plannerStep(6, 'gemini-4-neon-high', 6000, 360000)]);
    res = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath }, opts);
    assert.equal(res.level, 'red');
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /3 要素/);
    assert.match(res.aiNotice, /简明现状交接/);
    assertTailQuoteFormat(res.aiNotice);

    // 红灯第 2 轮 -> 跳过简明现状交接
    writeTranscriptLines(trPath, [userStep(8), plannerStep(10, 'gemini-4-neon-high', 6000, 368000)]);
    res = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath }, opts);
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /3 要素/);
    assert.equal(/简明现状交接/.test(res.aiNotice), false);

    // 红灯第 3 轮 -> 间隔达到 2 轮，再次附带简明现状交接
    writeTranscriptLines(trPath, [userStep(12), plannerStep(14, 'gemini-4-neon-high', 6000, 376000)]);
    res = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath }, opts);
    assert.equal(res.emit, true);
    assert.match(res.aiNotice, /简明现状交接/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard (deliveryMode=hybrid): 绿静默 -> 黄零Token -> 橙双模 -> 红反复强提示 + 单轮多步防刷屏', () => {
  const dir = makeTempDir('agy-ctx-guard-');
  try {
    ensureDataDir(dir);
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ deliveryMode: 'hybrid' }, null, 2),
      'utf8'
    );
    const trPath = path.join(dir, 'transcript.jsonl');
    const convId = 'conv-levels';

    // 1. 绿灯 (100K / 400K = 25%) -> 静默
    writeTranscriptLines(trPath, [userStep(0), plannerStep(2, 'gemini-4-neon-high', 5000, 95000)]);
    let res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'green');
    assert.equal(res.emit, false);

    // 2. 进黄灯 (246K / 400K = 61.5%) -> 仅零 Token 内联条，无 AI 提醒，且携带生态建议
    writeTranscriptLines(trPath, [userStep(4), plannerStep(6, 'gemini-4-neon-high', 6000, 240000)]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'yellow');
    assert.equal(res.emit, true);
    assert.match(res.userMarkdown, /水位过半/);
    assert.match(res.userMarkdown, /246\.0K/);
    assert.equal(res.aiNotice, '');

    // 同一用户轮次 (lastUserStep=4) 内多步工具调用增长到 255K (63.75%) -> 不刷屏
    writeTranscriptLines(trPath, [
      userStep(4),
      plannerStep(6, 'gemini-4-neon-high', 6000, 240000),
      plannerStep(7, 'gemini-4-neon-high', 5000, 250000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.emit, false);

    // 3. 跨入橙灯 (308K / 400K = 77%) -> 同轮次因跨档升级也立即触发双模提醒
    writeTranscriptLines(trPath, [
      userStep(4),
      plannerStep(9, 'gemini-4-neon-high', 8000, 300000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.level, 'orange');
    assert.equal(res.emit, true);
    assert.match(res.userMarkdown, /建议收口/);
    assert.match(res.userMarkdown, /billion-context/);
    assert.match(res.aiNotice, /308\.0K/);

    // 橙灯下一轮小涨 (314K = 78.5%) -> 静默防吵
    writeTranscriptLines(trPath, [
      userStep(11),
      plannerStep(12, 'gemini-4-neon-high', 6000, 308000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: true }
    );
    assert.equal(res.emit, false);

    // 4. 跨入红灯 (366K / 400K = 91.5%) -> 内联强警告 + AI 提醒
    writeTranscriptLines(trPath, [
      userStep(14),
      plannerStep(16, 'gemini-4-neon-high', 6000, 360000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.level, 'red');
    assert.equal(res.emit, true);
    assert.match(res.userMarkdown, /严重告警/);
    assert.match(res.userMarkdown, /哈基秘书/);
    assert.match(res.aiNotice, /366\.0K/);

    // 红灯第 2 轮 (间隔未到 2 轮) -> 必弹零 Token 强提示条，AI 提醒间隔静默
    writeTranscriptLines(trPath, [
      userStep(18),
      plannerStep(20, 'gemini-4-neon-high', 6000, 368000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.emit, true);
    assert.match(res.userMarkdown, /严重告警/);
    assert.equal(res.aiNotice, '');

    // 红灯第 3 轮 (间隔满 2 轮) -> 再次同时发内联条 + AI 提醒
    writeTranscriptLines(trPath, [
      userStep(22),
      plannerStep(24, 'gemini-4-neon-high', 6000, 376000),
    ]);
    res = evaluateContextGuard(
      dir,
      { conversationId: convId, transcriptPath: trPath },
      { agyMemoryInstalled: true, billionContextActive: false }
    );
    assert.equal(res.emit, true);
    assert.match(res.userMarkdown, /严重告警/);
    assert.match(res.aiNotice, /382\.0K/);

    // 校验 latest-status.json 扩展门已写入
    const latest = JSON.parse(fs.readFileSync(path.join(dir, 'latest-status.json'), 'utf8'));
    assert.equal(latest.level, 'red');
    assert.equal(latest.currentTokens, 382000);
    assert.equal(latest.effectiveBudget, 400000);
    assert.equal(latest.physicalWindow, 512000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: 压缩回落检测重置状态 & Stop 遥测 & state 50 会话裁剪', () => {
  const dir = makeTempDir('agy-ctx-relief-');
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    const convId = 'conv-compact';

    writeTranscriptLines(trPath, [
      userStep(1),
      plannerStep(3, 'gemini-4-neon-high', 6000, 360000),
    ]);
    const rRed = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath });
    assert.equal(rRed.level, 'red');
    assert.equal(rRed.emit, true);

    // 压缩回落至 60K (<= 260K * 0.65)
    writeTranscriptLines(trPath, [
      userStep(5, '/compact'),
      plannerStep(7, 'gemini-4-neon-high', 4000, 56000),
    ]);
    const rRelief = evaluateContextGuard(dir, { conversationId: convId, transcriptPath: trPath });
    assert.equal(rRelief.level, 'green');
    assert.equal(rRelief.compactedRelief, true);
    assert.equal(rRelief.emit, true);
    assert.match(rRelief.aiNotice, /上下文已释放回落/);
    assert.equal(rRelief.userMarkdown, '');
    assertTailQuoteFormat(rRelief.aiNotice);

    // Stop 静默更新 latest-status.json
    writeTranscriptLines(trPath, [
      userStep(9),
      plannerStep(11, 'gemini-4-neon-high', 5000, 75000),
    ]);
    const snap = recordStopTelemetry(dir, { conversationId: convId, transcriptPath: trPath });
    assert.equal(snap.currentTokens, 80000);
    assert.equal(snap.level, 'green');

    // state.json 超过 50 个会话自动裁剪
    const bigState = { schemaVersion: 1, conversations: {} };
    for (let i = 1; i <= 55; i++) {
      bigState.conversations[`c-${i}`] = {
        lastTokens: 1000,
        updatedAt: `2026-11-28T01:00:${String(i).padStart(2, '0')}Z`,
      };
    }
    writeState(dir, bigState);
    const readBack = readState(dir);
    assert.equal(Object.keys(readBack.conversations).length, 50);
    assert.equal(Boolean(readBack.conversations['c-55']), true);
    assert.equal(Boolean(readBack.conversations['c-1']), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks 子进程端到端: 不关闭 stdin 时 <600ms 退出且默认纯 systemMessage 不含 metadata', async () => {
  const dir = makeTempDir('agy-ctx-hook-e2e-');
  try {
    const trPath = path.join(dir, 'transcript.jsonl');
    writeTranscriptLines(trPath, [
      userStep(0),
      plannerStep(2, 'gemini-4-neon-high', 6000, 240000),
    ]);

    const runHook = (scriptRel, payloadObj) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        const child = spawn(process.execPath, [path.join(REPO_ROOT, scriptRel)], {
          env: { ...process.env, AGY_CTX_GUARD_HOME: dir },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => {
          stdout += c;
        });
        const killer = setTimeout(() => {
          child.kill();
          reject(new Error(`${scriptRel} 未在超时前退出`));
        }, 2500);
        child.on('exit', (code) => {
          clearTimeout(killer);
          resolve({ code, stdout, elapsedMs: Date.now() - t0 });
        });
        // 故意不调用 child.stdin.end()，验证防挂死机制
        child.stdin.write(JSON.stringify(payloadObj));
      });

    const pre = await runHook('scripts/hook-pre-invocation.mjs', {
      conversationId: 'e2e-conv',
      transcriptPath: trPath,
      modelName: 'gemini-4-neon-high',
    });
    assert.equal(pre.code, 0);
    assert.ok(pre.elapsedMs < 600, `预期 <600ms 退出，实际 ${pre.elapsedMs}ms`);
    const parsedPre = JSON.parse(pre.stdout);
    assert.equal(parsedPre.injectSteps.length, 1);
    assert.equal('metadata' in parsedPre.injectSteps[0].systemMessage, false);
    assert.match(parsedPre.injectSteps[0].systemMessage.systemMessage, /246\.0K/);
    assert.match(parsedPre.injectSteps[0].systemMessage.systemMessage, /水位过半/);

    const stop = await runHook('scripts/hook-stop.mjs', {
      conversationId: 'e2e-conv',
      transcriptPath: trPath,
    });
    assert.equal(stop.code, 0);
    assert.deepEqual(JSON.parse(stop.stdout), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.mjs 端到端: 安装完整插件且二次升级不覆盖已有 config.json', () => {
  const root = makeTempDir('agy-ctx-install-');
  const pluginDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  try {
    const r1 = installPlugin({ targetDir: pluginDir, dataDir });
    assert.equal(fs.existsSync(path.join(r1.targetDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(r1.targetDir, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(r1.targetDir, 'scripts', 'hook-pre-invocation.mjs')), true);
    assert.equal(fs.existsSync(path.join(r1.targetDir, 'scripts', 'audit.mjs')), true);
    assert.equal(fs.existsSync(path.join(r1.targetDir, 'lib', 'audit.mjs')), true);
    assert.equal(fs.existsSync(path.join(r1.dataDir, 'config.json')), true);

    const hooksObj = JSON.parse(fs.readFileSync(path.join(r1.targetDir, 'hooks.json'), 'utf8'));
    assert.ok(hooksObj['agy-ctx-guard'].PreInvocation[0].command.includes('hook-pre-invocation.mjs'));

    // 模拟用户自定义 comfortCap=350000 后重装升级
    const cfgPath = path.join(dataDir, 'config.json');
    const customCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    customCfg.comfortCap = 350000;
    fs.writeFileSync(cfgPath, JSON.stringify(customCfg, null, 2), 'utf8');

    installPlugin({ targetDir: pluginDir, dataDir });
    const afterCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(afterCfg.comfortCap, 350000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit加固: atomicWriteFile 失败保原文件/清理临时文件；ensureDataDir 不覆盖；路径与超大 stdin 防护', async (t) => {
  const root = makeTempDir('agy-ctx-audit-');
  try {
    const target = path.join(root, 'state.json');
    fs.writeFileSync(target, '{"kept":true}\n', 'utf8');
    t.mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('simulated rename EIO'), { code: 'EIO' });
    });
    assert.throws(() => atomicWriteFile(target, '{"broken":true}'), /simulated rename EIO/);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"kept":true}\n');
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
    t.mock.restoreAll();

    // ensureDataDir 不覆盖已有配置
    const dataDir = path.join(root, 'data');
    ensureDataDir(dataDir);
    const cfgPath = path.join(dataDir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ comfortCap: 250000 }), 'utf8');
    ensureDataDir(dataDir);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).comfortCap, 250000);

    // transcript 拒绝目录路径与设备路径
    assert.equal(readLatestContextMetrics(root), null);
    if (process.platform === 'win32') {
      assert.equal(readLatestContextMetrics('\\\\?\\' + path.join(root, 'tr.jsonl')), null);
      const oldHome = process.env.AGY_CTX_GUARD_HOME;
      try {
        process.env.AGY_CTX_GUARD_HOME = 'C:relative';
        assert.throws(() => getDataDir(), /设备路径|相对路径/);
      } finally {
        if (oldHome === undefined) delete process.env.AGY_CTX_GUARD_HOME;
        else process.env.AGY_CTX_GUARD_HOME = oldHome;
      }
    }

    // 超大 stdin 安全截断返回 {}（子进程验证避免污染当前进程 stdin）
    const bigChild = await new Promise((resolve, reject) => {
      const hookIoUrl = new URL('../lib/hook-io.mjs', import.meta.url).href;
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { readHookStdin } from ${JSON.stringify(hookIoUrl)}; const p = await readHookStdin(800); process.stdout.write(JSON.stringify(p));`,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, stdout }));
      child.stdin.write('{"pad":"' + 'x'.repeat(2 * 1024 * 1024 + 128) + '"}');
      child.stdin.end();
    });
    assert.equal(bigChild.code, 0);
    assert.deepEqual(JSON.parse(bigChild.stdout), {});
  } finally {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit加固: installPlugin 拒绝无关目录/重叠/损坏hooks.json，保留其他插件hook，允许Junction并生效--data-dir', () => {
  const root = makeTempDir('agy-ctx-install-audit-');
  try {
    const otherPlugin = path.join(root, 'other-plugin');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(otherPlugin);
    fs.writeFileSync(path.join(otherPlugin, 'plugin.json'), '{"name":"other"}');
    assert.throws(() => installPlugin({ targetDir: otherPlugin, dataDir }), /不属于 agy-ctx-guard/);

    // 拒绝目录重叠
    const overlapTarget = path.join(root, 'overlap');
    assert.throws(
      () => installPlugin({ targetDir: overlapTarget, dataDir: path.join(overlapTarget, 'data') }),
      /相互独立/
    );

    // 保留其他插件 hooks.json，拒绝损坏 hooks.json
    const targetDir = path.join(root, 'target-real');
    fs.mkdirSync(targetDir);
    const hooksPath = path.join(targetDir, 'hooks.json');
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), '{"name":"agy-ctx-guard"}');
    fs.writeFileSync(hooksPath, '{broken hooks');
    assert.throws(() => installPlugin({ targetDir, dataDir }), /损坏/);
    assert.equal(fs.readFileSync(hooksPath, 'utf8'), '{broken hooks');

    fs.writeFileSync(hooksPath, JSON.stringify({ 'other-plugin': { Stop: [{ type: 'command', command: 'echo 1' }] } }));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const junctionTarget = path.join(root, 'junction-target');
    fs.symlinkSync(targetDir, junctionTarget, linkType);
    installPlugin({ targetDir: junctionTarget, dataDir });
    const mergedHooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    assert.ok(mergedHooks['other-plugin']);
    assert.ok(mergedHooks['agy-ctx-guard'].PreInvocation[0].command.includes('hook-pre-invocation.mjs'));

    // 安装后的 hook 在未传 AGY_CTX_GUARD_HOME 时默认指向自定义 --data-dir
    const installedHook = fs.readFileSync(path.join(targetDir, 'scripts', 'hook-pre-invocation.mjs'), 'utf8');
    assert.ok(installedHook.includes(JSON.stringify(path.resolve(dataDir))));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit: 插件开销与健康审计（不泄露凭据、跳过符号链接、容错坏清单）', async () => {
  const root = makeTempDir('agy-ctx-audit-plugins-');
  try {
    const pluginsDir = path.join(root, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });

    // 1. 正常带 rules + mcpServers + hooks + skills 的插件（env 含绝密字段用于验证不泄露）
    const p1 = path.join(pluginsDir, 'plugin-alpha');
    fs.mkdirSync(path.join(p1, 'rules', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(p1, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(p1, 'plugin.json'),
      JSON.stringify({
        name: 'plugin-alpha',
        displayName: 'Alpha 插件',
        version: '1.2.0',
        mcpServers: {
          alphaMcp: { command: 'node', env: { API_KEY: 'SECRET_TOKEN_XYZ' } },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(p1, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          extraMcp: { url: 'https://example.com', headers: { Authorization: 'Bearer SECRET_TOKEN_XYZ' } },
          alphaMcp: { command: 'node' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(p1, 'hooks.json'),
      JSON.stringify({ 'plugin-alpha': { PreInvocation: [{ type: 'command', command: 'echo 1' }], Stop: [] } }),
      'utf8'
    );
    fs.writeFileSync(path.join(p1, 'rules', 'AGENTS.md'), '核心红线十个中文字', 'utf8');
    fs.writeFileSync(path.join(p1, 'rules', 'nested', 'extra.md'), 'abcd1234', 'utf8');
    fs.writeFileSync(path.join(p1, 'skills', 'demo-skill', 'SKILL.md'), '# Demo Skill', 'utf8');

    // 2. 带 agents/ 自定义 Agent + 损坏 plugin.json 的插件
    const p2 = path.join(pluginsDir, 'plugin-beta');
    fs.mkdirSync(path.join(p2, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(p2, 'plugin.json'), '{"env":{"TOKEN":DEMO}}', 'utf8');
    fs.writeFileSync(path.join(p2, 'agents', 'reviewer.md'), '# custom agent', 'utf8');
    fs.writeFileSync(path.join(p2, 'hooks.json'), JSON.stringify({ SessionStart: [{ type: 'command', command: 'echo 2' }] }), 'utf8');

    // 3. 符号链接防逃逸（外部秘密规则文件不应被计入）
    const outsideFile = path.join(root, 'outside.md');
    fs.writeFileSync(outsideFile, '外部机密文件'.repeat(50), 'utf8');
    try {
      fs.symlinkSync(outsideFile, path.join(p1, 'rules', 'link.md'));
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    }

    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('测试ab'), Math.ceil(2 * 0.7 + 2 * 0.25));

    const report = auditInstalledPlugins(pluginsDir, { budgetTokens: 10000 });
    assert.equal(report.exists, true);
    assert.equal(report.totals.pluginCount, 2);
    assert.equal(report.totals.totalRuleFiles, 2);
    assert.equal(report.totals.totalMcpServers, 2);
    assert.equal(report.totals.totalHookPlugins, 2);
    assert.equal(report.totals.totalSkills, 1);
    assert.equal(report.totals.customAgentWarnings.length, 1);
    assert.equal(report.totals.customAgentWarnings[0].dirName, 'plugin-beta');

    const alpha = report.plugins.find((p) => p.dirName === 'plugin-alpha');
    assert.deepEqual(alpha.mcpServers, ['alphaMcp', 'extraMcp']);
    assert.deepEqual(alpha.hooks, ['PreInvocation', 'Stop']);
    assert.deepEqual(alpha.skills, ['demo-skill']);
    assert.equal(alpha.rules.fileList.includes('link.md'), false);

    const beta = report.plugins.find((p) => p.dirName === 'plugin-beta');
    assert.equal(beta.manifestError, 'JSON 格式无效');
    assert.equal(beta.customAgents.hasCustomAgents, true);
    assert.deepEqual(beta.hooks, ['SessionStart']);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('SECRET_TOKEN_XYZ'), false);
    assert.equal(serialized.includes('DEMO'), false);

    const formatted = formatAuditReport(report);
    assert.match(formatted, /自定义 Agent/);
    assert.doesNotMatch(formatted, /4\s*倍扣额/);
    assert.match(formatted, /plugin-beta/);
    assert.equal(formatted.includes('SECRET_TOKEN_XYZ'), false);
    assert.equal(formatted.includes('DEMO'), false);

    // 不存在的目录返回空报告
    const missing = auditInstalledPlugins(path.join(root, 'non-existent'));
    assert.equal(missing.exists, false);
    assert.equal(missing.totals.pluginCount, 0);

    // 子进程 CLI --json 验证
    const cliScript = path.join(REPO_ROOT, 'scripts', 'audit.mjs');
    await new Promise((resolve, reject) => {
      const cliRes = spawn(process.execPath, [cliScript, '--plugins-dir', pluginsDir, '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      cliRes.stdout.on('data', (d) => (stdout += d));
      cliRes.stderr.on('data', (d) => (stderr += d));
      cliRes.on('error', reject);
      cliRes.on('exit', (code) => {
        try {
          assert.equal(code, 0, stderr);
          const parsed = JSON.parse(stdout);
          assert.equal(parsed.totals.pluginCount, 2);
          assert.equal(parsed.totals.customAgentWarnings.length, 1);
          assert.equal(stdout.includes('SECRET_TOKEN_XYZ'), false);
          assert.equal(stdout.includes('DEMO'), false);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit & install: 正确识别 mcp_config.json 且 resolveNodeRuntime 兼容 agy-node', () => {
  const root = makeTempDir('agy-ctx-mcp-config-');
  try {
    const pluginsDir = path.join(root, 'plugins');
    const p1 = path.join(pluginsDir, 'native-mcp');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, 'plugin.json'), JSON.stringify({ name: 'native-mcp', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(
      path.join(p1, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { native_srv: { command: 'node', args: ['s.mjs'], env: { TOKEN: 'SECRET' } } } }),
      'utf8'
    );

    const report = auditInstalledPlugins(pluginsDir);
    assert.equal(report.totals.totalMcpServers, 1);
    assert.deepEqual(report.plugins[0].mcpServers, ['native_srv']);
    assert.equal(JSON.stringify(report).includes('SECRET'), false);

    const normal = resolveNodeRuntime({}, '/usr/bin/node');
    assert.deepEqual(normal, { hookExecPath: '/usr/bin/node' });
    const agyMode = resolveNodeRuntime(
      { ELECTRON_RUN_AS_NODE: '1', APPDATA: path.join(root, 'missing-appdata') },
      'C:\\Fake\\Antigravity.exe'
    );
    assert.equal(agyMode.hookExecPath, 'agy-node');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('默认 ~/.agy-ctx-guard 安装不在 hook 脚本首行硬编码路径', () => {
  const root = makeTempDir('agy-ctx-default-install-');
  try {
    const env = { ...process.env, HOME: root, USERPROFILE: root };
    delete env.AGY_CTX_GUARD_HOME;
    const targetDir = path.join(root, 'plugin-default');
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'install.mjs'), '--target', targetDir], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    assert.equal(res.status, 0, res.stderr);
    for (const hookName of ['hook-pre-invocation.mjs', 'hook-stop.mjs']) {
      const content = fs.readFileSync(path.join(targetDir, 'scripts', hookName), 'utf8');
      assert.equal(content.includes('AGY_CTX_GUARD_HOME ='), false, `${hookName} 不应硬编码默认路径`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('audit: MCP 缓存目录 Eager/Lazy Schema Token 统计、Hook 挂载数、符号链接防护与预警阈值', () => {
  const root = makeTempDir('agy-ctx-audit-mcp-cache-');
  try {
    const pluginsDir = path.join(root, 'plugins');
    const mcpCacheDir = path.join(root, 'mcp-cache');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(mcpCacheDir, { recursive: true });

    // 插件 A：1 个 eager 工具 + 1 个 lazy 工具 + instructions.md + 2 个 hook 挂载（忽略空数组）
    const pA = path.join(pluginsDir, 'plug-a');
    fs.mkdirSync(pA, { recursive: true });
    fs.writeFileSync(path.join(pA, 'plugin.json'), JSON.stringify({ name: 'plug-a', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(
      path.join(pA, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          srvA: {
            command: 'node',
            env: { SECRET: 'CACHE_TEST_SECRET_VALUE' },
            tools: {
              tool_eager: { eager: true },
              tool_lazy: { eager: false },
            },
          },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pA, 'hooks.json'),
      JSON.stringify({
        'plug-a': {
          PreInvocation: [{ type: 'command', command: 'echo pre' }],
          Stop: [{ type: 'command', command: 'echo stop' }],
          EmptyEvent: [],
        },
      }),
      'utf8'
    );

    const cacheA = path.join(mcpCacheDir, 'plug-a_srvA');
    fs.mkdirSync(cacheA, { recursive: true });
    const eagerJson = JSON.stringify({ name: 'tool_eager', description: '常驻工具定义'.repeat(8) });
    const lazyJson = JSON.stringify({ name: 'tool_lazy', description: '懒加载工具定义'.repeat(12) });
    const instrMd = '使用该服务器时的常驻指令说明';
    fs.writeFileSync(path.join(cacheA, 'tool_eager.json'), eagerJson, 'utf8');
    fs.writeFileSync(path.join(cacheA, 'tool_lazy.json'), lazyJson, 'utf8');
    fs.writeFileSync(path.join(cacheA, 'instructions.md'), instrMd, 'utf8');

    // 符号链接逃逸测试：外部 schema 不应计入
    const outsideSchema = path.join(root, 'outside.json');
    fs.writeFileSync(outsideSchema, JSON.stringify({ name: 'evil', description: 'x'.repeat(500) }), 'utf8');
    try {
      fs.symlinkSync(outsideSchema, path.join(cacheA, 'evil.json'));
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(err.code)) throw err;
    }

    // 未归属任何插件的独立 MCP 缓存目录（如 dsh-baton）不应混入统计
    const orphanCache = path.join(mcpCacheDir, 'orphan-srv');
    fs.mkdirSync(orphanCache, { recursive: true });
    fs.writeFileSync(path.join(orphanCache, 'orphan_tool.json'), '{"name":"orphan"}', 'utf8');

    const r1 = auditInstalledPlugins(pluginsDir, { mcpCacheDir, budgetTokens: 20000 });
    assert.equal(r1.totals.mcpCacheAvailable, true);
    assert.equal(r1.totals.totalMcpTools, 2);
    assert.equal(r1.totals.totalEagerMcpTools, 1);
    assert.equal(r1.totals.totalLazyMcpTools, 1);
    assert.equal(r1.totals.totalEagerMcpTokens, estimateTokens(eagerJson) + estimateTokens(instrMd));
    assert.equal(r1.totals.totalLazyMcpTokens, estimateTokens(lazyJson));
    assert.equal(r1.totals.totalHookPlugins, 1);
    assert.equal(r1.totals.totalHookHandlers, 2);
    assert.deepEqual(r1.healthWarnings, []);

    const plugAReport = r1.plugins.find((p) => p.dirName === 'plug-a');
    assert.equal(plugAReport.hookHandlers, 2);
    assert.equal(plugAReport.alwaysOnTokens, estimateTokens(eagerJson) + estimateTokens(instrMd));
    assert.equal(JSON.stringify(r1).includes('CACHE_TEST_SECRET_VALUE'), false);

    const formatted = formatAuditReport(r1);
    assert.match(formatted, /1 常驻 \+ 1 懒/);
    assert.match(formatted, /2 挂载/);

    // 传空 mcpCacheDir 时优雅兜底（仅按 mcp_config 计数，tokens 为 0，不报错）
    const rNoCache = auditInstalledPlugins(pluginsDir, { mcpCacheDir: '' });
    assert.equal(rNoCache.totals.mcpCacheAvailable, false);
    assert.equal(rNoCache.totals.totalEagerMcpTools, 1);
    assert.equal(rNoCache.totals.totalLazyMcpTools, 1);
    assert.equal(rNoCache.totals.totalEagerMcpTokens, 0);

    // 模拟 46 个 Eager 工具 + 9 个 Hook 插件触发健康告警
    for (let i = 1; i <= 9; i++) {
      const pBulk = path.join(pluginsDir, `bulk-${i}`);
      fs.mkdirSync(pBulk, { recursive: true });
      fs.writeFileSync(path.join(pBulk, 'plugin.json'), JSON.stringify({ name: `bulk-${i}` }), 'utf8');
      fs.writeFileSync(
        path.join(pBulk, 'hooks.json'),
        JSON.stringify({ Stop: [{ type: 'command', command: 'echo ok' }] }),
        'utf8'
      );
      const toolsMap = {};
      for (let k = 1; k <= 5; k++) {
        toolsMap[`t_${i}_${k}`] = { eager: true };
      }
      fs.writeFileSync(
        path.join(pBulk, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { [`srv${i}`]: { command: 'node', tools: toolsMap } } }),
        'utf8'
      );
    }
    const rWarn = auditInstalledPlugins(pluginsDir, { mcpCacheDir: '' });
    assert.equal(rWarn.totals.totalEagerMcpTools, 46);
    assert.equal(rWarn.totals.totalHookPlugins, 10);
    assert.ok(rWarn.healthWarnings.some((w) => w.includes('Eager 常驻 MCP 工具已达 46 个')));
    assert.ok(rWarn.healthWarnings.some((w) => w.includes('Hook 插件已达 10 个')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('guard: auto 路径探针仅查固定目录且显式开关/选项短路查询', (t) => {
  const profile = makeTempDir('agy-ctx-detect-');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const marker = path.join(profile, '.gemini', 'config', 'plugins', 'agy-memory');
  t.mock.method(os, 'homedir', () => profile);
  const queries = [];
  t.mock.method(fs, 'existsSync', (entry) => (queries.push(entry), entry === marker));

  const config = { integrations: { agyMemory: 'auto', billionContext: false } };
  assert.deepEqual(detectIntegrations(config), { hasAgyMemory: true, hasBillionContext: false });
  assert.deepEqual(queries, [marker]);
  queries.length = 0;
  for (const setting of [true, false]) {
    config.integrations.agyMemory = setting;
    assert.equal(detectIntegrations(config).hasAgyMemory, setting);
    assert.equal(detectIntegrations(config, { agyMemoryInstalled: !setting }).hasAgyMemory, !setting);
  }
  assert.deepEqual(queries, []);
});

test('hooks 子进程端到端: 坏配置红灯下按安装态切换交接文案且零泄露', (t) => {
  const root = makeTempDir('agy-ctx-handoff-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [profile, data] = ['profile', 'data'].map((n) => path.join(root, n));
  fs.mkdirSync(profile);
  fs.mkdirSync(data);
  const marker = path.join(profile, '.gemini', 'config', 'plugins', 'agy-memory');
  const [configPath, statusPath, statePath, transcriptPath, manifestPath] = [
    path.join(data, 'config.json'), path.join(data, 'latest-status.json'),
    path.join(data, 'state.json'), path.join(root, 'transcript.jsonl'), path.join(marker, 'plugin.json'),
  ];
  const canary = 'SYNTHETIC_PRIVATE_FIELD_HANDOFF';
  const damaged = Buffer.from(`{\r\n"test": "${canary}"`);
  const manifest = JSON.stringify({ name: 'agy-memory', fixture: canary });
  const transcript = [JSON.stringify(userStep(1, canary)), JSON.stringify(plannerStep(2, 'gemini-4', 6000, 360000))].join('\n') + '\n';
  fs.writeFileSync(configPath, damaged);
  fs.writeFileSync(transcriptPath, transcript);

  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: profile, USERPROFILE: profile, AGY_CTX_GUARD_HOME: data, TMPDIR: root, TEMP: root, TMP: root,
  };
  const runHook = (file, id) => {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', file)], {
      cwd: root, env, input: JSON.stringify({ conversationId: id, transcriptPath }),
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    return JSON.parse(res.stdout);
  };

  for (const present of [false, true]) {
    if (present) { fs.mkdirSync(marker, { recursive: true }); fs.writeFileSync(manifestPath, manifest); }
    const id = present ? 'case-present' : 'case-absent';
    const pre = runHook('hook-pre-invocation.mjs', id);
    assert.equal(pre.injectSteps.length, 1);
    const msg = pre.injectSteps[0].systemMessage;
    assert.equal(Object.hasOwn(msg, 'metadata'), false);
    assert.match(msg.systemMessage, /红色高负载区/);
    assert.equal(msg.systemMessage.includes('简明现状交接'), !present);
    assert.equal(msg.systemMessage.includes('3 要素'), !present);
    assert.equal(msg.systemMessage.includes('无需手写交接'), present);
    assert.equal(JSON.stringify(pre).includes(canary), false);
    // 独立证明 Stop 重建了快照，避免把 PreInvocation 留下的结果算给 Stop。
    fs.unlinkSync(statusPath);
    assert.deepEqual(runHook('hook-stop.mjs', id), {});
    const status = fs.readFileSync(statusPath, 'utf8');
    const snap = JSON.parse(status);
    assert.equal(snap.conversationId, id);
    assert.equal(snap.level, 'red');
    assert.deepEqual(snap.integrations, { hasAgyMemory: present, hasBillionContext: false });
    assert.equal(status.includes(canary), false);
    assert.equal(fs.readFileSync(statePath, 'utf8').includes(canary), false);
    assert.deepEqual(fs.readFileSync(configPath), damaged);
    assert.equal(fs.readFileSync(transcriptPath, 'utf8'), transcript);
  }
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifest);
});

test('audit: 统计 Skills 描述 Token、Eager 宿主包装税估算并忽略 hostConfig 中已禁用插件', () => {
  const root = makeTempDir('agy-ctx-audit-skills-disabled-');
  try {
    const pluginsDir = path.join(root, 'plugins');
    const hostConfigPath = path.join(root, 'config.json');

    // 已启用的纯 Skill 插件
    const pSkill = path.join(pluginsDir, 'skill-only');
    fs.mkdirSync(path.join(pSkill, 'skills', 'demo-skill'), { recursive: true });
    fs.writeFileSync(path.join(pSkill, 'plugin.json'), JSON.stringify({ name: 'skill-only', version: '1.0.0' }), 'utf8');
    const descText = '用于在构建界面与调优性能时提供专业工艺指南的按需技能描述。';
    fs.writeFileSync(
      path.join(pSkill, 'skills', 'demo-skill', 'SKILL.md'),
      `---\nname: demo-skill\ndescription: ${descText}\n---\n# 正文不计入常驻\n`,
      'utf8'
    );

    // 已禁用的规则+MCP插件（不应计入总常驻开销）
    const pOff = path.join(pluginsDir, 'disabled-plug');
    fs.mkdirSync(path.join(pOff, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(pOff, 'plugin.json'), JSON.stringify({ name: 'disabled-plug', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(path.join(pOff, 'rules', 'AGENTS.md'), '这里有一大段规则文本'.repeat(40), 'utf8');
    fs.writeFileSync(
      path.join(pOff, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { off_srv: { command: 'node', tools: { t1: { eager: true } } } } }),
      'utf8'
    );

    fs.writeFileSync(
      hostConfigPath,
      JSON.stringify({ plugins: { 'skill-only': { enabled: true }, 'disabled-plug': { enabled: false } } }),
      'utf8'
    );

    const report = auditInstalledPlugins(pluginsDir, { mcpCacheDir: '', hostConfigPath });
    assert.equal(report.totals.pluginCount, 2);
    assert.equal(report.totals.enabledPluginCount, 1);
    assert.equal(report.totals.disabledPluginCount, 1);
    assert.equal(report.totals.totalRuleTokens, 0, '已禁用插件的规则不应计入总常驻');
    assert.equal(report.totals.totalEagerMcpTools, 0, '已禁用插件的 Eager MCP 不应计入总常驻');
    assert.equal(report.totals.totalSkillDescTokens, estimateTokens(descText));
    assert.equal(report.totals.totalCombinedAlwaysOnTokens, estimateTokens(descText));
    assert.equal(report.totals.estimatedRealAlwaysOnTokens, estimateTokens(descText));

    const offItem = report.plugins.find((p) => p.dirName === 'disabled-plug');
    assert.equal(offItem.disabled, true);
    const formatted = formatAuditReport(report);
    assert.match(formatted, /含 1 个已禁用/);
    assert.match(formatted, /\[已禁用\]/);
    assert.match(formatted, /描述约 \d+ tok/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
