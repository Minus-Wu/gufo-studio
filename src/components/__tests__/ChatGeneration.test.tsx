import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { useStudioStore } from '../../store/useStudioStore';
import { KnowledgeBaseSummary } from '../../types';
import { DEFAULT_MCP_CONFIG } from '../../utils/toolCalling';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../utils/webSearchHelpers';
import {
  called,
  createDeferred,
  db,
  detailOf,
  invokeMock,
  lastMessageOf,
  newChatButton,
  overrides,
  registerMcpTool,
  renderChat,
  resetChatBackend,
  send,
  sseResponse,
  stopAndWaitUntilIdle,
} from './chatTestHarness';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

interface SentMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> & { messages: SentMessage[] };
}

type Reply = Response | ((signal: AbortSignal) => Response | Promise<Response>);

let requests: SentRequest[];

/** 依序回應每次請求；與實際的 fetch 相同，已中止時直接失敗。 */
function mockReplies(...replies: Reply[]) {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      requests.push({
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string),
      });
      const reply = replies[requests.length - 1];
      if (!reply) throw new Error(`未預期的第 ${requests.length} 次請求`);
      return typeof reply === 'function' ? reply(init.signal!) : reply;
    }),
  );
}

const toolCall = (name: string, args: unknown, id = 'c1') => ({
  tool_calls: [
    {
      index: 0,
      id,
      function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
    },
  ],
});

/** 由測試控制內容的串流；中止時讀取會失敗，與實際的 fetch 相同。 */
function controlledStream(signal: AbortSignal) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
  });
  signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
  return {
    response: new Response(body, { status: 200 }),
    bytes: (chunk: Uint8Array) => controller.enqueue(chunk),
    text: (chunk: string) => controller.enqueue(encoder.encode(chunk)),
    close: () => controller.close(),
  };
}

/** 等生成結束，回傳對話 A 已儲存的最後一則訊息。 */
async function finished() {
  await waitFor(() => expect(newChatButton()).toBeEnabled());
  return lastMessageOf('A')!;
}

const lastSent = (index: number) => requests[index].body.messages.slice(-1)[0];

const webHit = {
  title: '標題',
  url: 'https://example.com/a',
  domain: 'example.com',
  snippet: '網路摘要',
};
const webResult = {
  query: '',
  provider_used: 'mock',
  hits: [webHit],
  warning: null,
  elapsed_ms: 7,
};
const ragHit = {
  chunk_id: 'k1',
  kb_id: 'kb1',
  kb_name: '產品文件',
  doc_id: 'd1',
  doc_name: 'spec.md',
  chunk_index: 0,
  content: '知識庫內容',
  score: 1,
  bm25_score: 1,
  vector_score: null,
  match_mode: 'bm25',
};
const ragResult = { hits: [ragHit], used_embedding: false, warning: null, elapsed_ms: 5 };
const kb: KnowledgeBaseSummary = {
  id: 'kb1',
  name: '產品文件',
  description: '',
  created_at: 1,
  updated_at: 1,
  doc_count: 1,
  chunk_count: 1,
  embedded_chunk_count: 0,
  embedding_model_tag: null,
};

