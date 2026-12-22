import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ToastProvider } from '../components/ToastProvider';
import { useStudioStore } from '../store/useStudioStore';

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
  ChatView: () => {
    chatRenders();
    return null;
  },
}));

describe('App', () => {
  afterEach(() => {
    vi.useRealTimers();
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
});
