import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMessage, ContextCompaction } from '../../types';
import { compactHistory, compactTurn, fetchContextWindow } from '../chatCompaction';
import { estimateContextUsage } from '../chatHelpers';
import { ApiChatMessage, buildApiMessages } from '../chatRequest';
import { dropCompactionsFrom, latestCompaction } from '../compactionMarker';
import {
  applyTurnSummary,
  compactionTrigger,
  estimateApiTokens,
  fitForSummary,
  parseContextLimit,
  planHistoryCompaction,
  pruneToolHistory,
  summaryCut,
} from '../contextCompaction';

const msg = (
  id: string,
  role: 'user' | 'assistant',
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage => ({ id, role, content, timestamp: 1, ...extra });

const long = (label: string) => `${label}：` + '很長的內容'.repeat(400);

const marker: ContextCompaction = {
  summary: '使用者想做一個待辦清單',
  createdAt: 1,
  tokensBefore: 9000,
  tokensAfter: 900,
};

const history = [
  msg('u1', 'user', long('問一')),
  msg('a1', 'assistant', long('答一')),
  msg('u2', 'user', long('問二')),
  msg('a2', 'assistant', long('答二')),
  msg('u3', 'user', '本次提問'),
];

const toolRound = (n: number, output = 'x'.repeat(2000)): ApiChatMessage[] => [
  {
    role: 'assistant',
    content: null,
    reasoning_content: `思考 ${n}`,
    tool_calls: [
      {
        id: `c${n}`,
        type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ text: 'y'.repeat(900) }) },
      },
    ],
  },
  { role: 'tool', tool_call_id: `c${n}`, name: 'read', content: output },
];

const sse = (content: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
  );

const engine = {
  endpoint: 'http://127.0.0.1:12223/v1',
  model: 'qwen',
  modelFamily: 'qwen3.8',
  incognito: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('壓縮的判斷', () => {
  it('門檻之外一定保留回覆空間', () => {
    expect(compactionTrigger(100_000, 75)).toBe(75_000);
    expect(compactionTrigger(8000, 95)).toBe(6000);
    expect(compactionTrigger(100_000, 0)).toBe(75_000);
    expect(compactionTrigger(100_000, 5)).toBe(20_000);
  });

  it('由引擎的錯誤訊息取得上限', () => {
    expect(parseContextLimit('prompt exceeds the 524288-token context; increase --context')).toBe(
      524288,
    );
    expect(parseContextLimit('其他錯誤')).toBeUndefined();
  });

  it('圖片以固定值估算，不受 Base64 長度影響', () => {
    const tokens = estimateApiTokens([
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1e6) } }],
      },
    ]);
    expect(tokens).toBeLessThan(1100);
  });
});

describe('對話紀錄的壓縮範圍', () => {
  const plan = (params: Partial<Parameters<typeof planHistoryCompaction>[0]> = {}) =>
    planHistoryCompaction({
      history,
      targetUserMsgId: 'u3',
      keepTurns: 1,
      keepBudgetTokens: 100_000,
      minCoveredTokens: 100,
      ...params,
    });

  it('保留本次提問與最近幾輪原文', () => {
    expect(plan()).toEqual({ lastCoveredId: 'a1', coveredLength: 2 });
    expect(plan({ keepTurns: 0 })).toEqual({ lastCoveredId: 'a2', coveredLength: 4 });
  });

  it('保留的輪次超過預算時一併摘要', () => {
    expect(plan({ keepBudgetTokens: 10 })?.lastCoveredId).toBe('a2');
  });

  it('沒有值得壓縮的內容時回傳 null', () => {
    expect(plan({ keepTurns: 5 })).toBeNull();
    expect(plan({ minCoveredTokens: 100_000 })).toBeNull();
  });

  it('手動壓縮涵蓋全部，且從上一個摘要之後算起', () => {
    expect(plan({ targetUserMsgId: null })?.lastCoveredId).toBe('u3');
    const marked = history.map((m) => (m.id === 'a1' ? { ...m, compaction: marker } : m));
    expect(plan({ history: marked, keepTurns: 0 })).toEqual({
      lastCoveredId: 'a2',
      coveredLength: 4,
    });
  });
});

