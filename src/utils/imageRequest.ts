import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useStudioStore } from '../store/useStudioStore';
import type { EngineRole } from '../types';
import { raceAbort } from './abort';

export interface ImageRecovery {
  /** `manual` 代表引擎不是由本程式啟動，需要使用者自行重新啟動。 */
  outcome: 'restarted' | 'not_needed' | 'manual' | 'failed';
  error?: string;
}

/** 已送出、尚未收到回應的生圖請求，依送出順序排列；引擎一次只處理一個。 */
const inFlight: symbol[] = [];
let recovery: Promise<ImageRecovery> | null = null;
const listeners = new Set<() => void>();

function setRecovery(next: Promise<ImageRecovery> | null) {
  recovery = next;
  listeners.forEach((notify) => notify());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** 取消生圖後的引擎重新啟動；沒有進行中的重新啟動時為 null。不會 reject。 */
export const pendingImageRecovery = () => recovery;

/** 引擎是否正因取消而重新啟動；從對話或其他生圖頁取消時也會更新。 */
export const useImageRecovering = () => useSyncExternalStore(subscribe, () => recovery !== null);

/** 引擎因取消而重新啟動時，等它完成再送出請求，否則請求會送到即將終止的程序。 */
export async function waitForImageRecovery(signal: AbortSignal): Promise<void> {
  if (recovery) await raceAbort(recovery, signal);
}

async function restartEngine(role: EngineRole, pid: number | null): Promise<ImageRecovery> {
  const { refreshEngine, refreshPrimaryStatus } = useStudioStore.getState();
  let result: ImageRecovery;
  try {
    const outcome = await invoke<ImageRecovery['outcome']>('restart_engine_after_cancel', {
      role,
      pid,
    });
    result = { outcome };
  } catch (error) {
    result = { outcome: 'failed', error: String(error) };
  }
  // 之後的請求依 store 的狀態決定送往何處
  await (role === 'primary' ? refreshPrimaryStatus() : refreshEngine(role)).catch(() => {});
  return result;
}

/**
 * 送出生圖請求。所有生圖請求都要經過這裡。
 *
 * Windows 版 gufo 在生圖途中遇到用戶端中斷時，不會釋放模型的鎖，之後的生圖請求都會永遠等待，
 * 所以取消後要重新啟動引擎：https://github.com/gufo-org/gufo/issues/2377
 */
export async function sendImageRequest(
  role: EngineRole,
  url: string,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const { status, engines } = useStudioStore.getState();
  const pid = (role === 'primary' ? status.pid : engines[role].pid) ?? null;
  const id = Symbol();
  inFlight.push(id);
  try {
    // 引擎完成後才會送出回應標頭，所以在這之前中止就代表仍在生成
    return await fetch(url, init);
  } catch (err) {
    // 前面還有請求時，這一個仍在排隊；取消它不影響引擎，重新啟動反而會中斷正在生成的請求
    if (init.signal.aborted && inFlight[0] === id) {
      const current = restartEngine(role, pid).finally(() => {
        if (recovery === current) setRecovery(null);
      });
      setRecovery(current);
    }
    throw err;
  } finally {
    inFlight.splice(inFlight.indexOf(id), 1);
  }
}
