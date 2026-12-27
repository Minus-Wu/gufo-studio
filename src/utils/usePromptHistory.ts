import { useCallback, useState } from 'react';
import type React from 'react';
import { isImeComposing } from './keyboard';
import {
  DEFAULT_BULK_CHANGE_THRESHOLD,
  DEFAULT_PROMPT_HISTORY_LIMIT,
  DEFAULT_TYPING_MERGE_MS,
  PromptHistoryOptions,
  PromptHistoryState,
  createPromptHistory,
  matchPromptHistoryAction,
  recordPromptChange,
  redoPromptHistory,
  sealPromptHistory,
  undoPromptHistory,
} from './promptHistory';

export interface PromptHistoryController {
  value: string;
  canUndo: boolean;
  canRedo: boolean;
  /** 手動輸入變更（時間窗內的連續小幅輸入會合併）。 */
  update: (nextValue: string) => void;
  /** 程式化或離散變更（例如 AI 潤飾、風格預設、套用範本、還原參數），一律獨立記錄一步。 */
  commit: (nextValue: string) => void;
  undo: () => void;
  redo: () => void;
  /** 切開連續輸入區段（通常綁定於 onBlur）。 */
  seal: () => void;
  reset: (nextValue?: string) => void;
  handleKeyDown: (
    e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>,
    disabled?: boolean,
  ) => void;
}

/** 管理提示詞文字與 Undo / Redo 歷史紀錄，避免 AI 潤飾等程式化寫入洗掉復原堆疊。 */
export function usePromptHistory(
  initialValue = '',
  options: PromptHistoryOptions = {},
): PromptHistoryController {
  const maxEntries = options.maxEntries ?? DEFAULT_PROMPT_HISTORY_LIMIT;
  const mergeWindowMs = options.mergeWindowMs ?? DEFAULT_TYPING_MERGE_MS;
  const bulkThreshold = options.bulkThreshold ?? DEFAULT_BULK_CHANGE_THRESHOLD;

  const [state, setState] = useState<PromptHistoryState>(() => createPromptHistory(initialValue));

  const update = useCallback(
    (nextValue: string) => {
      setState((prev) =>
        recordPromptChange(prev, nextValue, 'typing', Date.now(), {
          maxEntries,
          mergeWindowMs,
          bulkThreshold,
        }),
      );
    },
    [maxEntries, mergeWindowMs, bulkThreshold],
  );

  const commit = useCallback(
    (nextValue: string) => {
      setState((prev) =>
        recordPromptChange(prev, nextValue, 'discrete', Date.now(), {
          maxEntries,
          mergeWindowMs,
          bulkThreshold,
        }),
      );
    },
    [maxEntries, mergeWindowMs, bulkThreshold],
  );

  const undo = useCallback(() => {
    setState((prev) => undoPromptHistory(prev, maxEntries));
  }, [maxEntries]);

  const redo = useCallback(() => {
    setState((prev) => redoPromptHistory(prev, maxEntries));
  }, [maxEntries]);

  const seal = useCallback(() => {
    setState((prev) => sealPromptHistory(prev));
  }, []);

  const reset = useCallback((nextValue = '') => {
    setState(createPromptHistory(nextValue));
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>, disabled = false) => {
      if (isImeComposing(e)) return;
      const action = matchPromptHistoryAction(e);
      if (!action) return;
      e.preventDefault();
      if (disabled) return;
      if (action === 'undo') undo();
      else redo();
    },
    [undo, redo],
  );

  return {
    value: state.present,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
    update,
    commit,
    undo,
    redo,
    seal,
    reset,
    handleKeyDown,
  };
}
