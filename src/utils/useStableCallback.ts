import { useCallback, useLayoutEffect, useRef } from 'react';

/**
 * 回傳參考固定的函式，呼叫時一律執行最新的 `fn`，讓 `React.memo` 子元件不必因函式改變而重繪。
 * 只能在事件處理中呼叫，不可在渲染期間呼叫。
 */
export function useStableCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(fn);
  // 用 useLayoutEffect 而非 useEffect：畫面更新後、使用者可能點擊前就要換成新的函式
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
