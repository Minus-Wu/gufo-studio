import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ToastProvider } from '../components/ToastProvider';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

const { handlers, chatRenders } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  chatRenders: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  // 初始化永遠不完成，讓測試期間不會有其他狀態更新
  invoke: () => new Promise(() => {}),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  },
}));
vi.mock('../components/ChatView', () => ({
  ChatView: ({ incognito }: { incognito: boolean }) => {
    chatRenders();
    return <div data-testid={incognito ? 'incognito-chat' : 'chat'} />;
  },
}));
vi.mock('../components/CodeView', () => ({
  CodeView: ({ incognito }: { incognito: boolean }) => (
    <div data-testid={incognito ? 'incognito-code' : 'code'} />
  ),
}));
vi.mock('../components/WritingView', () => ({
  WritingView: ({ incognito }: { incognito: boolean }) => (
    <div data-testid={incognito ? 'incognito-writing' : 'writing'} />
  ),
}));

describe('App', () => {
  afterEach(() => {
    localStorage.clear();
    vi.useRealTimers();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.getState().resetWorkspaceTabPrefs();
    act(() => useStudioStore.setState({ activeTab: 'chat' }));
  });

  it('專案底下有各種創作的分頁；從其他頁面回到專案時，開啟上次的分頁', async () => {
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );
    const activeTab = () => useStudioStore.getState().activeTab;
    const projectTabs = () => screen.queryByRole('navigation', { name: '專案內容' });
    const rail = (name: string) => screen.getByRole('tab', { name });

    expect(within(projectTabs()!).getAllByRole('button').map((b) => b.textContent)).toEqual([
      '總覽',
      '對話',
      '生圖',
      '語音',
      '音樂',
      '程式',
      '文本',
    ]);
    fireEvent.click(within(projectTabs()!).getByRole('button', { name: '音樂' }));
    expect(activeTab()).toBe('music');

    fireEvent.click(rail('知識庫'));
    expect(projectTabs()).not.toBeInTheDocument();
    fireEvent.click(rail('專案'));
    expect(activeTab()).toBe('music');
    fireEvent.click(rail('專案'));
    expect(activeTab()).toBe('project');
    expect(await screen.findByRole('navigation', { name: '專案列表' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: '1', altKey: true });
    expect(activeTab()).toBe('chat');
    fireEvent.keyDown(window, { key: '6', altKey: true });
    expect(activeTab()).toBe('writing');
    fireEvent.keyDown(window, { key: '0', altKey: true });
    expect(activeTab()).toBe('project');

    // 隱藏「音樂」並將「文本」移到第一位，Alt+1 應開啟文本
    act(() => {
      useWorkspaceStore.setState({
        workspaceTabPrefs: {
          order: ['writing', 'chat', 'image', 'audio', 'music', 'code'],
          hidden: ['music'],
        },
      });
    });
    expect(within(projectTabs()!).getAllByRole('button').map((b) => b.textContent)).toEqual([
      '總覽',
      '文本',
      '對話',
      '生圖',
      '語音',
      '程式',
    ]);
    fireEvent.keyDown(window, { key: '1', altKey: true });
    expect(activeTab()).toBe('writing');
  });

  it('無痕模式另開一份對話頁，一般對話保持掛載，離開時捨棄無痕內容', () => {
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );
    const chat = screen.getByTestId('chat');
    act(() => useWorkspaceStore.getState().setIncognito(true));
    const incognitoChat = screen.getByTestId('incognito-chat');
    expect(incognitoChat).toBeVisible();
    expect(screen.getByTestId('chat')).toBe(chat);
    expect(chat).not.toBeVisible();

    act(() => useWorkspaceStore.getState().setIncognito(false));
    expect(incognitoChat).not.toBeInTheDocument();
    expect(screen.getByTestId('chat')).toBe(chat);
    expect(chat).toBeVisible();
  });

  it('新增日誌與請求事件不會重繪對話頁', async () => {
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );
    await waitFor(() => expect(handlers.has('gufo-log')).toBe(true));
    const before = chatRenders.mock.calls.length;
    expect(before).toBeGreaterThan(0);

    vi.useFakeTimers();
    act(() => {
      for (let i = 0; i < 5; i++) handlers.get('gufo-log')!({ payload: `[對話] line ${i}` });
      vi.advanceTimersByTime(200);
    });
    act(() => {
      handlers.get('gufo-request-active')!({
        payload: { request_id: 'r1', method: 'POST', path: '/v1', body_bytes: 1, timestamp: 1 },
      });
    });

    expect(useStudioStore.getState().logs.slice(-5).map((entry) => entry.text)).toEqual(
      [0, 1, 2, 3, 4].map((i) => `[對話] line ${i}`),
    );
    expect(useStudioStore.getState().activeRequest?.request_id).toBe('r1');
    expect(chatRenders.mock.calls.length).toBe(before);
  });

  it('開啟對話與程式雙欄並排時同時顯示且不卸載對話頁', async () => {
    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );
    const chat = screen.getByTestId('chat');
    act(() => useWorkspaceStore.getState().setCodeSplitView(true));

    expect(await screen.findByTestId('code')).toBeVisible();
    expect(screen.getByTestId('chat')).toBe(chat);
    expect(chat).toBeVisible();
  });
});
