import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_RAG_CONFIG, INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { ChatMessage, ServerStatus } from '../../types';
import { DEFAULT_MCP_CONFIG } from '../../utils/toolCalling';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../utils/webSearchHelpers';
import { ChatView } from '../ChatView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface StoredSession {
  title: string;
  messages: ChatMessage[];
}

/** 模擬後端對話庫：chat_save_messages 與實際行為相同，會取代整個對話。 */
let db: Map<string, StoredSession>;
let saves: Array<{ sessionId: string; messages: ChatMessage[] }>;
/** 個別指令的覆寫實作，用來控制回應時機。 */
let overrides: Record<string, (payload: Record<string, unknown>) => unknown>;

const msg = (id: string, role: 'user' | 'assistant', content: string): ChatMessage => ({
  id,
  role,
  content,
  timestamp: 1,
});

const summaryOf = (id: string) => {
  const s = db.get(id)!;
  return {
    id,
    title: s.title,
    systemPrompt: '',
    modelName: '',
    pinned: false,
    messageCount: s.messages.length,
    preview: '',
    createdAt: 1,
    updatedAt: 1,
  };
};

const detailOf = (id: string) => ({ ...summaryOf(id), messages: [...db.get(id)!.messages] });

function handleInvoke(cmd: string, payload: Record<string, unknown> = {}): unknown {
  if (overrides[cmd]) return overrides[cmd](payload);
  switch (cmd) {
    case 'chat_list_sessions':
      return [...db.keys()].map(summaryOf);
    case 'chat_list_prompt_templates':
      return [];
    case 'chat_get_session':
      return detailOf(payload.sessionId as string);
    case 'chat_create_session': {
      const id = `new-${db.size}`;
      db.set(id, { title: payload.title as string, messages: [] });
      return detailOf(id);
    }
    case 'chat_delete_session':
      db.delete(payload.sessionId as string);
      return null;
    case 'chat_save_messages': {
      const sessionId = payload.sessionId as string;
      const messages = payload.messages as ChatMessage[];
      saves.push({ sessionId, messages });
      if (!db.has(sessionId)) throw new Error('對話不存在');
      db.get(sessionId)!.messages = messages;
      return summaryOf(sessionId);
    }
    default:
      return null;
  }
}

