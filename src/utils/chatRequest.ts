import { ChatMessage, ChatReasoningEffort } from '../types';
import { formatAttachmentsPromptBlock } from './chatHelpers';
import { formatSummaryBlock, latestCompaction } from './compactionMarker';
import { AggregatedToolCall, OpenAiToolDefinition } from './toolCalling';

type ApiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ApiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ApiContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: AggregatedToolCall[];
  tool_call_id?: string;
  name?: string;
}

const joinWithAttachments = (msg: ChatMessage): string =>
  [formatAttachmentsPromptBlock(msg.attachments ?? []), msg.content]
    .filter((s) => s.trim().length > 0)
    .join('\n\n');

/** 將單則使用者訊息（含文字、附件與圖片）轉換為模型請求訊息。 */
export function buildUserApiMessage(msg: ChatMessage, extraPrefix?: string): ApiChatMessage {
  const baseText = joinWithAttachments(msg);
  const text = extraPrefix?.trim()
    ? `${extraPrefix.trim()}\n\n${baseText}`
    : baseText;
  if (msg.images?.length) {
    return {
      role: 'user',
      content: [
        ...(text ? [{ type: 'text' as const, text }] : []),
        ...msg.images.map((img) => ({
          type: 'image_url' as const,
          image_url: { url: img.url },
        })),
      ],
    };
  }
  return { role: 'user', content: text };
}

/** 在使用者訊息前面加上一段文字（例如先前對話的摘要）。 */
export function prependUserText(msg: ApiChatMessage, prefix: string): ApiChatMessage {
  if (!Array.isArray(msg.content)) {
    return { ...msg, content: [prefix, msg.content ?? ''].filter(Boolean).join('\n\n') };
  }
  return { ...msg, content: [{ type: 'text', text: prefix }, ...msg.content] };
}

/** 將對話紀錄轉成送給模型的訊息，排除歡迎訊息、錯誤提示與空白回覆。 */
export function buildApiMessages(params: {
  systemPrompt: string;
  history: ChatMessage[];
  /** 本次要回答的提問；檢索結果只加在這一則。 */
  targetUserMsgId: string;
  retrievedContext?: string;
}): ApiChatMessage[] {
  const { history, targetUserMsgId, retrievedContext } = params;
  const systemPrompt = params.systemPrompt.trim();
  const result: ApiChatMessage[] = systemPrompt
    ? [{ role: 'system', content: systemPrompt }]
    : [];

  // 壓縮過的部分以摘要取代；本次提問及之後的標記不適用
  const targetIndex = history.findIndex((msg) => msg.id === targetUserMsgId);
  const marker = latestCompaction(targetIndex >= 0 ? history.slice(0, targetIndex) : history);
  let summary = marker ? formatSummaryBlock(marker.compaction.summary) : '';
  const push = (entry: ApiChatMessage) => {
    if (summary && entry.role === 'user') {
      result.push(prependUserText(entry, summary));
    } else {
      if (summary) result.push({ role: 'user', content: summary });
      result.push(entry);
    }
    summary = '';
  };

  for (const msg of history.slice(marker ? marker.index + 1 : 0)) {
    if (msg.excludeFromContext || (msg.role === 'assistant' && !msg.content.trim())) continue;

    let text = msg.content;
    if (msg.id === targetUserMsgId) {
      text = joinWithAttachments(msg);
      if (retrievedContext) text = `${retrievedContext}\n\n【使用者問題】\n${text}`;
    } else if (msg.attachments?.length) {
      text = joinWithAttachments(msg);
    }

    if (msg.role === 'user' && msg.images?.length) {
      push({
        role: 'user',
        content: [
          ...(text ? [{ type: 'text' as const, text }] : []),
          ...msg.images.map((img) => ({
            type: 'image_url' as const,
            image_url: { url: img.url },
          })),
        ],
      });
    } else if (msg.role === 'assistant' && msg.reasoning) {
      push({ role: 'assistant', content: msg.content, reasoning_content: msg.reasoning });
    } else {
      push({ role: msg.role, content: text });
    }
  }
  if (summary) result.push({ role: 'user', content: summary });
  return result;
}

/** 各模型家族控制思考的參數不同；深度為 auto 時交由伺服器決定。 */
export function buildReasoningParams(params: {
  modelFamily: string;
  thinkMode: boolean;
  reasoningEffort: ChatReasoningEffort;
}): Record<string, unknown> {
  const { modelFamily, thinkMode, reasoningEffort } = params;
  const isInkling = modelFamily === 'inkling-2-mini';
  const isNemoChonk = modelFamily === 'nemochonk-nano-95b-a7b';
  if (!isInkling && !isNemoChonk && modelFamily !== 'qwen4-35b-a3b') {
    return { chat_template_kwargs: { enable_thinking: thinkMode } };
  }
  if (reasoningEffort === 'auto') return {};
  if (reasoningEffort === 'none') {
    return {
      ...(isInkling ? { reasoning_effort: 'none' } : {}),
      chat_template_kwargs: { enable_thinking: false },
    };
  }
  return { reasoning_effort: reasoningEffort, chat_template_kwargs: { enable_thinking: true } };
}

export function buildChatRequestBody(params: {
  model: string;
  messages: ApiChatMessage[];
  temperature: number;
  reasoningParams: Record<string, unknown>;
  tools?: OpenAiToolDefinition[];
  /** 無痕模式使用；否則引擎會把對話內容的快取寫入磁碟。 */
  disablePromptCache?: boolean;
}): Record<string, unknown> {
  return {
    model: params.model,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: params.temperature,
    ...(params.tools ? { tools: params.tools, tool_choice: 'auto' } : {}),
    ...params.reasoningParams,
    ...(params.disablePromptCache ? { cache_prompt: false } : {}),
  };
}

/** API Key 由 HTTPS 代理驗證；未設定時不送出。 */
export function buildJsonHeaders(apiKey?: string | null): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
}
