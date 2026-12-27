/** 提示詞歷史紀錄上限。 */
export const DEFAULT_PROMPT_HISTORY_LIMIT = 50;

/** 連續手動輸入合併為單一步驟的時間窗（毫秒）。 */
export const DEFAULT_TYPING_MERGE_MS = 800;

/** 單次手動輸入字數變化超過此門檻時，視為大量貼上／刪除並獨立記錄一步。 */
export const DEFAULT_BULK_CHANGE_THRESHOLD = 20;

export type PromptEditSource = 'typing' | 'discrete';

export interface PromptHistoryState {
  past: string[];
  present: string;
  future: string[];
  lastSource: PromptEditSource | null;
  lastChangedAt: number;
}

export interface PromptHistoryOptions {
  maxEntries?: number;
  mergeWindowMs?: number;
  bulkThreshold?: number;
}

export function createPromptHistory(initialValue = ''): PromptHistoryState {
  return {
    past: [],
    present: initialValue,
    future: [],
    lastSource: null,
    lastChangedAt: 0,
  };
}

/** 記錄一次提示詞變更；連續小幅手動輸入會合併，AI 潤飾與預設套用等離散操作則獨立成步。 */
export function recordPromptChange(
  state: PromptHistoryState,
  nextValue: string,
  source: PromptEditSource,
  now = Date.now(),
  options: PromptHistoryOptions = {},
): PromptHistoryState {
  if (nextValue === state.present) return state;

  const maxEntries = options.maxEntries ?? DEFAULT_PROMPT_HISTORY_LIMIT;
  const mergeWindowMs = options.mergeWindowMs ?? DEFAULT_TYPING_MERGE_MS;
  const bulkThreshold = options.bulkThreshold ?? DEFAULT_BULK_CHANGE_THRESHOLD;

  const canMerge =
    source === 'typing' &&
    state.lastSource === 'typing' &&
    now - state.lastChangedAt <= mergeWindowMs &&
    state.present !== '' &&
    nextValue !== '' &&
    Math.abs(nextValue.length - state.present.length) <= bulkThreshold;

  if (canMerge) {
    return {
      past: state.past,
      present: nextValue,
      future: [],
      lastSource: 'typing',
      lastChangedAt: now,
    };
  }

  const nextPast =
    maxEntries > 0 ? [...state.past, state.present].slice(-maxEntries) : [];

  return {
    past: nextPast,
    present: nextValue,
    future: [],
    lastSource: source,
    lastChangedAt: now,
  };
}

/** 復原至上一個提示詞狀態。 */
export function undoPromptHistory(
  state: PromptHistoryState,
  maxEntries = DEFAULT_PROMPT_HISTORY_LIMIT,
): PromptHistoryState {
  if (state.past.length === 0) return state;

  const previous = state.past[state.past.length - 1];
  const nextFuture =
    maxEntries > 0 ? [state.present, ...state.future].slice(0, maxEntries) : [];

  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: nextFuture,
    lastSource: null,
    lastChangedAt: 0,
  };
}

/** 重做至下一個提示詞狀態。 */
export function redoPromptHistory(
  state: PromptHistoryState,
  maxEntries = DEFAULT_PROMPT_HISTORY_LIMIT,
): PromptHistoryState {
  if (state.future.length === 0) return state;

  const [next, ...restFuture] = state.future;
  const nextPast =
    maxEntries > 0 ? [...state.past, state.present].slice(-maxEntries) : [];

  return {
    past: nextPast,
    present: next,
    future: restFuture,
    lastSource: null,
    lastChangedAt: 0,
  };
}

/** 結束目前的連續輸入合併區段（例如輸入框失焦時），避免下一次輸入與前一段合併。 */
export function sealPromptHistory(state: PromptHistoryState): PromptHistoryState {
  if (state.lastSource === null) return state;
  return { ...state, lastSource: null };
}

/** 判斷按鍵事件是否對應復原／重做快捷鍵（Ctrl/Cmd+Z、Ctrl/Cmd+Shift+Z、Ctrl/Cmd+Y）。 */
export function matchPromptHistoryAction(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key'>,
): 'undo' | 'redo' | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (key === 'z') {
    return e.shiftKey ? 'redo' : 'undo';
  }
  if (key === 'y' && !e.shiftKey) {
    return 'redo';
  }
  return null;
}
