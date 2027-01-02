/**
 * Context 壓縮的純邏輯：估算用量、決定哪些訊息要摘要、裁減工具輸出。
 * 呼叫模型產生摘要在 `chatCompaction.ts`。
 */
import { ChatMessage } from '../types';
import { ApiChatMessage, prependUserText } from './chatRequest';
import { estimateTextTokens } from './chatHelpers';
import { formatSummaryBlock, latestCompaction } from './compactionMarker';
import { OpenAiToolDefinition } from './toolCalling';

const IMAGE_TOKENS = 1024;
const MESSAGE_OVERHEAD_TOKENS = 6;
/** 低於這個用量不必詢問伺服器的 Context 上限，也不壓縮。 */
export const COMPACT_MIN_TOKENS = 3000;

export const SUMMARY_INSTRUCTION = [
  '先暫停原本的工作。Context 即將用完，請把上面的對話整理成摘要，讓你之後只看摘要就能接著做。',
  '只輸出摘要本身，不要呼叫工具，不要回答對話中的問題，不要提到暫停或摘要這件事。',
  '只寫對話中確實出現的內容，不可推測或補充。依下列項目條列，沒有內容的項目省略：',
  '1. 使用者的目標與明確要求（限制、偏好、禁止事項；重要的原句照抄）',
  '2. 已完成的事項與得到的結論',
  '3. 讀過或修改過的檔案、執行過的指令與結果',
  '4. 目前狀態與尚未解決的問題',
  '5. 下一步',
  '保留檔案路徑、名稱、數值、錯誤訊息等具體細節。使用繁體中文（台灣），不超過 1500 字。',
].join('\n');