const sseResponse = (...deltas: unknown[]) =>
  new Response(
    [...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}`), 'data: [DONE]', '']
      .join('\n\n'),
    { status: 200 },
  );

async function renderChat(props: { webSearchEnabled?: boolean; status?: Partial<ServerStatus> } = {}) {
  render(
    <ToastProvider>
      <ChatView
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          endpoint: 'http://127.0.0.1:12223/v1',
          ...props.status,
        }}
        kbList={[]}
        ragConfig={INITIAL_RAG_CONFIG}
        ragEnabled={false}
        onToggleRag={() => {}}
        selectedKbIds={[]}
        onToggleKbId={() => {}}
        onOpenRagTab={() => {}}
        webSearchConfig={DEFAULT_WEB_SEARCH_CONFIG}
        webSearchEnabled={props.webSearchEnabled ?? false}
        onToggleWebSearch={() => {}}
        onOpenWebSearchSettings={() => {}}
      />
    </ToastProvider>,
  );
  await screen.findByText('A 的回答');
}

function send(text: string) {
  const box = screen.getByPlaceholderText(/^輸入訊息/);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
}

const called = (cmd: string) => invokeMock.mock.calls.filter(([c]) => c === cmd).length;
const lastMessageOf = (id: string) => db.get(id)?.messages.slice(-1)[0];
const newChatButton = () => screen.getByTitle('建立新對話');
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));

/** 註冊一個 MCP 工具，並讓模型每次都要求呼叫它。 */
function registerMcpTool({ requireApproval }: { requireApproval: boolean }) {
  useStudioStore.setState({
    agentToolsEnabled: true,
    mcpTools: [
      {
        server_id: 'srv',
        server_name: 'Srv',
        tool_name: 'slow',
        qualified_name: 'mcp__srv__slow',
        description: '',
        input_schema: { type: 'object', properties: {} },
        require_approval: requireApproval,
      },
    ],
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      sseResponse({
        tool_calls: [{ index: 0, id: 'c1', function: { name: 'mcp__srv__slow', arguments: '{}' } }],
      }),
    ),
  );
}

/** 按下停止，並等到介面重新允許切換對話。 */
async function stopAndWaitUntilIdle() {
  fireEvent.click(screen.getByTitle('停止生成'));
  await waitFor(() => expect(newChatButton()).toBeEnabled());
}

/** 對話 A 的每一次寫入都必須保留原有訊息，且不得混入其他對話的內容。 */
function expectSessionAIntact(question: string) {
  const savesOfA = saves.filter((s) => s.sessionId === 'A');
  expect(savesOfA.length).toBeGreaterThan(0);
  for (const { messages } of savesOfA) {
    const ids = messages.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['a1', 'a2']));
    expect(ids.filter((id) => id.startsWith('b'))).toEqual([]);
  }
  expect(db.get('A')!.messages.map((m) => m.content)).toEqual(
    expect.arrayContaining(['A 的問題', 'A 的回答', question]),
  );
}

describe('ChatView 對話紀錄儲存', () => {
  beforeEach(() => {
    db = new Map([
      ['A', { title: '對話 A', messages: [msg('a1', 'user', 'A 的問題'), msg('a2', 'assistant', 'A 的回答')] }],
      ['B', { title: '對話 B', messages: [msg('b1', 'user', 'B 的問題'), msg('b2', 'assistant', 'B 的回答')] }],
    ]);
    saves = [];
    overrides = {};
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) =>
      handleInvoke(cmd, payload),
    );
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse({ content: '新的' }, { content: '回覆' })));
    useStudioStore.setState({
      locale: 'zh-TW',
      agentToolsEnabled: false,
      mcpConfig: DEFAULT_MCP_CONFIG,
      mcpTools: [],
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const emptySearchResult = {
    query: '',
    provider_used: 'mock',
    hits: [],
    warning: null,
    elapsed_ms: 1,
  };

  it('搜尋途中停止後開新對話，不會清空原對話', async () => {
    const search = createDeferred<unknown>();
    overrides.web_search_query = () => search.promise;
    await renderChat({ webSearchEnabled: true });

    send('途中停止的問題');
    await waitFor(() => expect(called('web_search_query')).toBe(1));
    await stopAndWaitUntilIdle();
    fireEvent.click(newChatButton());
    await waitFor(() => expect(screen.queryByText('A 的回答')).not.toBeInTheDocument());

    search.resolve(emptySearchResult);
    await flush();
    expectSessionAIntact('途中停止的問題');
  });

  it('搜尋途中停止後切換對話，不會把另一個對話寫進原對話', async () => {
    const search = createDeferred<unknown>();
    overrides.web_search_query = () => search.promise;
    await renderChat({ webSearchEnabled: true });

    send('途中停止的問題');
    await waitFor(() => expect(called('web_search_query')).toBe(1));
    await stopAndWaitUntilIdle();
    fireEvent.click(screen.getByText('對話 B'));
    await screen.findByText('B 的回答');

    search.resolve(emptySearchResult);
    await flush();
    expectSessionAIntact('途中停止的問題');
    expect(db.get('B')!.messages.map((m) => m.id)).toEqual(['b1', 'b2']);
    expect(screen.getByText('B 的回答')).toBeInTheDocument();
  });

  it('MCP 工具執行途中停止後切換對話，不會覆寫原對話', async () => {
    const tool = createDeferred<unknown>();
    overrides.mcp_call_tool = () => tool.promise;
    registerMcpTool({ requireApproval: false });
    await renderChat();

    send('請呼叫工具');
    await waitFor(() => expect(called('mcp_call_tool')).toBe(1));
    await stopAndWaitUntilIdle();
    fireEvent.click(screen.getByText('對話 B'));
    await screen.findByText('B 的回答');

    tool.resolve({ content: 'late', is_error: false, elapsed_ms: 1 });
    await flush();
    expectSessionAIntact('請呼叫工具');
    expect(db.get('B')!.messages.map((m) => m.id)).toEqual(['b1', 'b2']);

    const trace = lastMessageOf('A')!.toolTraces![0];
    expect(trace.status).toBe('error');
    expect(trace.result).toContain('background');
  });

  it('等待工具核准時停止，會恢復可操作且不執行工具', async () => {
    registerMcpTool({ requireApproval: true });
    await renderChat();

    send('請呼叫工具');
    await screen.findByText('核准執行 Agent 工具');
    await stopAndWaitUntilIdle();

    expect(called('mcp_call_tool')).toBe(0);
    expect(lastMessageOf('A')!.toolTraces![0].status).toBe('denied');
    expectSessionAIntact('請呼叫工具');
  });

  it('另一個對話載入途中送出訊息，不會混用兩個對話的內容', async () => {
    const loadB = createDeferred<void>();
    await renderChat();
    overrides.chat_get_session = async (payload) => {
      await loadB.promise;
      return detailOf(payload.sessionId as string);
    };
    const reply = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => reply.promise));

    fireEvent.click(screen.getByText('對話 B'));
    send('載入途中的問題');
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    loadB.resolve();
    await flush();
    reply.resolve(sseResponse({ content: '新的回覆' }));

    await waitFor(() => expect(newChatButton()).toBeEnabled());
    await waitFor(() => expect(lastMessageOf('A')?.content).toBe('新的回覆'));
    expectSessionAIntact('載入途中的問題');
    expect(db.get('B')!.messages.map((m) => m.id)).toEqual(['b1', 'b2']);
  });

  it('畫面剛切換到另一個對話就重新生成，會寫入正確的對話', async () => {
    await renderChat();
    // MutationObserver 在畫面更新後、React 執行 useEffect 前觸發，用來命中兩者之間的空檔
    const observer = new MutationObserver(() => {
      if (!screen.queryByText('B 的回答')) return;
      observer.disconnect();
      fireEvent.click(screen.getByTitle('重新生成此回覆'));
    });
    observer.observe(document.body, { childList: true, subtree: true });

    fireEvent.click(screen.getByText('對話 B'));
    await waitFor(() => expect(saves.length).toBeGreaterThan(0));
    await waitFor(() => expect(newChatButton()).toBeEnabled());
    expect(saves.map((s) => s.sessionId)).toEqual(['B']);
    expect(db.get('B')!.messages.map((m) => m.content)).toEqual(['B 的問題', '新的回覆']);
    expect(db.get('A')!.messages.map((m) => m.id)).toEqual(['a1', 'a2']);
  });

  it('刪除目前對話途中送出訊息，不會寫進已刪除的對話', async () => {
    const loadB = createDeferred<void>();
    await renderChat();
    overrides.chat_get_session = async (payload) => {
      await loadB.promise;
      return detailOf(payload.sessionId as string);
    };

    fireEvent.click(screen.getAllByTitle('刪除對話')[0]);
    fireEvent.click(await screen.findByRole('button', { name: '刪除' }));
    await waitFor(() => expect(db.has('A')).toBe(false));
    await flush();
    send('刪除途中的問題');
    await flush();
    loadB.resolve();
    await screen.findByText('B 的回答');

    expect(saves).toEqual([]);
    expect(screen.getByDisplayValue('刪除途中的問題')).toBeInTheDocument();
    send('刪除後的問題');
    await waitFor(() => expect(lastMessageOf('B')?.content).toBe('新的回覆'));
  });

  it('正常完成後儲存完整回覆', async () => {
    await renderChat();
    send('一般問題');

    await waitFor(() => expect(lastMessageOf('A')?.content).toBe('新的回覆'));
    await waitFor(() => expect(newChatButton()).toBeEnabled());
    expectSessionAIntact('一般問題');
    expect(db.get('A')!.messages).toHaveLength(4);
  });

  it('送出後立即儲存使用者訊息，不必等回覆完成', async () => {
    const reply = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => reply.promise));
    await renderChat();
    send('先存下來');

    await waitFor(() => expect(lastMessageOf('A')?.content).toBe('先存下來'));
    expect(screen.getByTitle('停止生成')).toBeInTheDocument();
    reply.resolve(sseResponse({ content: '新的回覆' }));
    await waitFor(() => expect(lastMessageOf('A')?.content).toBe('新的回覆'));
  });

  it('重新生成期間不會先刪除已儲存的舊回覆', async () => {
    const reply = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => reply.promise));
    await renderChat();

    fireEvent.click(screen.getByTitle(/重新生成/));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await flush();
    expect(saves).toEqual([]);

    reply.resolve(sseResponse({ content: '重新生成的回覆' }));
    await waitFor(() =>
      expect(db.get('A')!.messages.map((m) => m.content)).toEqual(['A 的問題', '重新生成的回覆']),
    );
  });

  it('建立新對話期間重複送出，只會建立一個對話', async () => {
    const created = createDeferred<void>();
    await renderChat();
    fireEvent.click(newChatButton());
    overrides.chat_create_session = async (payload) => {
      await created.promise;
      const id = `new-${db.size}`;
      db.set(id, { title: payload.title as string, messages: [] });
      return detailOf(id);
    };

    send('第一則');
    send('第一則');
    created.resolve();
    await waitFor(() => expect(lastMessageOf('new-2')?.content).toBe('新的回覆'));
    await flush();
    expect(called('chat_create_session')).toBe(1);
  });

  it('建立對話失敗時保留輸入內容並恢復可操作', async () => {
    await renderChat();
    fireEvent.click(newChatButton());
    overrides.chat_create_session = () => Promise.reject(new Error('disk full'));

    send('不要弄丟我');
    await screen.findByText(/disk full/);
    await waitFor(() => expect(newChatButton()).toBeEnabled());
    expect(screen.getByPlaceholderText(/^輸入訊息/)).toHaveValue('不要弄丟我');
  });

  it('輸入法選字時的 Enter 不會送出訊息', async () => {
    const fetchMock = vi.fn(async () => sseResponse({ content: '回覆' }));
    vi.stubGlobal('fetch', fetchMock);
    await renderChat();
    const box = screen.getByPlaceholderText(/^輸入訊息/);
    fireEvent.change(box, { target: { value: '你好' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(box).toHaveValue('你好');
  });

  it('引擎未啟動時可直接從聊天頁啟動', async () => {
    overrides.start_server = () => ({ ...INITIAL_STATUS, state: 'running' });
    await renderChat({ status: { state: 'stopped' } });
    fireEvent.click(screen.getByRole('button', { name: '啟動對話引擎' }));
    await waitFor(() => expect(useStudioStore.getState().status.state).toBe('running'));
    expect(called('start_server')).toBe(1);
  });

  it('啟動失敗時顯示原因，並可再試一次', async () => {
    overrides.start_server = () => {
      throw new Error('找不到模型');
    };
    overrides.get_server_status = () => ({ ...INITIAL_STATUS, state: 'error' });
    await renderChat({ status: { state: 'error', error_message: '模型路徑錯誤' } });
    expect(screen.getByText('對話引擎啟動失敗：模型路徑錯誤')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '啟動對話引擎' }));
    expect(await screen.findByText(/找不到模型/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '啟動對話引擎' })).toBeEnabled();
  });
});
