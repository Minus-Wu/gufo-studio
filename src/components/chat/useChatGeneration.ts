import { Dispatch, SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { ChatMessage } from '../../types';
import {
  GenerationSettings,
  runChatGeneration,
  SteeringTurnInput,
  ToolApprovalDecision,
  ToolApprovalRequest,
} from '../../utils/chatGeneration';
import { compactHistory, fetchContextWindow } from '../../utils/chatCompaction';
import { joinSystemPrompts } from '../../utils/chatHelpers';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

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
  onSessionApproveRisk,
  consumeSteeringMessage,
}: {
  settings: GenerationSettings;
  getSystemPrompt: () => string;
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  persistMessages: (
    sessionId: string,
    messages: ChatMessage[],
    titleOverride?: string,
  ) => Promise<void>;
  onSessionApproveRisk?: (risk: 'write' | 'exec') => void;
  consumeSteeringMessage?: () => Promise<SteeringTurnInput | null> | SteeringTurnInput | null;
}) {
  const { t } = useT();
  const toast = useToast();
  /** 進行中的生成；同時作為同步鎖，最後一次儲存完成後才清空。 */
  const abortControllerRef = useRef<AbortController | null>(null);
  const approvalResolverRef = useRef<((decision: ToolApprovalDecision) => void) | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [liveReasoningMs, setLiveReasoningMs] = useState<number | undefined>(undefined);
  const [pendingApproval, setPendingApproval] = useState<ToolApprovalRequest | null>(null);
  const skipThinkingRef = useRef<(() => void) | null>(null);
  const [canSkipThinking, setCanSkipThinking] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const skipThinking = useCallback(() => skipThinkingRef.current?.(), []);

  const resolveToolApproval = useCallback((decision: boolean | ToolApprovalDecision) => {
    const normalized: ToolApprovalDecision =
      decision === true ? 'allow_once' : decision === false ? 'deny' : decision;
    const resolver = approvalResolverRef.current;
    approvalResolverRef.current = null;
    setPendingApproval(null);
    resolver?.(normalized);
  }, []);

  // 離開無痕模式時對話頁會卸載，不可讓生成在背景繼續
  useEffect(
    () => () => {
      abortControllerRef.current?.abort();
      if (approvalResolverRef.current) {
        const resolver = approvalResolverRef.current;
        approvalResolverRef.current = null;
        resolver('deny');
      }
    },
    [],
  );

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
      if (approvalResolverRef.current) {
        const resolver = approvalResolverRef.current;
        approvalResolverRef.current = null;
        setPendingApproval(null);
        resolver('deny');
      }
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
    let activeAssistantId = assistantMsgId;
    let runMessages: ChatMessage[] = [
      ...historyWithUser,
      { id: activeAssistantId, role: 'assistant', content: '', timestamp: Date.now() },
    ];
    setMessages(runMessages);
    setStreamingMsgId(activeAssistantId);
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
      consumeSteeringMessage,
      onSteeringTurn: (userMsg, nextAssistantId) => {
        const nextAssistant: ChatMessage = {
          id: nextAssistantId,
          role: 'assistant',
          content: '',
          timestamp: Date.now(),
        };
        activeAssistantId = nextAssistantId;
        runMessages = [...runMessages, userMsg, nextAssistant];
        setMessages((prev) => [...prev, userMsg, nextAssistant]);
        setStreamingMsgId(nextAssistantId);
        setLiveReasoningMs(undefined);
      },
      patch: (patch) => {
        const targetId = activeAssistantId;
        const applyPatch = (list: ChatMessage[]) =>
          list.map((m) => (m.id === targetId ? { ...m, ...patch } : m));
        runMessages = applyPatch(runMessages);
        setMessages(applyPatch);
      },
      onReasoningProgress: setLiveReasoningMs,
      onSessionApproveRisk,
      onCompaction: (messageId, compaction) => {
        const mark = (list: ChatMessage[]) =>
          list.map((m) => (m.id === messageId ? { ...m, compaction } : m));
        runMessages = mark(runMessages);
        setMessages(mark);
      },
      onLoopDetected: () => toast.info(t('chat.loopRetrying')),
      onSkipThinkingAvailable: (skip) => {
        skipThinkingRef.current = skip;
        setCanSkipThinking(skip !== null);
      },
      confirmTool: (request) =>
        new Promise<ToolApprovalDecision>((resolve) => {
          if (abortController.signal.aborted) {
            resolve('deny');
            return;
          }
          const settle = (decision: ToolApprovalDecision) => {
            if (approvalResolverRef.current === settle) {
              approvalResolverRef.current = null;
              setPendingApproval(null);
            }
            resolve(decision);
          };
          approvalResolverRef.current = settle;
          setPendingApproval(request);
          abortController.signal.addEventListener('abort', () => settle('deny'), { once: true });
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

  /** 手動壓縮：把目前的對話整理成摘要並儲存。 */
  const compactNow = (params: {
    messages: ChatMessage[];
    sessionId: string;
    /** 引擎沒有回報 Context 上限時使用。 */
    fallbackWindow: number;
  }) =>
    withGenerationLock(async (abortController) => {
      const { signal } = abortController;
      setIsCompacting(true);
      try {
        const window =
          (await fetchContextWindow(settings, signal)) ?? (params.fallbackWindow || 32768);
        const result = await compactHistory({
          engine: settings,
          contextWindow: window,
          signal,
          tools: settings.tools?.tools,
          systemPrompt: joinSystemPrompts(settings.projectInstructions, getSystemPrompt()),
          history: params.messages,
          targetUserMsgId: null,
          keepTurns: 0,
        });
        if (signal.aborted) return;
        if (!result) {
          toast.info(t('chat.compactNothing'));
          return;
        }
        const next = params.messages.map((m) =>
          m.id === result.messageId ? { ...m, compaction: result.compaction } : m,
        );
        setMessages(next);
        await persistMessages(params.sessionId, next);
        toast.success(
          t('chat.compactDone', {
            before: result.compaction.tokensBefore.toLocaleString(),
            after: result.compaction.tokensAfter.toLocaleString(),
          }),
        );
      } catch (err: unknown) {
        if (!signal.aborted) {
          toast.error(
            t('chat.compactFailed', { error: err instanceof Error ? err.message : String(err) }),
          );
        }
      } finally {
        setIsCompacting(false);
      }
    });

  return {
    abortControllerRef,
    isCompacting,
    compactNow,
    isGenerating,
    streamingMsgId,
    liveReasoningMs,
    pendingApproval,
    resolveToolApproval,
    withGenerationLock,
    runAssistantGeneration,
    stopGenerating,
    canSkipThinking,
    skipThinking,
  };
}