const textOfApiMessage = (msg: ApiChatMessage): string =>
  typeof msg.content === 'string'
    ? msg.content
    : (msg.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('\n');

export function estimateApiTokens(
  messages: ApiChatMessage[],
  tools?: OpenAiToolDefinition[],
): number {
  let tokens = tools?.length ? estimateTextTokens(JSON.stringify(tools)) : 0;
  for (const msg of messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(textOfApiMessage(msg));
    // 圖片以固定值計算，不可用 Base64 長度
    if (Array.isArray(msg.content)) {
      tokens += msg.content.filter((part) => part.type === 'image_url').length * IMAGE_TOKENS;
    }
    if (msg.reasoning_content) tokens += estimateTextTokens(msg.reasoning_content);
    for (const call of msg.tool_calls ?? []) {
      tokens +=
        MESSAGE_OVERHEAD_TOKENS +
        estimateTextTokens(call.function.name) +
        estimateTextTokens(call.function.arguments);
    }
  }
  return tokens;
}

/** 超過門檻時要壓縮；門檻之外一定保留一部分給回覆。 */
export function compactionTrigger(contextWindow: number, thresholdPercent: number): number {
  const percent = Math.min(95, Math.max(20, thresholdPercent || 75));
  const reserve = Math.min(4096, Math.floor(contextWindow / 4));
  return Math.min(Math.floor((contextWindow * percent) / 100), contextWindow - reserve);
}

/** 由引擎的 `context_length_exceeded` 訊息取得上限。 */
export function parseContextLimit(message: string): number | undefined {
  const match = /(\d+)-token context/.exec(message);
  return match ? Number(match[1]) : undefined;
}

// ── 對話紀錄的壓縮（寫入資料庫，之後各輪沿用） ──

export interface HistoryPlan {
  /** 摘要標記要放在這一則上。 */
  lastCoveredId: string;
  /** 標記之前（含）的紀錄長度。 */
  coveredLength: number;
}

const inContext = (msg: ChatMessage) =>
  !msg.excludeFromContext && !(msg.role === 'assistant' && !msg.content.trim());

const estimateHistoryTokens = (messages: ChatMessage[]) =>
  messages.reduce(
    (sum, msg) =>
      sum +
      MESSAGE_OVERHEAD_TOKENS +
      estimateTextTokens(msg.content) +
      estimateTextTokens(msg.reasoning ?? '') +
      estimateTextTokens((msg.attachments ?? []).map((att) => att.content).join('\n')) +
      (msg.role === 'user' ? (msg.images?.length ?? 0) * IMAGE_TOKENS : 0),
    0,
  );

/**
 * 決定哪些紀錄要摘要。保留本次提問，以及它之前最多 `keepTurns` 輪、
 * 合計不超過 `keepBudgetTokens` 的對話原文。
 *
 * `targetUserMsgId` 為 null（手動壓縮）時摘要全部。沒有值得壓縮的內容時回傳 null。
 */
export function planHistoryCompaction(params: {
  history: ChatMessage[];
  targetUserMsgId: string | null;
  keepTurns: number;
  keepBudgetTokens: number;
  minCoveredTokens: number;
}): HistoryPlan | null {
  const { history, targetUserMsgId, keepTurns, keepBudgetTokens, minCoveredTokens } = params;
  const targetIndex = targetUserMsgId
    ? history.findIndex((msg) => msg.id === targetUserMsgId)
    : -1;
  const end = targetIndex >= 0 ? targetIndex : history.length;
  const start = (latestCompaction(history.slice(0, end))?.index ?? -1) + 1;

  let cut = end;
  if (targetUserMsgId) {
    let turns = 0;
    let used = 0;
    let turnEnd = end;
    for (let i = end - 1; i >= start && turns < keepTurns; i--) {
      if (history[i].role !== 'user' || !inContext(history[i])) continue;
      used += estimateHistoryTokens(history.slice(i, turnEnd).filter(inContext));
      if (used > keepBudgetTokens) break;
      cut = i;
      turnEnd = i;
      turns += 1;
    }
  }

  let last = cut - 1;
  while (last >= start && !inContext(history[last])) last -= 1;
  if (last < start) return null;
  const covered = history.slice(start, last + 1).filter(inContext);
  if (estimateHistoryTokens(covered) < minCoveredTokens) return null;
  return { lastCoveredId: history[last].id, coveredLength: last + 1 };
}

// ── 單次回覆內的壓縮（工具輪數多時；只改送出的訊息，不寫入資料庫） ──

const OMITTED_ARGUMENTS = JSON.stringify({ omitted: '較早的呼叫參數已省略' });

/** 把較早的工具輸出、呼叫參數與思考換成簡短說明，保留最近 `keepResults` 筆工具結果。 */
export function pruneToolHistory(
  messages: ApiChatMessage[],
  keepResults: number,
): ApiChatMessage[] {
  const toolIndexes = messages.flatMap((msg, i) => (msg.role === 'tool' ? [i] : []));
  const keepFrom =
    toolIndexes.length > keepResults
      ? toolIndexes[toolIndexes.length - keepResults]
      : (toolIndexes[0] ?? messages.length);
  const lastAssistant = messages.map((msg) => msg.role).lastIndexOf('assistant');

  return messages.map((msg, i) => {
    if (msg.role === 'assistant') {
      let next = msg;
      if (msg.reasoning_content && i !== lastAssistant) {
        next = { ...next };
        delete next.reasoning_content;
      }
      // 呼叫的結果在保留範圍之前，參數也不再需要
      if (msg.tool_calls && i + msg.tool_calls.length < keepFrom) {
        next = {
          ...next,
          tool_calls: msg.tool_calls.map((call) =>
            call.function.arguments.length > 400
              ? { ...call, function: { ...call.function, arguments: OMITTED_ARGUMENTS } }
              : call,
          ),
        };
      }
      return next;
    }
    if (msg.role === 'tool' && i < keepFrom && typeof msg.content === 'string') {
      if (msg.content.length <= 300) return msg;
      return {
        ...msg,
        content: `[較早的工具輸出已省略（原 ${msg.content.length.toLocaleString()} 字元），需要時請重新呼叫工具。開頭：${msg.content.slice(0, 120)}]`,
      };
    }
    return msg;
  });
}

/**
 * 找出保留原文的起點：本次提問之後，倒數第 `keepRounds` 個工具呼叫輪次。
 * 回傳 null 表示沒有更早的內容可摘要。
 */
export function summaryCut(
  messages: ApiChatMessage[],
  turnStartIndex: number,
  keepRounds: number,
): number | null {
  const rounds = messages.flatMap((msg, i) =>
    i > turnStartIndex && msg.role === 'assistant' ? [i] : [],
  );
  const cut =
    rounds.length > keepRounds ? rounds[rounds.length - keepRounds] : (rounds[0] ?? null);
  const systemCount = messages[0]?.role === 'system' ? 1 : 0;
  // 沒有更早的紀錄，且沒有可摘要的輪次
  if (cut === null) return turnStartIndex > systemCount ? turnStartIndex : null;
  if (rounds.length <= keepRounds && turnStartIndex <= systemCount) return null;
  return cut;
}

/** 以摘要取代較早的紀錄與輪次：系統提示詞、本次提問（附摘要）、最近的輪次。 */
export function applyTurnSummary(
  messages: ApiChatMessage[],
  turnStartIndex: number,
  cut: number,
  summary: string,
): { messages: ApiChatMessage[]; turnStartIndex: number } {
  const system = messages[0]?.role === 'system' ? [messages[0]] : [];
  const request = prependUserText(messages[turnStartIndex], formatSummaryBlock(summary));
  const tail = messages.slice(Math.max(cut, turnStartIndex + 1));
  return { messages: [...system, request, ...tail], turnStartIndex: system.length };
}

// ── 摘要請求的輸入 ──

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  return `${text.slice(0, head)}\n…（中間省略）…\n${text.slice(-(maxChars - head))}`;
}

