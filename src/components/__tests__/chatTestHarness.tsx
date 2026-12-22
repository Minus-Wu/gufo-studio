import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { INITIAL_RAG_CONFIG, INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { ChatMessage, ServerStatus } from '../../types';
import { DEFAULT_MCP_CONFIG } from '../../utils/toolCalling';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../utils/webSearchHelpers';
import { ChatView } from '../ChatView';
import { ToastProvider } from '../ToastProvider';

/** 測試檔需自行以 vi.mock 將 `invoke` 導向這裡。 */
export const invokeMock = vi.fn();

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface StoredSession {
  title: string;
  projectId?: string | null;
  messages: ChatMessage[];
}

/** 模擬後端對話庫：chat_save_messages 與實際行為相同，會取代整個對話。 */
export let db: Map<string, StoredSession>;
export let saves: Array<{ sessionId: string; messages: ChatMessage[] }>;
/** 個別指令的覆寫實作，用來控制回應時機。 */
export let overrides: Record<string, (payload: Record<string, unknown>) => unknown>;

export const msg = (id: string, role: 'user' | 'assistant', content: string): ChatMessage => ({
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

export const detailOf = (id: string) => ({ ...summaryOf(id), messages: [...db.get(id)!.messages] });

function handleInvoke(cmd: string, payload: Record<string, unknown> = {}): unknown {
  if (overrides[cmd]) return overrides[cmd](payload);
  switch (cmd) {
    case 'chat_list_sessions':
      return [...db.keys()]
        .filter((id) => (db.get(id)!.projectId ?? null) === (payload.projectId ?? null))
        .map(summaryOf);
    case 'chat_list_prompt_templates':
      return [];
    case 'chat_get_session':
      return detailOf(payload.sessionId as string);
    case 'chat_create_session': {
      const id = `new-${db.size}`;
      db.set(id, {
        title: payload.title as string,
        projectId: payload.projectId as string | null,
        messages: [],
      });
      return detailOf(id);
    }
    case 'chat_move_session':
      db.get(payload.sessionId as string)!.projectId = payload.projectId as string | null;
      return null;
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

export const sseResponse = (...deltas: unknown[]) =>
  new Response(
    [...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}`), 'data: [DONE]', '']
      .join('\n\n'),
    { status: 200 },
  );

export async function renderChat(
  {
    status,
    readyText = 'A 的回答',
    ...props
  }: Partial<Omit<React.ComponentProps<typeof ChatView>, 'status'>> & {
    status?: Partial<ServerStatus>;
    /** 出現後才算載入完成；沒有既有對話時傳入 null。 */
    readyText?: string | null;
  } = {},
) {
  const element = (overrideStatus?: Partial<ServerStatus>) => (
    <ToastProvider>
      <ChatView
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          endpoint: 'http://127.0.0.1:12223/v1',
          ...status,
          ...overrideStatus,
        }}
        kbList={[]}
        ragConfig={INITIAL_RAG_CONFIG}
        ragEnabled={false}
        onToggleRag={() => {}}
        selectedKbIds={[]}
        onToggleKbId={() => {}}
        onOpenRagTab={() => {}}
        webSearchConfig={DEFAULT_WEB_SEARCH_CONFIG}
        webSearchEnabled={false}
        onToggleWebSearch={() => {}}
        onOpenWebSearchSettings={() => {}}
        {...props}
      />
    </ToastProvider>
  );
  const { rerender, unmount } = render(element());
  if (readyText) await screen.findByText(readyText);
  else await flush();
  return { setStatus: (next: Partial<ServerStatus>) => rerender(element(next)), unmount };
}

export function send(text: string) {
  const box = screen.getByPlaceholderText(/^輸入訊息/);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
}

export const called = (cmd: string) => invokeMock.mock.calls.filter(([c]) => c === cmd).length;
export const lastMessageOf = (id: string) => db.get(id)?.messages.slice(-1)[0];
export const newChatButton = () => screen.getByTitle('建立新對話');
export const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));

/** 註冊一個 MCP 工具，並讓模型每次都要求呼叫它。 */
export function registerMcpTool({ requireApproval }: { requireApproval: boolean }) {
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
export async function stopAndWaitUntilIdle() {
  fireEvent.click(screen.getByTitle('停止生成'));
  await waitFor(() => expect(newChatButton()).toBeEnabled());
}

/** 對話 A 的每一次寫入都必須保留原有訊息，且不得混入其他對話的內容。 */
export function expectSessionAIntact(question: string) {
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

/** 還原成兩個各有一問一答的對話；於 beforeEach 呼叫。 */
export function resetChatBackend() {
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
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  useStudioStore.setState({
    locale: 'zh-TW',
    agentToolsEnabled: false,
    mcpConfig: DEFAULT_MCP_CONFIG,
    mcpTools: [],
  });
}
