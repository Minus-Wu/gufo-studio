import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatMessage, ContextCompaction } from '../../types';
import { ChatGenerationParams, GenerationSettings, runChatGeneration } from '../chatGeneration';
import { buildReplyParams, streamRound } from '../chatRound';
import { BuiltToolsRegistry } from '../toolCalling';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const encoder = new TextEncoder();
const event = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const sse = (...deltas: unknown[]) =>
  new Response(deltas.map(event).join('') + 'data: [DONE]\n\n');
const answer = (content: string) => sse({ content });

const LOOP_SENTENCE = 'Wait, let me check the condition again. ';
const loopingReasoning = () =>
  sse(...Array.from({ length: 60 }, () => ({ reasoning_content: LOOP_SENTENCE })));

/** 送出第一段思考後就停住；中止時讀取失敗，與實際的 fetch 相同。 */
const hangingReasoning = (signal: AbortSignal) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(event({ reasoning_content: '想很久' })));
        signal.addEventListener('abort', () =>
          controller.error(new DOMException('aborted', 'AbortError')),
        );
      },
    }),
  );

type Reply = (init: RequestInit, url: string) => Response;

function stubFetch(...replies: Reply[]) {
  const mock = vi.fn(async (url: string, init: RequestInit) => {
    const reply = replies.shift();
    if (!reply) throw new Error(`沒有預期的請求：${url}`);
    return reply(init, url);
  });
  vi.stubGlobal('fetch', mock);
  return {
    mock,
    bodies: () =>
      mock.mock.calls.flatMap(([, init]) =>
        typeof init.body === 'string' ? [JSON.parse(init.body)] : [],
      ),
  };
}

const settings: GenerationSettings = {
  endpoint: 'http://127.0.0.1:12223/v1',
  model: 'qwen',
  modelFamily: 'qwen3.8',
  temperature: 0.2,
  thinkMode: true,
  reasoningEffort: 'auto',
  loopGuard: true,
  maxThinkingTokens: 16384,
  reasoningBudget: -1,
  tools: null,
  maxToolRounds: 1,
  kbList: [],
  selectedKbIds: [],
  ragEnabled: false,
  webSearchEnabled: false,
  sidecarOnDemandWake: false,
  projectId: null,
  projectInstructions: '',
  incognito: false,
};

const user = (id: string, content: string): ChatMessage => ({
  id,
  role: 'user',
  content,
  timestamp: 1,
});

