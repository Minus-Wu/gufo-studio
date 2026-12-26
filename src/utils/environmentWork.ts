import { useEffect } from 'react';

/** 目前環境中尚未完成的工作數量；環境關閉時工作台會卸載，這些工作會中斷並遺失結果。 */
let count = 0;
const listeners = new Set<() => void>();

const notify = () => listeners.forEach((listener) => listener());

export const hasEnvironmentWork = () => count > 0;

export const subscribeEnvironmentWork = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** 登記一項工作，完成並存檔後呼叫回傳的函式。 */
export function beginEnvironmentWork(): () => void {
  let ended = false;
  count += 1;
  if (count === 1) notify();
  return () => {
    if (ended) return;
    ended = true;
    count -= 1;
    if (count === 0) notify();
  };
}

/**
 * `active` 期間登記為進行中的工作。自動上鎖時會改以密碼畫面遮住內容，不關閉環境。
 * 會因卸載而中斷的生成都要登記，並涵蓋到結果存檔完成為止。
 */
export function useEnvironmentWork(active: boolean) {
  useEffect(() => (active ? beginEnvironmentWork() : undefined), [active]);
}
