import fs from 'node:fs';
import path from 'node:path';

const lockWaitWord = new Int32Array(new SharedArrayBuffer(4));
const processStart = Math.round(performance.timeOrigin);
const ownerMarker = `.agy-owner-${process.pid}-${processStart}`;

function releaseStateLock(lockDir, ownerName, oldOwnerText) {
  try {
    if (ownerName) {
      const entries = fs.readdirSync(lockDir);
      if (entries.length !== 1 || entries[0] !== ownerName) return;
      const marker = path.join(lockDir, ownerName);
      if (ownerName === 'owner.json') {
        if (!fs.lstatSync(marker).isFile() || fs.readFileSync(marker, 'utf8') !== oldOwnerText) return;
        fs.unlinkSync(marker);
      } else {
        if (!fs.lstatSync(marker).isDirectory()) return;
        fs.rmdirSync(marker);
      }
    }
    fs.rmdirSync(lockDir); // 只移除空目录。
  } catch {
    // 目录已被处理或仍有其他内容，保留现场。
  }
}

function cleanStaleStateLock(lockDir, staleMs = 5000) {
  try {
    const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return;
    const entries = fs.readdirSync(lockDir);
    if (!entries.length) {
      if (Date.now() - stat.mtimeMs >= staleMs) releaseStateLock(lockDir);
      return;
    }
    if (entries.length !== 1) return;
    const [name] = entries;
    const marker = path.join(lockDir, name);
    let oldOwnerText;
    let pid, started;
    if (name === 'owner.json') {
      if (!fs.lstatSync(marker).isFile()) return;
      oldOwnerText = fs.readFileSync(marker, 'utf8');
      const owner = JSON.parse(oldOwnerText);
      if (!owner || Object.keys(owner).length !== 2) return;
      ({ pid, started } = owner);
    } else {
      const match = /^\.agy-owner-(\d+)-(\d+)$/.exec(name);
      if (!match || !fs.lstatSync(marker).isDirectory()) return;
      pid = Number(match[1]);
      started = Number(match[2]);
    }
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(started) || started <= 0) return;
    if (pid === process.pid) {
      if (started !== processStart) releaseStateLock(lockDir, name, oldOwnerText);
      return;
    }
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') releaseStateLock(lockDir, name, oldOwnerText);
    }
  } catch {
    // 外来、未写完或暂不可读的锁不删除。本次 Hook 仍可计算提醒。
  }
}

export function runWithStateLock(dataDir, fn, timeoutMs = 300) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockDir = path.join(dataDir, '.state.lock');
  const deadline = performance.now() + timeoutMs;
  let acquired = false;

  while (performance.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') break;
    }
    cleanStaleStateLock(lockDir);
    Atomics.wait(lockWaitWord, 0, 0, 10);
  }

  if (!acquired) {
    return fn(false);
  }

  try {
    fs.mkdirSync(path.join(lockDir, ownerMarker));
  } catch {
    releaseStateLock(lockDir);
    return fn(false);
  }

  try {
    return fn(true);
  } finally {
    releaseStateLock(lockDir, ownerMarker);
  }
}
