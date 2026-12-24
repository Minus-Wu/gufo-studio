import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import {
  called,
  db,
  flush,
  invokeMock,
  lastMessageOf,
  msg,
  renderChat,
  resetChatBackend,
  send,
  sseResponse,
} from './chatTestHarness';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

let bodies: Array<{ messages: Array<{ role: string; content: string }>; cache_prompt?: boolean }>;

const project = {
  id: 'p1',
  name: '小說',
  instructions: '',
  incognitoDefault: false,
  createdAt: 1,
  updatedAt: 1,
};

describe('ChatView 專案與無痕模式', () => {
  beforeEach(() => {
    resetChatBackend();
    bodies = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return sseResponse({ content: '回覆' });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('只列出目前專案的對話，新對話存到該專案並套用專案指示', async () => {
    await renderChat({ projectId: 'p1', projectInstructions: '使用文言文', readyText: null });
    expect(screen.queryByText('對話 A')).not.toBeInTheDocument();
    expect(screen.getByText('此專案尚無對話')).toBeInTheDocument();

    send('你好');
    await waitFor(() => expect(lastMessageOf('new-2')?.content).toBe('回覆'));
    expect(db.get('new-2')!.projectId).toBe('p1');
    expect(bodies[0].messages[0]).toEqual({ role: 'system', content: '使用文言文' });
    expect(bodies[0]).not.toHaveProperty('cache_prompt');
  });

  it('從專案總覽開啟指定的對話，不會被最近的對話取代', async () => {
    useWorkspaceStore.setState({ openRequest: { tab: 'chat', sessionId: 'B' } });
    await renderChat({ readyText: 'B 的回答' });
    await flush();
    expect(screen.getByText('B 的回答')).toBeInTheDocument();
    expect(screen.queryByText('A 的回答')).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().openRequest).toBeNull();

    // 對話頁已開啟時同樣適用
    act(() =>
      useWorkspaceStore.getState().setOpenRequest({ tab: 'chat', sessionId: 'A' }),
    );
    expect(await screen.findByText('A 的回答')).toBeInTheDocument();
  });

  it('從專案總覽建立新對話時，不會載入最近的對話', async () => {
    useWorkspaceStore.setState({ openRequest: { tab: 'chat', sessionId: null } });
    await renderChat({ readyText: null });
    expect(screen.queryByText('A 的回答')).not.toBeInTheDocument();
    send('全新的問題');
    await waitFor(() => expect(lastMessageOf('new-2')?.content).toBe('回覆'));
    expect(db.get('A')!.messages).toHaveLength(2);
  });

  it('無痕對話不讀寫對話紀錄，並停用引擎的提示快取', async () => {
    await renderChat({ incognito: true, readyText: null });
    send('祕密');
    await screen.findByText('回覆');
    send('再一則');
    await waitFor(() => expect(bodies).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByText('回覆')).toHaveLength(2));

    expect(bodies.every((body) => body.cache_prompt === false)).toBe(true);
    expect(bodies[1].messages.map((m) => m.content)).toEqual(['祕密', '回覆', '再一則']);
    expect(useWorkspaceStore.getState().incognitoHasContent).toBe(true);
    const chatCommands = invokeMock.mock.calls.map(([cmd]) => cmd as string);
    expect(chatCommands.filter((cmd) => /^chat_(?!list_prompt_templates)/.test(cmd))).toEqual([]);

    const beforeRev = useWorkspaceStore.getState().contentRevision;
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(called('chat_create_session')).toBe(1));
    await waitFor(() => expect(called('chat_save_messages')).toBe(1));
    expect(db.get('new-2')!.projectId).toBeNull();
    expect(db.get('new-2')!.messages.map((m) => m.content)).toEqual([
      '祕密',
      '回覆',
      '再一則',
      '回覆',
    ]);
    expect(useWorkspaceStore.getState().contentRevision).toBe(beforeRev + 1);
    expect(await screen.findByRole('button', { name: '已保存' })).toBeDisabled();
  });

  it('移動目前的對話後改為顯示下一個，之後的訊息不會寫進已移走的對話', async () => {
    useWorkspaceStore.setState({ projects: [project] });
    await renderChat();
    fireEvent.click(screen.getAllByTitle('移到其他專案')[0]);
    fireEvent.click(await screen.findByRole('button', { name: '小說' }));
    await screen.findByText('B 的回答');
    expect(db.get('A')!.projectId).toBe('p1');

    send('給 B');
    await waitFor(() => expect(lastMessageOf('B')?.content).toBe('回覆'));
    expect(db.get('A')!.messages).toEqual([
      msg('a1', 'user', 'A 的問題'),
      msg('a2', 'assistant', 'A 的回答'),
    ]);
  });

  it('離開專案時保留尚未送出的提問，無痕模式則不保留', async () => {
    const typed = () => screen.getByPlaceholderText<HTMLTextAreaElement>(/^輸入訊息/);
    const first = await renderChat();
    fireEvent.change(typed(), { target: { value: '寫到一半' } });
    first.unmount();

    const incognito = await renderChat({ incognito: true, readyText: null });
    expect(typed()).toHaveValue('');
    fireEvent.change(typed(), { target: { value: '祕密' } });
    incognito.unmount();

    await renderChat();
    expect(typed()).toHaveValue('寫到一半');
    expect(called('chat_save_messages')).toBe(0);
  });
});
