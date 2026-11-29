import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLatestContextMetrics } from '../lib/transcript.mjs';

// 使用测试自身的路径作占位符。文件类型和文件描述符均由 mock 提供。
const fixture = fileURLToPath(import.meta.url);

test('转录路径为特殊文件时直接返回，不打开文件', (t) => {
  t.mock.method(fs, 'statSync', () => ({ isFile: () => false }));
  const open = t.mock.method(fs, 'openSync', () => { throw new Error('不应打开'); });
  assert.equal(readLatestContextMetrics(fixture), null);
  assert.equal(open.mock.callCount(), 0);
});

test('打开转录时使用非阻塞只读标志，实际描述符属于特殊文件时关闭并返回', (t) => {
  const fd = 123;
  t.mock.method(fs, 'statSync', () => ({ isFile: () => true }));
  const open = t.mock.method(fs, 'openSync', () => fd);
  const stat = t.mock.method(fs, 'fstatSync', () => ({ isFile: () => false }));
  const read = t.mock.method(fs, 'readSync', () => { throw new Error('不应读取'); });
  const close = t.mock.method(fs, 'closeSync', () => {});

  assert.equal(readLatestContextMetrics(fixture), null);
  assert.equal(open.mock.callCount(), 1);
  const expectedFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  assert.deepEqual(open.mock.calls[0].arguments, [fixture, expectedFlags]);
  assert.deepEqual(stat.mock.calls[0].arguments, [fd]);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(close.mock.calls[0].arguments, [fd]);
});
