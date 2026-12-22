import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import {
  called,
  createDeferred,
  db,
  detailOf,
  expectSessionAIntact,
  flush,
  invokeMock,
  lastMessageOf,
  newChatButton,
  overrides,
  registerMcpTool,
  renderChat,
  resetChatBackend,
  saves,
  send,
  sseResponse,
  stopAndWaitUntilIdle,
} from './chatTestHarness';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

describe('ChatView 對話紀錄儲存', () => {
  beforeEach(() => {
    resetChatBackend();
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse({ content: '新的' }, { content: '回覆' })));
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

  it('等提問寫入完成後才寫入回覆，避免較舊的內容後寫入', async () => {
    const firstSave = createDeferred<void>();
    const written: number[] = [];
    overrides.chat_save_messages = async (payload) => {
      const messages = payload.messages as unknown[];
      written.push(messages.length);
      if (written.length === 1) await firstSave.promise;
      return detailOf(payload.sessionId as string);
    };
    await renderChat();
    send('一般問題');
    await screen.findByText('新的回覆');
    await flush();
    expect(written).toEqual([3]);
    expect(newChatButton()).toBeDisabled();

    firstSave.resolve();
    await waitFor(() => expect(newChatButton()).toBeEnabled());
    expect(written).toEqual([3, 4]);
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
