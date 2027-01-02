/** 呼叫模型產生對話摘要，供自動與手動壓縮使用。 */
import { ChatMessage, ContextCompaction } from '../types';
import {
  ApiChatMessage,
  buildApiMessages,
  buildChatRequestBody,
  buildJsonHeaders,
  buildReasoningParams,
} from './chatRequest';
import { readChatStream, toHttpError } from './chatStream';
import {
  applyTurnSummary,
  estimateApiTokens,
  fallbackDigest,
  fitForSummary,
  planHistoryCompaction,
  pruneToolHistory,
  SUMMARY_INSTRUCTION,
  summaryCut,
} from './contextCompaction';
import { createLoopWatcher, trimRepeatedAnswer } from './loopDetector';
import { OpenAiToolDefinition } from './toolCalling';

const SUMMARY_MAX_TOKENS = 4096;
/** 摘要指示與訊息格式需要的空間。 */
const SUMMARY_OVERHEAD_TOKENS = 600;

/** 小的 Context 不能讓摘要輸出佔去大半。 */
const summaryMaxTokens = (contextWindow: number) =>
  Math.min(SUMMARY_MAX_TOKENS, Math.max(512, Math.floor(contextWindow / 4)));

export interface SummaryEngine {
  endpoint: string;
  apiKey?: string | null;
  model: string;
  modelFamily: string;
  /** 無痕模式：停用引擎的提示快取。 */
  incognito: boolean;
}

interface CompactionContext {
  engine: SummaryEngine;
  contextWindow: number;
  signal: AbortSignal;
  /** 與對話請求帶相同的工具定義，引擎才能沿用已快取的開頭。 */
  tools?: OpenAiToolDefinition[];
}

/** 向引擎詢問實際的 Context 上限；查不到時回傳 undefined。 */
export async function fetchContextWindow(
  engine: Pick<SummaryEngine, 'endpoint' | 'apiKey' | 'model'>,
  signal?: AbortSignal,
): Promise<number | undefined> {
  try {
    const response = await fetch(`${engine.endpoint}/models`, {
      headers: buildJsonHeaders(engine.apiKey),
      signal,
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as {
      data?: Array<{ id?: string; context_length?: unknown }>;
    };
    const models = body.data ?? [];
    const length = (models.find((m) => m.id === engine.model) ?? models[0])?.context_length;
    return typeof length === 'number' && length > 0 ? length : undefined;
  } catch {
    return undefined;
  }
}

async function requestSummary(
  input: ApiChatMessage[],
  { engine, signal, tools, contextWindow }: CompactionContext,
): Promise<string> {
  const body = buildChatRequestBody({
    model: engine.model,
    messages: [...input, { role: 'user', content: SUMMARY_INSTRUCTION }],
    temperature: 0.3,
    reasoningParams: buildReasoningParams({
      modelFamily: engine.modelFamily,
      thinkMode: false,
      reasoningEffort: 'none',
    }),
    tools,
    disablePromptCache: engine.incognito,
  });
  const response = await fetch(`${engine.endpoint}/chat/completions`, {
    method: 'POST',
    headers: buildJsonHeaders(engine.apiKey),
    body: JSON.stringify({
      ...body,
      ...(tools ? { tool_choice: 'none' } : {}),
      max_tokens: summaryMaxTokens(contextWindow),
    }),
    signal,
  });
  if (!response.ok) throw await toHttpError(response);

  let summary = '';
  const watch = createLoopWatcher();
  await readChatStream(response, (delta) => {
    summary += delta.content;
    return !watch('', summary);
  });
  summary = trimRepeatedAnswer(summary).trim();
  if (!summary) throw new Error('模型沒有產生摘要');
  return summary;
}

/** 模型產生摘要失敗時改用節錄，不讓整則回覆失敗；使用者停止時照常拋出。 */
async function summarize(
  input: ApiChatMessage[],
  context: CompactionContext,
): Promise<{ summary: string; fallback?: boolean }> {
  const reserved =
    summaryMaxTokens(context.contextWindow) +
    SUMMARY_OVERHEAD_TOKENS +
    estimateApiTokens([], context.tools);
  const fitted = fitForSummary(input, Math.max(1000, context.contextWindow - reserved));
  try {
    return { summary: await requestSummary(fitted, context) };
  } catch (err: unknown) {
    if (context.signal.aborted) throw err;
    return { summary: fallbackDigest(fitted), fallback: true };
  }
}

/**
 * 摘要對話紀錄中較早的部分。回傳摘要要標記在哪一則訊息上；沒有可壓縮的內容時回傳 null。
 */
export async function compactHistory(
  params: CompactionContext & {
    systemPrompt: string;
    history: ChatMessage[];
    /** 本次要回答的提問；null 表示手動壓縮全部。 */
    targetUserMsgId: string | null;
    keepTurns: number;
  },
): Promise<{ messageId: string; compaction: ContextCompaction } | null> {
  const { history, targetUserMsgId, systemPrompt, contextWindow, keepTurns } = params;
  const plan = planHistoryCompaction({
    history,
    targetUserMsgId,
    keepTurns,
    keepBudgetTokens: contextWindow / 4,
    minCoveredTokens: targetUserMsgId ? 800 : 100,
  });
  if (!plan) return null;

  const covered = history.slice(0, plan.coveredLength);
  const input = buildApiMessages({ systemPrompt, history: covered, targetUserMsgId: '' });
  const { summary, fallback } = await summarize(input, params);
  if (params.signal.aborted) return null;

  const targetIndex = targetUserMsgId
    ? history.findIndex((msg) => msg.id === targetUserMsgId)
    : -1;
  const estimate = (list: ChatMessage[]) =>
    estimateApiTokens(
      buildApiMessages({ systemPrompt, history: list, targetUserMsgId: targetUserMsgId ?? '' }),
      params.tools,
    );
  const compaction: ContextCompaction = {
    summary,
    createdAt: Date.now(),
    tokensBefore: estimate(history),
    tokensAfter: 0,
    staleThroughId: history[(targetIndex >= 0 ? targetIndex : history.length) - 1]?.id,
    ...(fallback ? { fallback } : {}),
  };
  compaction.tokensAfter = estimate(
    history.map((msg) => (msg.id === plan.lastCoveredId ? { ...msg, compaction } : msg)),
  );
  return { messageId: plan.lastCoveredId, compaction };
}

/**
 * 單次回覆內的壓縮：先裁減較早的工具輸出，仍超過目標時再摘要。
 * 只改送出的訊息；沒有可裁減的內容時回傳 null。
 */
export async function compactTurn(
  params: CompactionContext & {
    messages: ApiChatMessage[];
    turnStartIndex: number;
    targetTokens: number;
    /** 引擎已回報超出上限：只保留最少的原文。 */
    aggressive: boolean;
  },
): Promise<{ messages: ApiChatMessage[]; turnStartIndex: number } | null> {
  const { messages, turnStartIndex, targetTokens, aggressive, tools } = params;
  const pruned = pruneToolHistory(messages, aggressive ? 1 : 6);
  const prunedTokens = estimateApiTokens(pruned, tools);
  const changed = prunedTokens < estimateApiTokens(messages, tools);
  const prunedResult = changed ? { messages: pruned, turnStartIndex } : null;
  if (!aggressive && prunedTokens <= targetTokens) return prunedResult;

  const cut = summaryCut(pruned, turnStartIndex, aggressive ? 1 : 3);
  if (cut === null) return prunedResult;
  const { summary } = await summarize(pruned.slice(0, cut), params);
  return applyTurnSummary(pruned, turnStartIndex, cut, summary);
}
