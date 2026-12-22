import { Dispatch, SetStateAction, useEffect, useRef, useState } from 'react';
import { ChatMessage } from '../../types';
import { GenerationSettings, runChatGeneration } from '../../utils/chatGeneration';
import { useT } from '../../utils/useI18n';
import { useConfirm, useToast } from '../ToastProvider';

export interface AssistantGenerationParams {
  abortController: AbortController;
  historyWithUser: ChatMessage[];
  targetUserMsg: ChatMessage;
  assistantMsgId: string;
  sessionId: string;
  titleOverride?: string;
  /**
   * 生成前先儲存 `historyWithUser`，避免中途關閉程式時遺失提問。
   * 重新生成與編輯重送的歷史已截斷，先存會提早刪掉舊回覆，不可啟用。
   */
  saveHistoryFirst?: boolean;
}

/** 對話生成的鎖定、畫面更新與儲存；產生內容的流程在 `runChatGeneration`。 */
export function useChatGeneration({
  settings,
  getSystemPrompt,
  setMessages,
  persistMessages,
}: {
  settings: GenerationSettings;
  getSystemPrompt: () => string;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  persistMessages: (
    sessionId: string,
    messages: ChatMessage[],
    titleOverride?: string,
  ) => Promise<void>;
}) {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  /** 進行中的生成；同時作為同步鎖，最後一次儲存完成後才清空。 */
  const abortControllerRef = useRef<AbortController | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [liveReasoningMs, setLiveReasoningMs] = useState<number | undefined>(undefined);

  // 離開無痕模式時對話頁會卸載，不可讓生成在背景繼續
  useEffect(() => () => abortControllerRef.current?.abort(), []);

  /**
   * 取得生成鎖後執行 `task`，直到訊息寫入資料庫才釋放。
   * 鎖定期間不可切換對話或再次送出，因此必須在第一個 await 之前呼叫。
   */
  const withGenerationLock = async (task: (abortController: AbortController) => Promise<void>) => {
    if (abortControllerRef.current) return;
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    setIsGenerating(true);
    try {
      await task(abortController);
    } catch (err: unknown) {
      toast.error(
        t('chat.generationFailed', { error: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      abortControllerRef.current = null;
      setIsGenerating(false);
      setStreamingMsgId(null);
      setLiveReasoningMs(undefined);
    }
  };

  /** 只能在 `withGenerationLock` 內呼叫。 */
  const runAssistantGeneration = async ({
    abortController,
    historyWithUser,
    targetUserMsg,
    assistantMsgId,
    sessionId,
    titleOverride,
    saveHistoryFirst,
  }: AssistantGenerationParams) => {
    // 本次生成專屬的訊息快照。儲存時只能用它，不可讀取畫面狀態，畫面可能已是別的對話。
    let runMessages: ChatMessage[] = [
      ...historyWithUser,
      { id: assistantMsgId, role: 'assistant', content: '', timestamp: Date.now() },
    ];
    setMessages(runMessages);
    setStreamingMsgId(assistantMsgId);
    setLiveReasoningMs(undefined);

    const historySaved = saveHistoryFirst
      ? persistMessages(sessionId, historyWithUser, titleOverride)
      : Promise.resolve();

    await runChatGeneration({
      settings,
      signal: abortController.signal,
      history: historyWithUser,
      targetUserMsg,
      getSystemPrompt,
      patch: (patch) => {
        const applyPatch = (list: ChatMessage[]) =>
          list.map((m) => (m.id === assistantMsgId ? { ...m, ...patch } : m));
        runMessages = applyPatch(runMessages);
        setMessages(applyPatch);
      },
      onReasoningProgress: setLiveReasoningMs,
      confirmTool: ({ toolName, sourceLabel, argumentsJson }) =>
        confirm({
          title: '核准執行 Agent 工具',
          message: `模型請求呼叫工具「${toolName}」（來源：${sourceLabel}）。\n參數：${argumentsJson}`,
          confirmText: '允許執行',
          cancelText: '拒絕',
        }),
    });

    // 後端不保證兩次寫入的先後，必須等前一次完成，否則較舊的內容可能後寫入
    await historySaved;
    await persistMessages(sessionId, runMessages, titleOverride);
  };

  /** 只發出中止訊號；待本次生成儲存完成後，由 withGenerationLock 解除鎖定。 */
  const stopGenerating = () => {
    abortControllerRef.current?.abort();
  };

  return {
    abortControllerRef,
    isGenerating,
    streamingMsgId,
    liveReasoningMs,
    withGenerationLock,
    runAssistantGeneration,
    stopGenerating,
  };
}
