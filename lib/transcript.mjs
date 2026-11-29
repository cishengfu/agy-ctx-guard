import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TAIL_BYTES = 256 * 1024;
const FALLBACK_TAIL_BYTES = 1024 * 1024;

function readTailText(filePath, maxBytes) {
  if (process.platform === 'win32' && /^\\\\[?.]\\/.test(path.normalize(filePath))) {
    return '';
  }
  let fd;
  try {
    if (!fs.statSync(filePath).isFile()) return '';
    // 即便路径在 stat 后被换成 FIFO，POSIX 打开时也不会等待写端。
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size) return '';
    const readLen = Math.min(stat.size, maxBytes);
    const offset = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

function parseMetricsFromText(text) {
  const lines = text.split(/\r?\n/);
  let latestPlanner = null;
  let lastUserStep = -1;
  let userTurnsInWindow = 0;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'USER_INPUT') {
      userTurnsInWindow++;
      if (lastUserStep < 0 && Number.isFinite(Number(obj.step_index))) {
        lastUserStep = Number(obj.step_index);
      }
    }

    if (!latestPlanner && (obj.input_tokens != null || obj.cache_read_tokens != null)) {
      const inputTokens = Math.max(0, Number(obj.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens) || 0);
      const outputTokens = Math.max(0, Number(obj.output_tokens) || 0);
      const currentContextTokens = inputTokens + cacheReadTokens;
      latestPlanner = {
        model: typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : 'unknown',
        stepIndex: Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : -1,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        currentContextTokens,
        cacheHitRate: currentContextTokens > 0 ? cacheReadTokens / currentContextTokens : 0,
        createdAt: typeof obj.created_at === 'string' ? obj.created_at : '',
      };
    }
  }

  return latestPlanner
    ? {
        ...latestPlanner,
        lastUserStep,
        userTurnsInWindow,
      }
    : null;
}

/**
 * 从 Antigravity transcriptPath（如 transcript.jsonl / transcript_full.jsonl）尾部毫秒级读取最新真实 Token 指标。
 * @param {string} transcriptPath
 * @param {{ tailBytes?: number, fallbackTailBytes?: number }} [opts]
 */
export function readLatestContextMetrics(transcriptPath, opts = {}) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return null;
  try {
    const primaryBytes = Number(opts.tailBytes) > 0 ? Number(opts.tailBytes) : DEFAULT_TAIL_BYTES;
    const fallbackBytes =
      Number(opts.fallbackTailBytes) > 0 ? Number(opts.fallbackTailBytes) : FALLBACK_TAIL_BYTES;

    const firstText = readTailText(transcriptPath, primaryBytes);
    if (!firstText) return null;
    const firstParsed = parseMetricsFromText(firstText);
    if (firstParsed) return firstParsed;

    if (fallbackBytes > primaryBytes) {
      const deeperText = readTailText(transcriptPath, fallbackBytes);
      return deeperText ? parseMetricsFromText(deeperText) : null;
    }
    return null;
  } catch {
    return null;
  }
}
