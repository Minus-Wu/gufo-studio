/**
 * 等待 `promise`，但 `signal` 中止時立即以 AbortError 結束等待。
 *
 * 用於 Tauri `invoke` 這類無法取消的呼叫：後端工作仍會繼續執行，只是不再等待其結果。
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      // 結果已無人等待，避免之後失敗時成為未處理的 rejection
      promise.catch(() => {});
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
