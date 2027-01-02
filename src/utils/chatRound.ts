/** 送出一輪請求並讀取串流；模型陷入迴圈或使用者略過思考時中止並重送。 */
import { ChatReasoningEffort } from '../types';
import {
  ApiChatMessage,
  buildChatRequestBody,
  buildJsonHeaders,
  buildReasoningParams,
} from './chatRequest';
import { ChatStreamDelta, ChatStreamStats, readChatStream, toHttpError } from './chatStream';
import { createLoopWatcher, LoopKind, trimRepeatedAnswer } from './loopDetector';
import { AggregatedToolCall, OpenAiToolDefinition, ToolCallAccumulator } from './toolCalling';

export const MAX_LOOP_RETRIES = 2;
const SHORT_THINKING_TOKENS = 2048;
const RETRY_REPEAT_PENALTY = 1.05;
const RETRY_MIN_TEMPERATURE = 0.7;

export type ReplyMode = 'normal' | 'short_thinking' | 'no_thinking';

export interface RoundSettings {
  endpoint: string;
  apiKey?: string | null;
  model: string;
  modelFamily: string;
  temperature: number;
  thinkMode: boolean;
  reasoningEffort: ChatReasoningEffort;
  incognito: boolean;
  /** 偵測重複輸出並中止重試。 */
  loopGuard?: boolean;
  /** 思考超過這個長度時由引擎強制結束；0 或未設定表示不限制。 */
  maxThinkingTokens?: number;
  /** 引擎設定的 `--reasoning-budget`；0 以上表示使用者已自行限制。 */
  reasoningBudget?: number;
}

/** 依重試階段決定思考與取樣參數。 */
export function buildReplyParams(
  settings: RoundSettings,
  mode: ReplyMode,
): { reasoningParams: Record<string, unknown>; temperature: number } {
  const { modelFamily, thinkMode, reasoningEffort, temperature } = settings;
  const base = buildReasoningParams(
    mode === 'no_thinking'
      ? { modelFamily, thinkMode: false, reasoningEffort: 'none' }
      : { modelFamily, thinkMode, reasoningEffort },
  );
  const thinking =
    (base.chat_template_kwargs as { enable_thinking?: boolean } | undefined)?.enable_thinking !==
    false;
  const configured = settings.reasoningBudget ?? -1;
  let budget: number | undefined;
  if (mode === 'short_thinking') {
    budget =
      configured >= 0 ? Math.min(configured, SHORT_THINKING_TOKENS) : SHORT_THINKING_TOKENS;
  } else if (mode === 'normal' && configured < 0 && settings.maxThinkingTokens) {
    budget = settings.maxThinkingTokens;
  }
  return {
    reasoningParams: {
      ...base,
      ...(thinking && budget !== undefined ? { thinking_budget_tokens: budget } : {}),
      ...(mode === 'normal' ? {} : { repeat_penalty: RETRY_REPEAT_PENALTY }),
    },
    temperature: mode === 'normal' ? temperature : Math.max(temperature, RETRY_MIN_TEMPERATURE),
  };
}

export interface RoundResult {
  content: string;
  reasoning: string;
  toolCalls: AggregatedToolCall[];
  stats: ChatStreamStats;
  /** 重試次數用完仍陷入迴圈；此時 `content` 只保留一份重複內容，且尚未交給 `onDelta`。 */
  looped?: LoopKind;
}

export async function streamRound(params: {
  settings: RoundSettings;
  signal: AbortSignal;
  messages: ApiChatMessage[];
  tools?: OpenAiToolDefinition[];
  onDelta: (delta: ChatStreamDelta) => void;
  /** 每次嘗試前呼叫，回傳的函式用來丟棄該次已收到的內容。 */
  checkpoint: () => () => void;
  onRetry: (reason: LoopKind | 'skip', attempt: number) => void;
  /** 可以略過思考時傳入函式，否則傳 null。 */
  onSkipThinkingAvailable?: (skip: (() => void) | null) => void;
}): Promise<RoundResult> {
  const { settings, signal, messages, tools, onDelta, checkpoint, onRetry } = params;
  let mode: ReplyMode = 'normal';
  let loopRetries = 0;

  for (;;) {
    const rollback = checkpoint();
    const attempt = new AbortController();
    const abortAttempt = () => attempt.abort();
    signal.addEventListener('abort', abortAttempt, { once: true });
    if (signal.aborted) attempt.abort();

    const pendingCalls = new ToolCallAccumulator();
    const watch = createLoopWatcher();
    let content = '';
    let reasoning = '';
    let stats: ChatStreamStats = {};
    let skipped = false as boolean;
    let loop = null as LoopKind | null;
    try {
      const { reasoningParams, temperature } = buildReplyParams(settings, mode);
      const response = await fetch(`${settings.endpoint}/chat/completions`, {
        method: 'POST',
        headers: buildJsonHeaders(settings.apiKey),
        body: JSON.stringify(
          buildChatRequestBody({
            model: settings.model,
            messages,
            temperature,
            reasoningParams,
            tools,
            disablePromptCache: settings.incognito,
          }),
        ),
        signal: attempt.signal,
      });
      if (!response.ok) throw await toHttpError(response);

      if (mode !== 'no_thinking') {
        params.onSkipThinkingAvailable?.(() => {
          // 已經開始回答就不可丟棄
          if (content) return;
          skipped = true;
          attempt.abort();
        });
      }
      stats = await readChatStream(response, (delta) => {
        if (skipped) return false;
        pendingCalls.pushDelta(delta.toolCalls);
        if (!delta.content && !delta.reasoning) return true;
        content += delta.content;
        reasoning += delta.reasoning;
        onDelta(delta);
        if (settings.loopGuard) loop = watch(reasoning, content);
        return !loop;
      });
    } catch (err: unknown) {
      // 略過思考時中止連線會讓讀取拋出例外
      if (!skipped || signal.aborted) throw err;
    } finally {
      params.onSkipThinkingAvailable?.(null);
      signal.removeEventListener('abort', abortAttempt);
    }

    if (!signal.aborted && skipped) {
      mode = 'no_thinking';
      rollback();
      onRetry('skip', 0);
      continue;
    }
    if (!signal.aborted && loop) {
      attempt.abort();
      rollback();
      if (loopRetries < MAX_LOOP_RETRIES) {
        loopRetries += 1;
        mode = mode === 'normal' && loopRetries === 1 ? 'short_thinking' : 'no_thinking';
        onRetry(loop, loopRetries);
        continue;
      }
      return {
        content: loop === 'content' ? trimRepeatedAnswer(content) : '',
        reasoning: '',
        toolCalls: [],
        stats,
        looped: loop,
      };
    }
    return { content, reasoning, toolCalls: pendingCalls.finalize(), stats };
  }
}
