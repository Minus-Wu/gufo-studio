import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeTargetProcesses,
  confirmCloseRunningApp,
  copyExecutableWithConfirmation,
  parseCimProcesses,
} from '../portable-process.mjs';

const TARGET = 'D:\\Code\\Minus-Wu\\gufo-studio\\dist-portable\\gufo-studio.exe';
const SOURCE = 'D:\\Code\\Minus-Wu\\gufo-studio\\src-tauri\\target\\release\\gufo-studio.exe';

test('parseCimProcesses matches exact target path case-insensitively and ignores debug exe', () => {
  assert.deepEqual(parseCimProcesses('', TARGET), { exactPids: [], unknownPathPids: [] });

  const single = JSON.stringify({
    ProcessId: 1234,
    ExecutablePath: 'd:\\code\\minus-wu\\gufo-studio\\dist-portable\\gufo-studio.exe',
  });
  assert.deepEqual(parseCimProcesses(single, TARGET), { exactPids: [1234], unknownPathPids: [] });

  const list = JSON.stringify([
    { ProcessId: 111, ExecutablePath: 'D:\\Code\\Minus-Wu\\gufo-studio\\src-tauri\\target\\debug\\gufo-studio.exe' },
    { ProcessId: 222, ExecutablePath: TARGET },
    { ProcessId: 333, ExecutablePath: null },
  ]);
  assert.deepEqual(parseCimProcesses(list, TARGET), { exactPids: [222], unknownPathPids: [333] });
});

test('closeTargetProcesses kills only specified PIDs with /PID /T /F', () => {
  const calls = [];
  closeTargetProcesses([4321, 8765], (cmd, args) => calls.push([cmd, args]));
  assert.deepEqual(calls, [
    ['taskkill', ['/PID', '4321', '/T', '/F']],
    ['taskkill', ['/PID', '8765', '/T', '/F']],
  ]);
});

test('copyExecutableWithConfirmation copies directly when target is not running', async () => {
  let copied = false;
  let prompted = false;
  let closed = [];

  const res = await copyExecutableWithConfirmation({
    sourceExe: SOURCE,
    targetExe: TARGET,
    findRunningFn: () => ({ exactPids: [], unknownPathPids: [] }),
    copyWithRetryFn: () => {
      copied = true;
    },
    confirmFn: async () => {
      prompted = true;
      return false;
    },
    closePidsFn: (pids) => {
      closed = pids;
    },
    log: () => {},
  });

  assert.deepEqual(res, { copied: true, cancelled: false, closedPids: [] });
  assert.equal(copied, true);
  assert.equal(prompted, false);
  assert.deepEqual(closed, []);
});

test('copyExecutableWithConfirmation prompts, closes PIDs, and copies when confirmed', async () => {
  const events = [];
  const res = await copyExecutableWithConfirmation({
    sourceExe: SOURCE,
    targetExe: TARGET,
    findRunningFn: () => ({ exactPids: [9001], unknownPathPids: [] }),
    confirmFn: async ({ pids }) => {
      events.push(['confirm', pids]);
      return true;
    },
    closePidsFn: (pids) => events.push(['close', pids]),
    copyWithRetryFn: () => events.push(['copy']),
    log: () => {},
  });

  assert.deepEqual(res, { copied: true, cancelled: false, closedPids: [9001] });
  assert.deepEqual(events, [
    ['confirm', [9001]],
    ['close', [9001]],
    ['copy'],
  ]);
});

test('copyExecutableWithConfirmation cancels cleanly when user declines closing running app', async () => {
  let closed = false;
  let copied = false;

  const res = await copyExecutableWithConfirmation({
    sourceExe: SOURCE,
    targetExe: TARGET,
    findRunningFn: () => ({ exactPids: [9002], unknownPathPids: [] }),
    confirmFn: async () => false,
    closePidsFn: () => {
      closed = true;
    },
    copyWithRetryFn: () => {
      copied = true;
    },
    log: () => {},
  });

  assert.deepEqual(res, { copied: false, cancelled: true, closedPids: [] });
  assert.equal(closed, false);
  assert.equal(copied, false);
});

test('copyExecutableWithConfirmation falls back to prompt on EBUSY lock and skips prompt with --force', async () => {
  let attempt = 0;
  let closed = [];
  let confirmed = false;

  const lockedRes = await copyExecutableWithConfirmation({
    sourceExe: SOURCE,
    targetExe: TARGET,
    findRunningFn: () => {
      attempt += 1;
      return attempt === 1
        ? { exactPids: [], unknownPathPids: [] }
        : { exactPids: [], unknownPathPids: [7777] };
    },
    copyWithRetryFn: () => {
      if (attempt === 1) {
        const err = new Error('locked');
        err.code = 'EBUSY';
        throw err;
      }
    },
    confirmFn: async ({ pids }) => {
      confirmed = true;
      assert.deepEqual(pids, [7777]);
      return true;
    },
    closePidsFn: (pids) => {
      closed = pids;
    },
    log: () => {},
  });
  assert.equal(confirmed, true);
  assert.deepEqual(closed, [7777]);
  assert.equal(lockedRes.copied, true);

  let forcePrompted = false;
  let forceClosed = [];
  const forceRes = await copyExecutableWithConfirmation({
    sourceExe: SOURCE,
    targetExe: TARGET,
    forceKill: true,
    findRunningFn: () => ({ exactPids: [5555], unknownPathPids: [] }),
    confirmFn: async () => {
      forcePrompted = true;
      return false;
    },
    closePidsFn: (pids) => {
      forceClosed = pids;
    },
    copyWithRetryFn: () => {},
    log: () => {},
  });
  assert.equal(forcePrompted, false);
  assert.deepEqual(forceClosed, [5555]);
  assert.equal(forceRes.copied, true);
});

test('confirmCloseRunningApp falls back to terminal y/N when MessageBox is unavailable', async () => {
  const yes = await confirmCloseRunningApp({
    targetExe: TARGET,
    pids: [123],
    platform: 'win32',
    isTTY: true,
    showDialogFn: () => 'unavailable',
    promptTerminalFn: async () => true,
    error: () => {},
  });
  assert.equal(yes, true);

  const noDesktopNoTty = await confirmCloseRunningApp({
    targetExe: TARGET,
    pids: [123],
    platform: 'win32',
    isTTY: false,
    showDialogFn: () => 'unavailable',
    promptTerminalFn: async () => true,
    error: () => {},
  });
  assert.equal(noDesktopNoTty, false);
});