describe('送出的訊息', () => {
  const marked = history.map((m) => (m.id === 'a1' ? { ...m, compaction: marker } : m));

  it('以摘要取代標記之前（含）的紀錄', () => {
    const api = buildApiMessages({ systemPrompt: '系統', history: marked, targetUserMsgId: 'u3' });
    expect(api.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(api[1].content).toContain(marker.summary);
    expect(api[1].content).toContain('問二');
    expect(JSON.stringify(api)).not.toContain('問一');
  });

  it('重新回答標記之前的提問時不使用該摘要', () => {
    const api = buildApiMessages({ systemPrompt: '', history: marked, targetUserMsgId: 'u1' });
    expect(JSON.stringify(api)).not.toContain(marker.summary);
  });

  it('編輯或刪除較早的訊息後丟棄失效的摘要', () => {
    expect(latestCompaction(dropCompactionsFrom(marked, 0))).toBeNull();
    expect(latestCompaction(dropCompactionsFrom(marked, 3))?.index).toBe(1);
  });

  it('用量估算以摘要取代舊紀錄', () => {
    const usage = (list: ChatMessage[]) =>
      estimateContextUsage({
        messages: list,
        contextWindow: 100_000,
        draftInput: '',
        draftAttachments: [],
        draftImageCount: 0,
        systemPrompt: '',
      }).usedTokens;
    expect(usage(marked)).toBeLessThan(usage(history) * 0.7);
  });
});

describe('工具輪次的裁減', () => {
  const messages: ApiChatMessage[] = [
    { role: 'system', content: '系統' },
    { role: 'user', content: '請修改程式' },
    ...toolRound(1),
    ...toolRound(2),
    ...toolRound(3),
  ];

  it('省略較早的輸出、參數與思考，保留最近的結果與配對', () => {
    const pruned = pruneToolHistory(messages, 1);
    expect(pruned).toHaveLength(messages.length);
    expect(pruned[3].content).toContain('已省略');
    expect(pruned[3].tool_call_id).toBe('c1');
    expect(pruned[2].reasoning_content).toBeUndefined();
    expect(pruned[2].tool_calls?.[0].function.arguments).toContain('omitted');
    expect(pruned[7].content).toBe(messages[7].content);
    expect(pruned[6].reasoning_content).toBe('思考 3');
    // 原陣列不受影響
    expect(messages[3].content).toHaveLength(2000);
  });

  it('摘要後保留系統提示、提問與最近輪次', () => {
    const cut = summaryCut(messages, 1, 1)!;
    const result = applyTurnSummary(messages, 1, cut, '已讀過兩個檔案');
    expect(result.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(result.messages[1].content).toContain('已讀過兩個檔案');
    expect(result.messages[1].content).toContain('請修改程式');
    expect(result.turnStartIndex).toBe(1);
  });

  it('摘要請求超過預算時先截短長訊息，不丟掉原始要求', () => {
    const fitted = fitForSummary(
      [
        { role: 'user', content: '請記住我喜歡芒果。' + '筆記內容。'.repeat(2000) },
        { role: 'assistant', content: '好的。' },
      ],
      2000,
    );
    expect(fitted).toHaveLength(2);
    expect(fitted[0].content).toContain('芒果');
    expect(estimateApiTokens(fitted)).toBeLessThanOrEqual(2000);
  });

  it('摘要請求超過預算時，工具結果不脫離它的呼叫', () => {
    const fitted = fitForSummary(messages, 300);
    expect(fitted[0].role).toBe('system');
    expect(fitted[1].content).toBe('請修改程式');
    expect(fitted[2].role).not.toBe('tool');
    // 原陣列不受影響
    expect(messages[2].reasoning_content).toBe('思考 1');
    expect(estimateApiTokens(fitted)).toBeLessThan(estimateApiTokens(messages));
  });
});

describe('呼叫模型壓縮', () => {
  it('讀取引擎回報的 Context 上限', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ data: [{ id: 'qwen', context_length: 65536 }] }),
      ),
    );
    expect(await fetchContextWindow(engine)).toBe(65536);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    expect(await fetchContextWindow(engine)).toBeUndefined();
  });

  it('摘要紀錄時停用思考，並回傳標記位置', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => sse('整理後的摘要'));
    vi.stubGlobal('fetch', fetchMock);
    const result = await compactHistory({
      engine: { ...engine, incognito: true },
      contextWindow: 100_000,
      signal: new AbortController().signal,
      systemPrompt: '',
      history,
      targetUserMsgId: 'u3',
      keepTurns: 1,
    });
    expect(result?.messageId).toBe('a1');
    expect(result?.compaction.summary).toBe('整理後的摘要');
    expect(result?.compaction.staleThroughId).toBe('a2');
    expect(result!.compaction.tokensAfter).toBeLessThan(result!.compaction.tokensBefore);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.chat_template_kwargs.enable_thinking).toBe(false);
    expect(body.cache_prompt).toBe(false);
  });

  it('模型摘要失敗時改用節錄', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('壞掉', { status: 500 })));
    const result = await compactHistory({
      engine,
      contextWindow: 100_000,
      signal: new AbortController().signal,
      systemPrompt: '',
      history,
      targetUserMsgId: null,
      keepTurns: 0,
    });
    expect(result?.compaction.fallback).toBe(true);
    expect(result?.compaction.summary).toContain('使用者');
  });

  it('裁減就足夠時不呼叫模型；引擎回報超出上限時摘要較早輪次', async () => {
    const fetchMock = vi.fn(async () => sse('工具摘要'));
    vi.stubGlobal('fetch', fetchMock);
    const messages: ApiChatMessage[] = [
      { role: 'user', content: '請修改程式' },
      ...Array.from({ length: 10 }, (_, i) => toolRound(i + 1)).flat(),
    ];
    const params = {
      engine,
      contextWindow: 100_000,
      signal: new AbortController().signal,
      messages,
      turnStartIndex: 0,
    };

    const pruned = await compactTurn({ ...params, targetTokens: 50_000, aggressive: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pruned?.messages).toHaveLength(messages.length);

    const summarized = await compactTurn({ ...params, targetTokens: 100, aggressive: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summarized?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(summarized?.messages[0].content).toContain('工具摘要');
  });
});