describe('對話生成流程', () => {
  beforeEach(() => {
    resetChatBackend();
    useStudioStore.setState({ engines: enginesWith({}) });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('請求內容', () => {
    it('送出系統提示、歷史、附件與圖片，略過不送入模型的訊息', async () => {
      const attachment = { id: 'f', name: 'a.txt', mimeType: 'text/plain', size: 3, content: '附件內容' };
      overrides.chat_get_session = () => ({
        ...detailOf('A'),
        systemPrompt: '  你是助理  ',
        messages: [
          { id: 'x', role: 'assistant', content: '不送出', timestamp: 1, excludeFromContext: true },
          { id: 'u1', role: 'user', content: '看附件', timestamp: 1, attachments: [attachment] },
          { id: 'r1', role: 'assistant', content: 'A 的回答', timestamp: 1, reasoning: '想法' },
          { id: 'e1', role: 'assistant', content: '  ', timestamp: 1 },
          { id: 'u2', role: 'user', content: '看圖', timestamp: 1, images: [{ url: 'data:image/png;base64,AA' }] },
        ],
      });
      mockReplies(sseResponse({ content: '好' }));
      await renderChat({ status: { api_key: 'test-key', served_model_name: 'demo' }, defaultTemperature: 0.4 });
      send('新問題');
      await finished();

      expect(requests[0].url).toBe('http://127.0.0.1:12223/v1/chat/completions');
      expect(requests[0].headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key',
      });
      expect(requests[0].body).toEqual({
        model: 'demo',
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0.4,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: 'system', content: '你是助理' },
          { role: 'user', content: '【附件 1：a.txt (3 B)】\n```txt\n附件內容\n```\n\n看附件' },
          { role: 'assistant', content: 'A 的回答', reasoning_content: '想法' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '看圖' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
            ],
          },
          { role: 'user', content: '新問題' },
        ],
      });
    });

    it.each([
      ['qwen3.8-flash-next', 'on', 'high', { chat_template_kwargs: { enable_thinking: true } }],
      ['inkling-2-mini', 'on', 'auto', {}],
      ['inkling-2-mini', 'off', 'high', { reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } }],
      ['inkling-2-mini', 'on', 'high', { reasoning_effort: 'high', chat_template_kwargs: { enable_thinking: true } }],
      ['qwen4-35b-a3b', 'on', 'auto', {}],
      ['qwen4-35b-a3b', 'off', 'high', { chat_template_kwargs: { enable_thinking: false } }],
      ['qwen4-35b-a3b', 'on', 'low', { reasoning_effort: 'low', chat_template_kwargs: { enable_thinking: true } }],
    ] as const)('%s 思考 %s、深度 %s 的推理參數', async (family, think, effort, expected) => {
      mockReplies(sseResponse({ content: '好' }));
      await renderChat({
        status: { model_family: family },
        defaultThink: think,
        defaultReasoningEffort: effort,
      });
      send('問題');
      await finished();
      const { reasoning_effort, chat_template_kwargs } = requests[0].body;
      expect({ reasoning_effort, chat_template_kwargs }).toEqual({
        reasoning_effort: undefined,
        chat_template_kwargs: undefined,
        ...expected,
      });
    });
  });

  describe('串流', () => {
    it('可接續被切開的行與多位元組字元，並採用伺服器的統計', async () => {
      let stream!: ReturnType<typeof controlledStream>;
      mockReplies((signal) => {
        stream = controlledStream(signal);
        return stream.response;
      });
      await renderChat();
      send('問題');
      await waitFor(() => expect(requests).toHaveLength(1));

      const line = new TextEncoder().encode(
        `: 註解\r\ndata: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思考' } }] })}\r\n`,
      );
      for (const byte of line) stream.bytes(new Uint8Array([byte]));
      stream.text('data: 不是 JSON\n');
      stream.text(`data:${JSON.stringify({ choices: [{ delta: { reasoning: '中' } }] })}\n`);
      stream.text(`data: ${JSON.stringify({ choices: [{ delta: { content: '答案' } }] })}\n\n`);
      stream.text(
        `data: ${JSON.stringify({
          choices: [{ timings: { predicted_per_second: 42.04 } }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        })}\n\n`,
      );
      stream.text(`data: [DONE]\n\ndata: ${JSON.stringify({ choices: [{ delta: { content: '忽略' } }] })}\n\n`);

      const reply = await finished();
      expect(reply).toMatchObject({
        content: '答案',
        reasoning: '思考中',
        reasoningDurationMs: expect.any(Number),
        metrics: { approximate: false, tokensPerSec: 42, promptTokens: 10, completionTokens: 3 },
      });
      expect(reply.excludeFromContext).toBeUndefined();
      expect(reply).not.toHaveProperty('statusNote');
    });

    it('伺服器沒有提供統計時使用估算值', async () => {
      mockReplies(sseResponse({ content: '一' }, { content: '二' }));
      await renderChat();
      send('問題');
      expect((await finished()).metrics).toMatchObject({ approximate: true, completionTokens: 2 });
    });

    it('HTTP 錯誤會顯示伺服器訊息，且之後不送入模型', async () => {
      mockReplies(
        new Response(JSON.stringify({ error: { message: '記憶體不足' } }), {
          status: 500,
          statusText: 'Internal Server Error',
        }),
        sseResponse({ content: '好了' }),
      );
      await renderChat();
      send('問題一');
      expect(await finished()).toMatchObject({
        content: '⚠️ 連線請求失敗：HTTP 500 Internal Server Error：記憶體不足',
        isError: true,
        excludeFromContext: true,
      });

      send('問題二');
      await finished();
      expect(requests[1].body.messages.map((m) => m.content)).toEqual([
        'A 的問題',
        'A 的回答',
        '問題一',
        '問題二',
      ]);
    });

    it('串流途中發生錯誤時保留已產生的內容', async () => {
      mockReplies(
        new Response(
          [
            { choices: [{ delta: { content: '前半段' } }] },
            { error: { message: '引擎中斷' } },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(''),
        ),
      );
      await renderChat();
      send('問題');
      expect(await finished()).toMatchObject({
        content: '前半段\n\n⚠️ 連線請求失敗：引擎中斷',
        isError: true,
        excludeFromContext: true,
      });
    });

    it('串流途中停止時保留已產生的內容，仍可作為上下文', async () => {
      let stream!: ReturnType<typeof controlledStream>;
      mockReplies((signal) => {
        stream = controlledStream(signal);
        return stream.response;
      });
      await renderChat();
      send('問題');
      await waitFor(() => expect(requests).toHaveLength(1));
      stream.text(`data: ${JSON.stringify({ choices: [{ delta: { content: '說到一半' } }] })}\n\n`);
      await screen.findByText('說到一半');
      await stopAndWaitUntilIdle();

      expect(lastMessageOf('A')).toMatchObject({ content: '說到一半', excludeFromContext: false });
      expect(lastMessageOf('A')!.isError).toBeUndefined();
    });

    it('尚無內容就停止時，空白回覆不送入模型', async () => {
      mockReplies((signal) => controlledStream(signal).response);
      await renderChat();
      send('問題');
      await waitFor(() => expect(requests).toHaveLength(1));
      await stopAndWaitUntilIdle();
      expect(lastMessageOf('A')).toMatchObject({ content: '', excludeFromContext: true });
    });
  });

  describe('送出前檢索', () => {
    it('將知識庫與網路結果放在問題之前，並記錄引用', async () => {
      overrides.rag_search = () => ragResult;
      overrides.web_search_query = () => webResult;
      mockReplies(sseResponse({ content: '有依據的回答' }));
      await renderChat({
        ragEnabled: true,
        kbList: [kb],
        selectedKbIds: ['kb1'],
        ragConfig: { ...useStudioStore.getState().ragConfig, system_prompt_template: '資料：{{context}}' },
        webSearchEnabled: true,
        webSearchConfig: { ...DEFAULT_WEB_SEARCH_CONFIG, prompt_template: '網路：{{results}}' },
      });
      send('查詢');

      expect(await finished()).toMatchObject({
        content: '有依據的回答',
        ragHits: [ragHit],
        ragElapsedMs: 5,
        webHits: [webHit],
        webProviderUsed: 'mock',
        webElapsedMs: 7,
      });
      expect(invokeMock).toHaveBeenCalledWith('rag_search', { kbIds: ['kb1'], query: '查詢' });
      const prompt = lastSent(0).content as string;
      expect(prompt).toMatch(/^資料：[\s\S]*知識庫內容[\s\S]*網路：[\s\S]*網路摘要[\s\S]*【使用者問題】\n查詢$/);
      // 加入的內容只用於這次請求，不改變儲存的提問
      expect(db.get('A')!.messages.slice(-2)[0].content).toBe('查詢');
    });

    it('檢索失敗時顯示警告，並以原始問題送出', async () => {
      overrides.rag_search = () => Promise.reject('索引損毀');
      overrides.web_search_query = () => Promise.reject('離線');
      mockReplies(sseResponse({ content: '直接回答' }));
      await renderChat({ ragEnabled: true, kbList: [kb], selectedKbIds: ['kb1'], webSearchEnabled: true });
      send('查詢');

      expect(await finished()).toMatchObject({
        content: '直接回答',
        ragWarning: '知識庫檢索失敗：索引損毀',
        webWarning: '網路搜尋失敗，本次改以原始問題送出：離線',
      });
      expect(lastSent(0).content).toBe('查詢');
    });
  });

  describe('工具呼叫', () => {
    it('將工具結果送回模型並接續回答', async () => {
      registerMcpTool({ requireApproval: false });
      overrides.mcp_call_tool = () => ({ content: '工具結果', is_error: false, elapsed_ms: 12 });
      mockReplies(
        sseResponse({ reasoning_content: '先查' }, { content: '查詢中' }, toolCall('mcp__srv__slow', { a: 1 })),
        sseResponse({ content: '完成' }),
      );
      await renderChat();
      send('請呼叫工具');

      const reply = await finished();
      expect(reply.content).toBe('查詢中\n\n完成');
      expect(reply.toolTraces).toEqual([
        {
          id: 'c1-0-0',
          name: 'mcp__srv__slow',
          source: 'MCP:Srv',
          argumentsJson: '{"a":1}',
          status: 'completed',
          result: '工具結果',
          elapsedMs: 12,
        },
      ]);
      expect(invokeMock).toHaveBeenCalledWith('mcp_call_tool', {
        serverId: 'srv',
        toolName: 'slow',
        arguments: { a: 1 },
      });
      expect(requests[0].body.tool_choice).toBe('auto');
      expect(requests[1].body.messages.slice(-2)).toEqual([
        {
          role: 'assistant',
          content: '查詢中',
          reasoning_content: '先查',
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'mcp__srv__slow', arguments: '{"a":1}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', name: 'mcp__srv__slow', content: '工具結果' },
      ]);
    });

    it('按下拒絕後不執行工具，並告知模型', async () => {
      registerMcpTool({ requireApproval: true });
      mockReplies(sseResponse(toolCall('mcp__srv__slow', {})), sseResponse({ content: '了解' }));
      await renderChat();
      send('請呼叫工具');
      fireEvent.click(await screen.findByRole('button', { name: '拒絕' }));

      expect(await finished()).toMatchObject({
        content: '了解',
        toolTraces: [{ status: 'denied', elapsedMs: 0 }],
      });
      expect(called('mcp_call_tool')).toBe(0);
      expect(lastSent(1).content).toBe('{"error":"User denied tool execution."}');
    });

    it('允許後才執行工具', async () => {
      registerMcpTool({ requireApproval: true });
      overrides.mcp_call_tool = () => ({ content: '', is_error: true, elapsed_ms: 3 });
      mockReplies(sseResponse(toolCall('mcp__srv__slow', {})), sseResponse({ content: '好' }));
      await renderChat();
      send('請呼叫工具');
      const allow = await screen.findByRole('button', { name: '允許執行' });
      expect(called('mcp_call_tool')).toBe(0);
      fireEvent.click(allow);

      expect((await finished()).toolTraces).toMatchObject([{ status: 'error', result: '(empty result)' }]);
      expect(called('mcp_call_tool')).toBe(1);
    });

    it('編輯檔案工具先做 dry-run 並在核准視窗顯示 Unified Diff，允許後才寫入', async () => {
      useStudioStore.setState({
        agentToolsEnabled: true,
        mcpConfig: {
          ...DEFAULT_MCP_CONFIG,
          builtin_code_tools: true,
          auto_approve_code_write: false,
        },
      });
      overrides.code_preview_edit = () => ({
        path: 'src/app.ts',
        diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;',
        addedLines: 1,
        removedLines: 1,
        created: false,
        replacements: 1,
      });
      overrides.code_edit_file = () => ({
        path: 'src/app.ts',
        bytesWritten: 12,
        addedLines: 1,
        removedLines: 1,
        created: false,
        replacements: 1,
        diff: '',
      });
      mockReplies(
        sseResponse(
          toolCall('code_edit_file', {
            path: 'src/app.ts',
            old_text: 'const a = 1;',
            new_text: 'const a = 2;',
          }),
        ),
        sseResponse({ content: '修改完成' }),
      );
      await renderChat({ workspacePath: 'D:\\Code\\Demo' });
      send('幫我把 a 改成 2');

      expect(await screen.findByText('-const a = 1;')).toBeInTheDocument();
      expect(screen.getByText('+const a = 2;')).toBeInTheDocument();
      expect(called('code_preview_edit')).toBe(1);
      expect(called('code_edit_file')).toBe(0);

      fireEvent.click(screen.getByRole('button', { name: '允許執行' }));
      expect((await finished()).content).toBe('修改完成');
      expect(called('code_edit_file')).toBe(1);
    });

    it('同輪多檔編輯時自動建立與追加快照並遞增 codeWorkspaceRevision', async () => {
      const { useWorkspaceStore } = await import('../../store/useWorkspaceStore');
      const revBefore = useWorkspaceStore.getState().codeWorkspaceRevision;
      useStudioStore.setState({
        agentToolsEnabled: true,
        mcpConfig: {
          ...DEFAULT_MCP_CONFIG,
          builtin_code_tools: true,
          auto_approve_code_write: true,
        },
      });
      overrides.code_create_checkpoint = () => ({
        id: 'cp-turn-1',
        label: '修改兩檔',
        source: 'agent',
        createdAt: 1,
        fileCount: 1,
        files: [],
      });
      overrides.code_append_checkpoint_file = () => ({
        id: 'cp-turn-1',
        label: '修改兩檔',
        source: 'agent',
        createdAt: 1,
        fileCount: 2,
        files: [],
      });
      overrides.code_edit_file = () => ({
        path: 'src/a.ts',
        bytesWritten: 10,
        addedLines: 1,
        removedLines: 1,
        created: false,
        replacements: 1,
        diff: '',
      });
      mockReplies(
        sseResponse(
          toolCall('code_edit_file', { path: 'src/a.ts', old_text: '1', new_text: '2' }, 'c1'),
        ),
        sseResponse(
          toolCall('code_edit_file', { path: 'src/b.ts', old_text: '3', new_text: '4' }, 'c2'),
        ),
        sseResponse({ content: '兩檔都改好了' }),
      );
      await renderChat({ workspacePath: 'D:\\Code\\Demo' });
      send('修改兩檔');

      expect((await finished()).content).toBe('兩檔都改好了');
      expect(called('code_create_checkpoint')).toBe(1);
      expect(called('code_append_checkpoint_file')).toBe(1);
      expect(invokeMock).toHaveBeenCalledWith(
        'code_append_checkpoint_file',
        expect.objectContaining({ checkpointId: 'cp-turn-1', path: 'src/b.ts' }),
      );
      expect(useWorkspaceStore.getState().codeWorkspaceRevision).toBe(revBefore + 2);
    });

    it('未知工具、參數錯誤與執行失敗都會回報給模型，不中斷回答', async () => {
      registerMcpTool({ requireApproval: false });
      overrides.mcp_call_tool = () => Promise.reject(new Error('連線中斷'));
      mockReplies(
        sseResponse(toolCall('no_such_tool', {})),
        sseResponse(toolCall('mcp__srv__slow', '{壞掉')),
        sseResponse(toolCall('mcp__srv__slow', {})),
        sseResponse({ content: '改用其他方式' }),
      );
      await renderChat();
      send('請呼叫工具');

      const reply = await finished();
      expect(reply.content).toBe('改用其他方式');
      expect(reply.toolTraces!.map((trace) => trace.status)).toEqual(['error', 'error', 'error']);
      expect(lastSent(1).content).toBe('{"error":"Unknown tool: no_such_tool"}');
      expect(lastSent(2).content).toContain('Invalid JSON arguments');
      expect(lastSent(3).content).toBe('{"error":"連線中斷"}');
      expect(called('mcp_call_tool')).toBe(1);
    });

    it('達到最大輪數後停止呼叫', async () => {
      registerMcpTool({ requireApproval: false });
      useStudioStore.setState({ mcpConfig: { ...DEFAULT_MCP_CONFIG, max_tool_rounds: 2 } });
      overrides.mcp_call_tool = () => ({ content: '結果', is_error: false, elapsed_ms: 1 });
      const again = () => sseResponse(toolCall('mcp__srv__slow', {}));
      mockReplies(again, again, again);
      await renderChat();
      send('請呼叫工具');
      const reply = await finished();
      expect(requests).toHaveLength(2);
      expect(reply.toolTraces!.map((trace) => trace.id)).toEqual(['c1-0-0', 'c1-1-1']);
    });

    it('搜尋工具的結果累加到引用，且不會在送出前重複檢索', async () => {
      useStudioStore.setState({ agentToolsEnabled: true });
      overrides.web_search_query = () => webResult;
      overrides.rag_search = () => ragResult;
      mockReplies(
        sseResponse(toolCall('web_search', { query: ' 關鍵字 ' })),
        sseResponse(toolCall('web_search', {})),
        sseResponse(toolCall('rag_search', { query: '文件', kb_ids: ['kb9'] })),
        sseResponse({ content: '整理完成' }),
      );
      await renderChat({ ragEnabled: true, kbList: [kb], selectedKbIds: ['kb1'], webSearchEnabled: true });
      send('原始問題');

      expect(await finished()).toMatchObject({
        content: '整理完成',
        webHits: [webHit, webHit],
        webElapsedMs: 14,
        webProviderUsed: 'mock',
        ragHits: [ragHit],
        ragElapsedMs: 5,
      });
      const searches = invokeMock.mock.calls.filter(([cmd]) => cmd === 'web_search_query');
      expect(searches.map(([, payload]) => payload.query)).toEqual(['關鍵字', '原始問題']);
      expect(invokeMock).toHaveBeenCalledWith('rag_search', { kbIds: ['kb9'], query: '文件' });
      expect(requests[0].body.messages.slice(-1)[0].content).toBe('原始問題');
      expect(lastSent(1).content).toContain('網路摘要');
      expect(lastSent(3).content).toContain('知識庫內容');
    });

    it('生成途中設定改變時，後續輪次沿用送出當下的設定', async () => {
      registerMcpTool({ requireApproval: false });
      const tool = createDeferred<unknown>();
      overrides.mcp_call_tool = () => tool.promise;
      mockReplies(sseResponse(toolCall('mcp__srv__slow', {})), sseResponse({ content: '完成' }));
      const { setStatus } = await renderChat({ status: { served_model_name: 'model-a' } });
      send('請呼叫工具');
      await waitFor(() => expect(called('mcp_call_tool')).toBe(1));

      act(() => {
        setStatus({ endpoint: 'http://127.0.0.1:9999/v1', served_model_name: 'model-b' });
        useStudioStore.setState({ agentToolsEnabled: false, mcpTools: [] });
      });
      tool.resolve({ content: '結果', is_error: false, elapsed_ms: 1 });
      await finished();

      expect(requests[1].url).toBe(requests[0].url);
      expect(requests[1].body.model).toBe('model-a');
      expect(requests[1].body.tools).toEqual(requests[0].body.tools);
    });

    it('重複呼叫相同的失敗或逾時指令時會攔截，並強制改為純文字總結', async () => {
      useStudioStore.setState({
        agentToolsEnabled: true,
        mcpConfig: {
          ...DEFAULT_MCP_CONFIG,
          builtin_code_tools: true,
          auto_approve_code_exec: true,
        },
      });
      overrides.code_run_command = () => ({
        command: 'cargo build -p studio',
        cwd: 'D:\\Code\\Demo',
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: true,
        elapsedMs: 30000,
      });
      const sameCall = () =>
        sseResponse(toolCall('code_run_command', { command: 'cargo build -p studio' }));
      mockReplies(
        sameCall(),
        sameCall(),
        sameCall(),
        sseResponse({ content: '已停止重試並整理原因' }),
      );

      await renderChat({ workspacePath: 'D:\\Code\\Demo' });
      send('請幫我建置 studio');
      const reply = await finished();

      // 後端指令只會實際執行一次，第 2、3 次都被熔斷器攔截
      expect(called('code_run_command')).toBe(1);
      expect(reply.toolTraces).toHaveLength(3);
      expect(reply.toolTraces!.map((t) => t.status)).toEqual(['error', 'error', 'error']);
      expect(reply.toolTraces![1].result).toContain('blocked_duplicate_failure');
      expect(reply.toolTraces![2].result).toContain('blocked_duplicate_failure');
      // 第 4 次請求已移除 tools，強制模型純文字總結
      expect(requests).toHaveLength(4);
      expect(requests[3].body.tools).toBeUndefined();
      expect(reply.content).toBe('已停止重試並整理原因');
    });

    it('code_show_image 免核准讀取工作區圖片並直接內嵌於回覆中', async () => {
      useStudioStore.setState({
        agentToolsEnabled: true,
        mcpConfig: {
          ...DEFAULT_MCP_CONFIG,
          builtin_code_tools: true,
          auto_approve_code_read: true,
        },
      });
      overrides.code_read_image = () => ({
        path: 'shots/a.jpg',
        name: 'a.jpg',
        mime: 'image/jpeg',
        sizeBytes: 123,
        dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      });
      mockReplies(
        sseResponse(toolCall('code_show_image', { path: 'shots/a.jpg', caption: '角色截圖' })),
        sseResponse({ content: '已將截圖貼在上方。' }),
      );

      await renderChat({ workspacePath: 'D:\\Code\\Demo' });
      send('把 shots/a.jpg 貼給我看');
      const reply = await finished();

      expect(called('code_read_image')).toBe(1);
      expect(reply.images).toEqual([
        {
          url: 'data:image/jpeg;base64,/9j/4AAQ',
          name: 'a.jpg',
          sourcePath: 'shots/a.jpg',
        },
      ]);
      expect(reply.content).toBe('已將截圖貼在上方。');
    });
  });

  describe('生圖工具', () => {
    const imageReply = () => new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }));

    beforeEach(() => {
      useStudioStore.setState({
        agentToolsEnabled: true,
        engines: enginesWith({ image: { state: 'running' } }),
      });
    });

    it('產生的圖片會加入回覆，並將摘要送回模型', async () => {
      overrides.image_gallery_get_settings = () => ({ outputDir: '', autoSave: false });
      mockReplies(
        sseResponse(toolCall('generate_image', { prompt: ' a cat ', negative_prompt: 'dog', steps: 40 })),
        imageReply,
        sseResponse({ content: '畫好了' }),
      );
      await renderChat({ status: { api_key: 'test-key' } });
      send('畫一隻貓');

      const reply = await finished();
      expect(reply.content).toBe('畫好了');
      expect(reply.images).toEqual([
        { url: 'data:image/png;base64,QUJD', name: expect.stringMatching(/^generated-\d+\.png$/) },
      ]);
      expect(requests[1].url).toBe('http://127.0.0.1:12225/v1/images/generations');
      expect(requests[1].headers.Authorization).toBe('Bearer test-key');
      expect(requests[1].body).toEqual({
        model: 'Qwen-Image-2.1-Turbo',
        prompt: 'a cat',
        negative_prompt: 'dog',
        size: '1024x1024',
        steps: 8,
        n: 1,
        seed: expect.any(Number),
      });
      expect(JSON.parse(lastSent(2).content as string)).toMatchObject({
        ok: true,
        steps: 8,
        saved_to_gallery: false,
      });
      expect(called('touch_sidecar_activity')).toBe(2);
      expect(called('wake_sidecar_engine')).toBe(0);
    });

    it('引擎未啟動時先喚醒再生圖', async () => {
      useStudioStore.setState({ engines: enginesWith({}) });
      overrides.get_engine_status = () =>
        enginesWith({ image: { state: 'running', endpoint: 'http://127.0.0.1:7777/v1' } }).image;
      mockReplies(
        sseResponse(toolCall('generate_image', { prompt: 'a cat' })),
        imageReply,
        sseResponse({ content: '畫好了' }),
      );
      await renderChat();
      send('畫一隻貓');
      expect((await finished()).images).toHaveLength(1);
      expect(invokeMock).toHaveBeenCalledWith('wake_sidecar_engine', { role: 'image' });
      expect(requests[1].url).toBe('http://127.0.0.1:7777/v1/images/generations');
    });

    it('圖片產生後立即顯示，存入圖庫前停止仍會保留', async () => {
      const settings = createDeferred<unknown>();
      overrides.image_gallery_get_settings = () => settings.promise;
      mockReplies(sseResponse(toolCall('generate_image', { prompt: 'a cat' })), imageReply);
      await renderChat();
      send('畫一隻貓');
      await waitFor(() =>
        expect(document.querySelector('img[src="data:image/png;base64,QUJD"]')).toBeInTheDocument(),
      );
      expect(called('image_gallery_get_settings')).toBe(1);
      fireEvent.click(screen.getByTitle('停止生成'));
      settings.resolve(null);

      const reply = await finished();
      expect(reply.images).toHaveLength(1);
      expect(reply.excludeFromContext).toBe(false);
      expect(requests).toHaveLength(2);
    });

    it('生圖失敗時回報給模型', async () => {
      mockReplies(
        sseResponse(toolCall('generate_image', { prompt: 'a cat' })),
        new Response('顯存不足', { status: 500 }),
        sseResponse({ content: '無法產生圖片' }),
      );
      await renderChat();
      send('畫一隻貓');
      const reply = await finished();
      expect(reply.images).toBeUndefined();
      expect(reply.toolTraces![0]).toMatchObject({ status: 'error', result: '{"error":"HTTP 500: 顯存不足"}' });
      expect(called('touch_sidecar_activity')).toBe(2);
    });
  });
});