async function generate(
  history: ChatMessage[],
  overrides: Partial<GenerationSettings> = {},
  callbacks: Partial<ChatGenerationParams> = {},
) {
  let reply: Partial<ChatMessage> = {};
  const compactions: Array<[string, ContextCompaction]> = [];
  await runChatGeneration({
    settings: { ...settings, ...overrides },
    signal: new AbortController().signal,
    history,
    targetUserMsg: history[history.length - 1],
    getSystemPrompt: () => '',
    patch: (patch) => {
      reply = { ...reply, ...patch };
    },
    onReasoningProgress: () => {},
    confirmTool: async () => false,
    onCompaction: (id, compaction) => compactions.push([id, compaction]),
    ...callbacks,
  });
  return { reply, compactions };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('思考參數', () => {
  it('一般請求帶思考上限，使用者已設定引擎預算時不覆蓋', () => {
    expect(buildReplyParams(settings, 'normal').reasoningParams).toMatchObject({
      thinking_budget_tokens: 16384,
    });
    expect(
      buildReplyParams({ ...settings, reasoningBudget: 512 }, 'normal').reasoningParams,
    ).not.toHaveProperty('thinking_budget_tokens');
    expect(
      buildReplyParams({ ...settings, reasoningBudget: 512 }, 'short_thinking').reasoningParams,
    ).toMatchObject({ thinking_budget_tokens: 512 });
  });

  it('重試時縮短或停用思考並加上重複懲罰', () => {
    const short = buildReplyParams(settings, 'short_thinking');
    expect(short.reasoningParams).toMatchObject({
      thinking_budget_tokens: 2048,
      repeat_penalty: 1.05,
    });
    expect(short.temperature).toBe(0.7);
    const off = buildReplyParams(settings, 'no_thinking');
    expect(off.reasoningParams).toMatchObject({
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(off.reasoningParams).not.toHaveProperty('thinking_budget_tokens');
  });
});

describe('迴圈偵測與重試', () => {
  it('丟棄重複的思考，縮短思考後重送', async () => {
    const onLoopDetected = vi.fn();
    const { bodies } = stubFetch(loopingReasoning, () => answer('答案是 42。'));
    const { reply } = await generate([user('u1', '問題')], {}, { onLoopDetected });

    expect(reply.content).toBe('答案是 42。');
    expect(reply.reasoning).toBeUndefined();
    expect(reply.stopReason).toBeUndefined();
    expect(onLoopDetected).toHaveBeenCalledWith('reasoning');
    expect(bodies()[1].thinking_budget_tokens).toBe(2048);
    expect(bodies()[1].messages).toEqual(bodies()[0].messages);
  });

  it('重試用完後停止，並留下不送回模型的說明', async () => {
    const { mock, bodies } = stubFetch(loopingReasoning, loopingReasoning, loopingReasoning);
    const { reply } = await generate([user('u1', '問題')]);

    expect(mock).toHaveBeenCalledTimes(3);
    expect(bodies()[2].chat_template_kwargs.enable_thinking).toBe(false);
    expect(reply.stopReason).toBe('reasoning_loop');
    expect(reply.content).toContain('重複迴圈');
    expect(reply.excludeFromContext).toBe(true);
  });

  it('停用偵測時照常接收', async () => {
    const { mock } = stubFetch(loopingReasoning);
    const { reply } = await generate([user('u1', '問題')], { loopGuard: false });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(reply.reasoning).toContain(LOOP_SENTENCE);
  });

  it('略過思考後停用思考重送', async () => {
    const { bodies } = stubFetch(
      (init) => hangingReasoning(init.signal as AbortSignal),
      () => answer('直接回答'),
    );
    let content = '';
    let reasoning = '';
    let skip: (() => void) | null = null;
    const result = await streamRound({
      settings,
      signal: new AbortController().signal,
      messages: [{ role: 'user', content: '問題' }],
      onDelta: (delta) => {
        content += delta.content;
        reasoning += delta.reasoning;
        if (delta.reasoning) queueMicrotask(() => skip?.());
      },
      checkpoint: () => () => {
        content = '';
        reasoning = '';
      },
      onRetry: () => {},
      onSkipThinkingAvailable: (next) => {
        skip = next;
      },
    });

    expect(result.content).toBe('直接回答');
    expect(content).toBe('直接回答');
    expect(reasoning).toBe('');
    expect(bodies()[1].chat_template_kwargs.enable_thinking).toBe(false);
    expect(skip).toBeNull();
  });
});

describe('自動壓縮', () => {
  const autoCompact = { thresholdPercent: 75, contextWindow: 0 };
  const conversation = (size: number): ChatMessage[] => [
    user('u1', '甲'.repeat(size)),
    { id: 'a1', role: 'assistant', content: '乙'.repeat(size), timestamp: 1 },
    user('u2', '接著呢？'),
  ];

  it('超過門檻時先摘要較早的對話', async () => {
    const history = [
      ...conversation(3000).slice(0, 2),
      user('u2', '丙'),
      { id: 'a2', role: 'assistant' as const, content: '丁', timestamp: 1 },
      user('u3', '戊'),
      { id: 'a3', role: 'assistant' as const, content: '己', timestamp: 1 },
      user('u4', '最後的問題'),
    ];
    const { bodies } = stubFetch(
      () => Response.json({ data: [{ id: 'qwen', context_length: 8000 }] }),
      () => answer('較早對話的摘要'),
      () => answer('回答'),
    );
    const { reply, compactions } = await generate(history, { autoCompact });

    expect(reply.content).toBe('回答');
    expect(compactions).toHaveLength(1);
    expect(compactions[0][0]).toBe('a1');
    const sent = JSON.stringify(bodies()[1].messages);
    expect(sent).toContain('較早對話的摘要');
    expect(sent).not.toContain('甲甲甲');
  });

  it('遠低於設定的上限時不詢問引擎', async () => {
    const { mock } = stubFetch(() => answer('回答'));
    await generate(conversation(3000), {
      autoCompact: { thresholdPercent: 75, contextWindow: 131072 },
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('引擎回報超出上限時壓縮後重送一次', async () => {
    const overflow = () =>
      Response.json(
        {
          error: {
            message: 'prompt exceeds the 2000-token context; increase --context',
            code: 'context_length_exceeded',
          },
        },
        { status: 400 },
      );
    const { mock } = stubFetch(
      overflow,
      () => answer('摘要'),
      () => answer('回答'),
    );
    const { reply, compactions } = await generate(conversation(800), { autoCompact });

    expect(mock).toHaveBeenCalledTimes(3);
    expect(reply.content).toBe('回答');
    expect(reply.isError).toBeUndefined();
    expect(compactions).toHaveLength(1);
  });

  const autoTools: BuiltToolsRegistry = {
    tools: [
      {
        type: 'function',
        function: { name: 'lookup', description: '查詢', parameters: { type: 'object' } },
      },
    ],
    lookup: new Map(),
    hasBuiltinRagSearch: false,
    hasBuiltinWebSearch: false,
    hasBuiltinImageGen: false,
    hasBuiltinCodeTools: false,
  };
  const toolCall = (id: string) => () =>
    sse({
      tool_calls: [{ index: 0, id, function: { name: 'lookup', arguments: `{"q":"${id}"}` } }],
    });
  const overflow = () =>
    Response.json(
      {
        error: {
          message: 'prompt exceeds the 2000-token context; increase --context',
          code: 'context_length_exceeded',
        },
      },
      { status: 400 },
    );
  const roles = (body: { messages: Array<{ role: string }> }) => body.messages.map((m) => m.role);

  it('插入新指示後超出上限，重送仍保留指示', async () => {
    let steered = false;
    const { bodies } = stubFetch(
      toolCall('c1'),
      overflow,
      () => answer('先前工作的摘要'),
      () => answer('照新指示回答'),
    );
    const { reply } = await generate(
      [user('u1', '原本的問題')],
      { autoCompact, tools: autoTools, maxToolRounds: 5 },
      {
        consumeSteeringMessage: () => {
          if (steered) return null;
          steered = true;
          return { userMsg: user('u2', '改做這件事') };
        },
      },
    );

    const resent = bodies()[3].messages;
    expect(resent[resent.length - 1].content).toContain('改做這件事');
    expect(resent[resent.length - 1].content).toContain('先前工作的摘要');
    expect(reply.content).toBe('照新指示回答');
  });

  it('同一次回覆的不同輪次各自超出上限時都能復原', async () => {
    const { bodies } = stubFetch(
      toolCall('c1'),
      toolCall('c2'),
      overflow,
      () => answer('第一次摘要'),
      toolCall('c3'),
      overflow,
      () => answer('第二次摘要'),
      () => answer('完成'),
    );
    const { reply } = await generate([user('u1', '請查詢')], {
      autoCompact,
      tools: autoTools,
      maxToolRounds: 6,
    });

    expect(reply.isError).toBeUndefined();
    expect(reply.content).toContain('完成');
    expect(roles(bodies()[4])).toEqual(['user', 'assistant', 'tool']);
  });

  it('停用自動壓縮時照常回報錯誤', async () => {
    stubFetch(() =>
      Response.json(
        { error: { message: '超出上限', code: 'context_length_exceeded' } },
        { status: 400 },
      ),
    );
    const { reply } = await generate(conversation(800));
    expect(reply.isError).toBe(true);
    expect(reply.content).toContain('超出上限');
  });
});
