import { useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useStudioStore } from '../store/useStudioStore';
import type { EngineRole } from '../types';
import { raceAbort } from './abort';
import { translate } from './i18n';
import { forgetAcceptedShortage } from './imageMemory';
import { isOlderVersion } from './modelHelpers';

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

/** 取消生圖或生圖失敗後的引擎重新啟動；沒有進行中的重新啟動時為 null。不會 reject。 */
export const pendingImageRecovery = () => recovery;

/** 引擎是否正因取消或失敗而重新啟動；由對話或其他生圖頁觸發時也會更新。 */
export const useImageRecovering = () => useSyncExternalStore(subscribe, () => recovery !== null);

/** 引擎因取消或失敗而重新啟動時，等它完成再送出請求，否則請求會送到即將終止的程序。 */
export async function waitForImageRecovery(signal: AbortSignal): Promise<void> {
  if (recovery) await raceAbort(recovery, signal);
}

/** 這些錯誤發生在引擎運算途中；參數錯誤（400）與找不到模型（404）不影響之後的請求。 */
const ENGINE_FAILURE_CODES: unknown[] = [
  'image_generation_failed',
  'insufficient_gpu_memory',
  'device_lost',
];

/** 引擎在生圖途中失敗，正在重新啟動。 */
export class ImageEngineError extends Error {
  constructor(
    message: string,
    readonly recovery: Promise<ImageRecovery>,
  ) {
    super(message);
    this.name = 'ImageEngineError';
  }
}

/**
 * 判斷目前的 Gufo 版本是否仍受 #2377 影響（取消或一般失敗後鎖死，須重啟引擎）。
 * - Gufo v0.45.0（PR #2393）已在 Windows 上修正 #2377。
 * - 偵測不到版本號或版本 < 0.45.0 時保守維持自動重啟。
 */
function needsImageRestartOnCancelOrFailure(): boolean {
  const version = useStudioStore.getState().gufoInfo?.version;
  if (!version) return true;
  return isOlderVersion(version, '0.45.0');
}

/** 引擎途中失敗時回傳錯誤代碼與訊息；其他回應回傳 null，由呼叫端處理。 */
async function readEngineFailure(
  response: Response,
): Promise<{ code: string; message: string } | null> {
  if (response.ok) return null;
  const body = (await response.clone().json().catch(() => null)) as {
    error?: { code?: unknown; message?: unknown };
  } | null;
  const error = body?.error;
  if (!ENGINE_FAILURE_CODES.includes(error?.code)) return null;
  return {
    code: String(error?.code),
    message: `HTTP ${response.status}: ${error?.message || error?.code}`,
  };
}

type RecoveryReason = 'cancelled' | 'failed';

function startRecovery(
  role: EngineRole,
  pid: number | null,
  reason: RecoveryReason,
): Promise<ImageRecovery> {
  const current = restartEngine(role, pid, reason).finally(() => {
    if (recovery === current) setRecovery(null);
  });
  setRecovery(current);
  return current;
}

async function restartEngine(
  role: EngineRole,
  pid: number | null,
  reason: RecoveryReason,
): Promise<ImageRecovery> {
  const { refreshEngine, refreshPrimaryStatus } = useStudioStore.getState();
  let result: ImageRecovery;
  try {
    const outcome = await invoke<ImageRecovery['outcome']>('restart_image_engine', {
      role,
      pid,
      reason,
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
 * 舊版 Windows gufo（< v0.45.0）在生圖途中遇到用戶端中斷或任何錯誤時，不會釋放模型的鎖，
 * 之後的生圖請求都會永遠等待或立刻失敗，所以要重新啟動引擎：https://github.com/gufo-org/gufo/issues/2377
 * Gufo v0.45.0（PR #2393）已修正該問題，但 `device_lost`（PR #2440）仍代表 GPU context 遺失，
 * 因此任何版本遇到 `device_lost` 都會重新啟動引擎。
 *
 * 引擎途中失敗時拋出 `ImageEngineError`；其他錯誤回應（例如參數錯誤）仍照常回傳。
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
    const response = await fetch(url, init);
    const failure = await readEngineFailure(response);
    if (failure === null) return response;
    // 失敗常因記憶體不足，下次生成前要重新詢問
    forgetAcceptedShortage();
    const hint = translate(useStudioStore.getState().locale, 'image.failedHint');
    const shouldRestart =
      failure.code === 'device_lost' || needsImageRestartOnCancelOrFailure();
    const recoveryPromise = shouldRestart
      ? startRecovery(role, pid, 'failed')
      : Promise.resolve<ImageRecovery>({ outcome: 'not_needed' });
    throw new ImageEngineError(`${failure.message}\n${hint}`, recoveryPromise);
  } catch (err) {
    // 前面還有請求時，這一個仍在排隊；取消它不影響引擎，重新啟動反而會中斷正在生成的請求
    if (
      init.signal.aborted &&
      inFlight[0] === id &&
      needsImageRestartOnCancelOrFailure()
    ) {
      startRecovery(role, pid, 'cancelled');
    }
    throw err;
  } finally {
    inFlight.splice(inFlight.indexOf(id), 1);
  }
}
