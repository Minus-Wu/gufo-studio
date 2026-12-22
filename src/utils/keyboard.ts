import type { KeyboardEvent } from 'react';

/** 輸入法組字中的按鍵（例如選字的 Enter）不應觸發送出等操作；229 是部分輸入法的替代訊號。 */
export function isImeComposing(e: KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}
