import { ToolCallDelta } from './toolCalling';

export interface ChatStreamDelta {
  content: string;
  reasoning: string;
  toolCalls?: ToolCallDelta[];
}

/** 伺服器在串流結尾提供的統計；沒有提供時為 undefined。 */
export interface ChatStreamStats {
  usage?: unknown;
  timings?: unknown;
  finishReason?: string;
}

interface ChatStreamEvent {
  error?: { message?: string } | string;
  usage?: unknown;
  timings?: unknown;
  choices?: Array<{
    timings?: unknown;
    finish_reason?: string | null;
    delta?: {
      reasoning_content?: string;
      reasoning?: string;
      content?: string;
      tool_calls?: ToolCallDelta[];
    };
  }>;
}

/** 將失敗的回應轉成可顯示的說明，優先採用伺服器提供的錯誤訊息。 */
export async function describeHttpError(response: Response): Promise<string> {
  const bodyText = await response.text().catch(() => '');
  let detail = bodyText.trim();
  try {
    const parsed = JSON.parse(bodyText) as { error?: { message?: string }; message?: string };
    detail = parsed?.error?.message || parsed?.message || detail;
  } catch {
    // 非 JSON 錯誤內容
  }
  return `HTTP ${response.status} ${response.statusText}${detail ? `：${detail.slice(0, 500)}` : ''}`;
}

/**
 * 讀取 OpenAI Chat Completions 的 SSE 串流，每收到一段內容就呼叫 `onDelta`。
 * 伺服器在串流中回報錯誤時會拋出例外；無法解析的行會略過。
 */
export async function readChatStream(
  response: Response,
  onDelta: (delta: ChatStreamDelta) => void,
): Promise<ChatStreamStats> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('無法取得回傳流');
  const decoder = new TextDecoder('utf-8');
  const stats: ChatStreamStats = {};
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) return stats;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') return stats;

      let event: ChatStreamEvent;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }

      if (event.error) {
        throw new Error(
          typeof event.error === 'string'
            ? event.error
            : event.error.message || JSON.stringify(event.error),
        );
      }
      const choice = event.choices?.[0];
      if (event.usage) stats.usage = event.usage;
      const timings = event.timings ?? choice?.timings;
      if (timings) stats.timings = timings;
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        stats.finishReason = choice.finish_reason;
      }

      const delta = choice?.delta;
      if (!delta) continue;
      onDelta({
        content: delta.content || '',
        reasoning: delta.reasoning_content || delta.reasoning || '',
        toolCalls: delta.tool_calls,
      });
    }
  }
}
