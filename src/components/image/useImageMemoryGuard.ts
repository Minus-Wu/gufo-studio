import { useCallback } from 'react';
import { engineNameKey } from '../../engines/registry';
import { useStudioStore } from '../../store/useStudioStore';
import { raceAbort } from '../../utils/abort';
import { formatBytesCompact } from '../../utils/agentSnippets';
import { acceptShortage, checkImageMemory, shouldAskAbout } from '../../utils/imageMemory';
import { useT } from '../../utils/useI18n';
import { useChoice, useToast } from '../ToastProvider';

/**
 * 生圖前確認虛擬記憶體足夠，不夠時由使用者決定是否先停止對話引擎。
 * 取消時拋出 `AbortError`，與中止生成的處理相同。
 */
export function useImageMemoryGuard() {
  const { t } = useT();
  const toast = useToast();
  const choose = useChoice();

  return useCallback(
    async (pixels: number, signal: AbortSignal): Promise<void> => {
      const shortage = await raceAbort(checkImageMemory(pixels), signal);
      if (!shouldAskAbout(shortage, pixels)) return;

      const canStop = shortage.freeable > 0;
      const lines = [
        t('image.memoryShort', {
          required: formatBytesCompact(shortage.required),
          available: formatBytesCompact(shortage.available),
        }),
        canStop
          ? t('image.memoryStopHint', { freeable: formatBytesCompact(shortage.freeable) })
          : t('image.memoryCloseHint'),
      ];
      if (canStop && !shortage.enoughAfterStop) lines.push(t('image.memoryStopNotEnough'));

      const choice = await choose({
        title: t('image.memoryTitle'),
        message: lines.join('\n\n'),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'continue', label: t('image.memoryContinue') },
          ...(canStop ? [{ value: 'stop' as const, label: t('image.memoryStop') }] : []),
        ],
        signal,
      });
      if (choice === null || choice === 'cancel') {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (choice === 'continue') {
        acceptShortage(shortage, pixels);
        return;
      }
      toast.info(t('image.memoryStopping'));
      const failure = await useStudioStore
        .getState()
        .stopServer()
        .then(() => null, String);
      if (failure !== null) {
        throw new Error(
          t('engine.stopFailed', { engine: t(engineNameKey('primary')), error: failure }),
        );
      }
      // 停止期間可能已取消生成
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    },
    [t, toast, choose],
  );
}