/**
 * 摘要請求本身也要放得進 Context：裁減工具輸出與思考，再把過長的內容越截越短，
 * 最後才丟訊息。第一則帶有原始要求或上一次的摘要，一定保留。
 */
export function fitForSummary(messages: ApiChatMessage[], budgetTokens: number): ApiChatMessage[] {
  if (estimateApiTokens(messages) <= budgetTokens) return messages;
  const pruned = pruneToolHistory(messages, 2).map((msg) => {
    const next = { ...msg };
    delete next.reasoning_content;
    return next;
  });

  let fitted = pruned;
  for (let maxChars = Math.max(400, budgetTokens); maxChars >= 400; maxChars = Math.floor(maxChars * 0.7)) {
    fitted = pruned.map((msg) =>
      typeof msg.content === 'string' ? { ...msg, content: clipText(msg.content, maxChars) } : msg,
    );
    if (estimateApiTokens(fitted) <= budgetTokens) return fitted;
  }

  const headLength = fitted[0]?.role === 'system' ? 2 : 1;
  const head = fitted.slice(0, headLength);
  let rest = fitted.slice(headLength);
  while (estimateApiTokens([...head, ...rest]) > budgetTokens) {
    let next = rest.slice(1);
    // 工具結果不可脫離它的呼叫
    while (next.length > 0 && next[0].role === 'tool') next = next.slice(1);
    // 最近的一輪一定保留
    if (next.length === 0) break;
    rest = next;
  }
  return [...head, ...rest];
}

/** 模型產生摘要失敗時的備用內容：各訊息的開頭，優先保留較新的。 */
export function fallbackDigest(messages: ApiChatMessage[], maxChars = 6000): string {
  const labels = { user: '使用者', assistant: '助理', tool: '工具結果', system: '' };
  const lines: string[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0 && used < maxChars; i--) {
    const msg = messages[i];
    if (msg.role === 'system') continue;
    const calls = msg.tool_calls?.map((call) => call.function.name).join('、');
    const text = textOfApiMessage(msg).replace(/\s+/g, ' ').trim();
    const line = `- ${labels[msg.role]}：${[calls && `呼叫 ${calls}`, text.slice(0, 200)].filter(Boolean).join('；')}`;
    lines.unshift(line);
    used += line.length;
  }
  return lines.join('\n');
}
