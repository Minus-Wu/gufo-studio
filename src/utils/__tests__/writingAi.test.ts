import { afterEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_STATUS } from '../../store/useStudioStore';
import {
  extractWritingProposals,
  parseChapterPlanResponse,
  parseLoreProposalResponse,
  streamWritingLlm,
} from '../writingAi';

describe('writingAi 結構化提案與串流工具', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('優先從原生 tool_calls 解析 5 種互動提案', () => {
    const { cleanContent, proposals } = extractWritingProposals('我整理了幾個方向：', [
      {
        id: 'c1',
        type: 'function',
        function: {
          name: 'offer_choices',
          arguments: JSON.stringify({
            prompt: '選擇第一章開場',
            options: [
              { id: 'A', title: '方案 A', description: '從鐘塔城開場' },
              { id: 'B', title: '方案 B', description: '倒敘開場' },
            ],
          }),
        },
      },
      {
        id: 'c2',
        type: 'function',
        function: {
          name: 'propose_lore_entries',
          arguments: JSON.stringify({
            entries: [
              { category: 'character', title: '柯拉', aliases: '礦工', content: '熟悉地下礦坑' },
            ],
          }),
        },
      },
      {
        id: 'c3',
        type: 'function',
        function: {
          name: 'propose_chapters',
          arguments: JSON.stringify({
            chapters: [{ title: '第一章 殘響', synopsis: '礦坑發生異變' }],
          }),
        },
      },
      {
        id: 'c4',
        type: 'function',
        function: {
          name: 'propose_work_meta',
          arguments: JSON.stringify({ title: '鐘塔紀事', tags: ['奇幻', '懸疑'], style_prompt: '冷冽' }),
        },
      },
      {
        id: 'c5',
        type: 'function',
        function: {
          name: 'propose_chapter_edit',
          arguments: JSON.stringify({
            mode: 'replace_passage',
            reason: '加強畫面感',
            original_text: '他走了。',
            new_text: '他披上濕透的大衣，頭也不回地踏入濃霧。',
          }),
        },
      },
    ]);

    expect(cleanContent).toBe('我整理了幾個方向：');
    expect(proposals.map((p) => p.kind)).toEqual([
      'choices',
      'lore',
      'chapters',
      'work_meta',
      'chapter_edit',
    ]);
  });

  it('相容 JSON code block 降級格式並自正文移除原始區塊', () => {
    const raw = [
      '以下是建議：',
      '```writing-actions',
      JSON.stringify({
        tool: 'offer_choices',
        arguments: { options: [{ title: 'A', description: '熱血路線' }] },
      }),
      '```',
    ].join('\n');
    const { cleanContent, proposals } = extractWritingProposals(raw, []);
    expect(cleanContent).toBe('以下是建議：');
    expect(proposals).toHaveLength(1);
    expect(proposals[0].kind).toBe('choices');
  });

  it('parseChapterPlanResponse 支援 Markdown 條列退回解析', () => {
    const md = '- **第一章 啟程**：主角離開家鄉\n- **第二章 迷霧**：抵達港口遇見線人';
    expect(parseChapterPlanResponse(md, [])).toEqual([
      { title: '第一章 啟程', synopsis: '主角離開家鄉' },
      { title: '第二章 迷霧', synopsis: '抵達港口遇見線人' },
    ]);
  });

  it('parseLoreProposalResponse 支援 Markdown 分類條列退回解析', () => {
    const md = '- [角色] 瑟蘭：被逐出聖殿的抄寫員\n- [地點] 鐘塔城：建於礦坑之上的邊境之都';
    expect(parseLoreProposalResponse(md, [])).toEqual([
      { category: 'character', title: '瑟蘭', aliases: '', content: '被逐出聖殿的抄寫員' },
      { category: 'location', title: '鐘塔城', aliases: '', content: '建於礦坑之上的邊境之都' },
    ]);
  });

  it('streamWritingLlm 在無痕模式強制帶入 cache_prompt: false 並聚合 tool_calls', async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '好，' } }] })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_1', function: { name: 'offer_choices', arguments: '{"opt' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'ions":[{"title":"A","description":"d"}]}' } }],
            },
          },
        ],
      })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');

    const encoder = new TextEncoder();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sse));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const res = await streamWritingLlm({
      llm: {
        status: { ...INITIAL_STATUS, state: 'running' },
        incognito: true,
        modelFamily: 'qwen3.8-flash-next',
        thinkMode: false,
        reasoningEffort: 'none',
        temperature: 0.7,
      },
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
    });

    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body.cache_prompt).toBe(false);
    expect(res.content).toBe('好，');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].function.name).toBe('offer_choices');
  });
});
