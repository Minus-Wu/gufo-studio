import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline/promises';

export function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.win32.resolve(p).replace(/\\+$/, '').toLowerCase();
}

/**
 * 解析 PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json` 輸出。
 * 僅將執行檔路徑完全相符 `targetExe` 的程序列入 `exactPids`，
 * 避免誤關 `src-tauri/target/debug/gufo-studio.exe` 或其他位置的同名程式。
 */
export function parseCimProcesses(rawJson, targetExe) {
  const trimmed = (rawJson ?? '').trim();
  if (!trimmed) {
    return { exactPids: [], unknownPathPids: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { exactPids: [], unknownPathPids: [] };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const expected = normalizeWinPath(targetExe);
  const exactPids = [];
  const unknownPathPids = [];

  for (const item of list) {
    const pid = Number(item?.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const exePath = typeof item?.ExecutablePath === 'string' ? item.ExecutablePath.trim() : '';
    if (!exePath) {
      unknownPathPids.push(pid);
    } else if (normalizeWinPath(exePath) === expected) {
      exactPids.push(pid);
    }
  }
  return { exactPids, unknownPathPids };
}

export function findRunningTargetProcesses(
  targetExe,
  execFn = execFileSync,
  platform = process.platform,
) {
  if (platform !== 'win32') {
    return { exactPids: [], unknownPathPids: [] };
  }
  const psCommand =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
    "Get-CimInstance Win32_Process -Filter \"Name='gufo-studio.exe'\" | " +
    'Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress';
  try {
    const stdout = execFn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', psCommand],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return parseCimProcesses(String(stdout ?? ''), targetExe);
  } catch {
    return { exactPids: [], unknownPathPids: [] };
  }
}

/**
 * 透過 Windows Forms MessageBox 跳出確認視窗（預設按鈕為「否」）。
 * 標題與內文經由環境變數傳入，避免 shell 跳脫風險。
 */
export function showWindowsConfirmDialog({ title, message }, spawnFn = spawnSync) {
  const psCommand =
    'Add-Type -AssemblyName System.Windows.Forms; ' +
    '$res = [System.Windows.Forms.MessageBox]::Show(' +
    '$env:GUFO_CONFIRM_MSG, ' +
    '$env:GUFO_CONFIRM_TITLE, ' +
    '[System.Windows.Forms.MessageBoxButtons]::YesNo, ' +
    '[System.Windows.Forms.MessageBoxIcon]::Warning, ' +
    '[System.Windows.Forms.MessageBoxDefaultButton]::Button2, ' +
    '[System.Windows.Forms.MessageBoxOptions]::DefaultDesktopOnly' +
    '); ' +
    'Write-Output $res';
  try {
    const result = spawnFn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', psCommand],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          GUFO_CONFIRM_TITLE: title,
          GUFO_CONFIRM_MSG: message,
        },
      },
    );
    if (result.error || result.status !== 0) {
      return 'unavailable';
    }
    const token = String(result.stdout ?? '').trim().toUpperCase();
    if (token === 'YES') return 'yes';
    if (token === 'NO') return 'no';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function promptTerminalConfirm(
  question,
  { isTTY = Boolean(process.stdin.isTTY), askFn } = {},
) {
  if (!isTTY && !askFn) return false;
  if (askFn) {
    const answer = String(await askFn(question)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

export function buildCloseConfirmMessage(targetExe, pids = []) {
  const pidLine = pids.length > 0 ? `\nPID：${pids.join(', ')}` : '';
  return (
    '偵測到 Gufo Studio 正在執行中：\n' +
    `${targetExe}${pidLine}\n\n` +
    '覆寫單一執行檔前必須先關閉它，關閉時也會一併停止由它啟動的背景引擎。\n\n' +
    '是否現在關閉 Gufo Studio 並繼續覆寫？'
  );
}

export async function confirmCloseRunningApp({
  targetExe,
  pids = [],
  platform = process.platform,
  showDialogFn = showWindowsConfirmDialog,
  promptTerminalFn = promptTerminalConfirm,
  isTTY = Boolean(process.stdin.isTTY),
  error = console.error,
}) {
  const title = 'Gufo Studio 打包確認';
  const message = buildCloseConfirmMessage(targetExe, pids);

  if (platform === 'win32') {
    const dialogResult = showDialogFn({ title, message });
    if (dialogResult === 'yes') return true;
    if (dialogResult === 'no') return false;
  }

  if (isTTY) {
    return promptTerminalFn(`${message}\n請輸入 [y/N]：`, { isTTY });
  }

  error('❌ 無法顯示確認視窗，且目前不是互動式終端機；已取消覆寫。');
  error('   請先自行關閉 Gufo Studio 後重試，或加上 --force 直接關閉並覆寫。');
  return false;
}

/** 僅依指定 PID 終止目標 `gufo-studio.exe` 程序樹（含其子程序，絕不使用 /IM gufo.exe）。 */
export function closeTargetProcesses(pids, execFn = execFileSync) {
  for (const pid of pids) {
    try {
      execFn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // 程序可能已在確認期間自行退出
    }
  }
}

export function copyWithRetry(src, dst, retries = 10, delayMs = 250) {
  for (let i = 0; i <= retries; i++) {
    try {
      fs.copyFileSync(src, dst);
      return;
    } catch (err) {
      if ((err.code === 'EBUSY' || err.code === 'EPERM') && i < retries) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        continue;
      }
      throw err;
    }
  }
}

function isLockError(err) {
  return err?.code === 'EBUSY' || err?.code === 'EPERM';
}

export async function copyExecutableWithConfirmation({
  sourceExe,
  targetExe,
  forceKill = false,
  copyWithRetryFn = copyWithRetry,
  findRunningFn = findRunningTargetProcesses,
  confirmFn = confirmCloseRunningApp,
  closePidsFn = closeTargetProcesses,
  closeFallbackImageFn = () => {
    try {
      execFileSync('taskkill', ['/F', '/IM', 'gufo-studio.exe'], { stdio: 'ignore' });
    } catch {
      // 忽略未運行的情況
    }
  },
  log = console.log,
  error = console.error,
}) {
  const initial = findRunningFn(targetExe);

  if (initial.exactPids.length > 0) {
    if (!forceKill) {
      log(`⚠️ 偵測到執行中的目標程式（PID: ${initial.exactPids.join(', ')}），等待使用者確認是否關閉...`);
      const confirmed = await confirmFn({ targetExe, pids: initial.exactPids, error });
      if (!confirmed) {
        return { copied: false, cancelled: true, closedPids: [] };
      }
    } else {
      log(`⚠️ 已指定 --force，正在關閉執行中的目標程式（PID: ${initial.exactPids.join(', ')}）...`);
    }
    closePidsFn(initial.exactPids);
    copyWithRetryFn(sourceExe, targetExe, 20, 250);
    return { copied: true, cancelled: false, closedPids: initial.exactPids };
  }

  try {
    copyWithRetryFn(sourceExe, targetExe, 2, 200);
    return { copied: true, cancelled: false, closedPids: [] };
  } catch (err) {
    if (!isLockError(err)) {
      throw err;
    }
  }

  const recheck = findRunningFn(targetExe);
  const pidsToClose =
    recheck.exactPids.length > 0 ? recheck.exactPids : recheck.unknownPathPids;

  if (!forceKill) {
    log('⚠️ 目標檔案被鎖定，正在跳出確認視窗詢問是否關閉執行中的 Gufo Studio...');
    const confirmed = await confirmFn({ targetExe, pids: pidsToClose, error });
    if (!confirmed) {
      return { copied: false, cancelled: true, closedPids: [] };
    }
  } else {
    log('⚠️ 已指定 --force，正在關閉鎖定檔案的 gufo-studio.exe...');
  }

  if (pidsToClose.length > 0) {
    closePidsFn(pidsToClose);
  } else {
    // 僅在已確認且查無具體 PID 時，退回結束 gufo-studio.exe（絕不觸碰 gufo.exe）
    closeFallbackImageFn();
  }
  copyWithRetryFn(sourceExe, targetExe, 20, 250);
  return { copied: true, cancelled: false, closedPids: pidsToClose };
}
