/**
 * Hook 进程公共 IO：解析完整 JSON 即返回（不依赖宿主关闭 stdin），带字节上限防护，输出后释放监听器。
 */

const MAX_STDIN_BYTES = 2 * 1024 * 1024;

function parsePayload(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读取 hook stdin 载荷：每个 chunk 后尝试解析，一旦得到完整 JSON 对象立即返回。
 * @param {number} [timeoutMs]
 * @returns {Promise<object>}
 */
export function readHookStdin(timeoutMs = 1200) {
  return new Promise((resolve) => {
    let data = '';
    let bytes = 0;
    let settled = false;
    let timer = null;

    const onData = (chunk) => {
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      bytes += chunkBytes;
      if (bytes > MAX_STDIN_BYTES) {
        data = '';
        finish();
        return;
      }
      data += chunk;
      try {
        const parsed = JSON.parse(data.trim());
        if (parsed && typeof parsed === 'object') finish();
      } catch {
        // 尚未收齐，继续等待
      }
    };

    const onEnd = () => finish();
    const onError = () => finish();

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        process.stdin.off('data', onData);
        process.stdin.off('end', onEnd);
        process.stdin.off('error', onError);
      } catch {
        // 忽略清理监听器异常
      }
      resolve(parsePayload(data));
    };

    timer = setTimeout(finish, timeoutMs);
    timer.unref();

    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', onData);
      process.stdin.on('end', onEnd);
      process.stdin.on('error', onError);
    } catch {
      finish();
    }
  });
}

/**
 * 输出 hook 结果并释放 stdin，保证宿主不关闭 stdin 时进程也能自然退出。
 * @param {object} outputObj
 */
export function finishHook(outputObj) {
  process.stdout.write(JSON.stringify(outputObj ?? {}));
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {
    // 忽略释放失败
  }
}
