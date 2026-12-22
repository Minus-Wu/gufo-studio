import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  INITIAL_RAG_CONFIG,
  INITIAL_STATUS,
  INITIAL_TTS_STATUS,
} from '../../store/useStudioStore';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../utils/webSearchHelpers';
import { ChatView } from '../ChatView';
import { ToastProvider } from '../ToastProvider';

const { contentRenders } = vi.hoisted(() => ({ contentRenders: vi.fn() }));

vi.mock('../chat/MarkdownRenderer', () => ({
  // 實際元件有 memo；這裡刻意不用，才能反映 ChatMessageItem 是否重繪
  MarkdownRenderer: ({ content }: { content: string }) => {
    contentRenders(content);
    return <div>{content}</div>;
  },
}));

const session = {
  id: 'A',
  title: '對話 A',
  systemPrompt: '',
  modelName: '',
  pinned: false,
  messageCount: 2,
  preview: '',
  createdAt: 1,
  updatedAt: 1,
};

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string) => {
    if (cmd === 'chat_list_sessions') return [session];
    if (cmd === 'chat_list_prompt_templates') return [];
    if (cmd === 'chat_get_session') {
      return {
        ...session,
        messages: [
          { id: 'a1', role: 'user', content: '問題', timestamp: 1 },
          { id: 'a2', role: 'assistant', content: '回答', timestamp: 2 },
        ],
      };
    }
    return null;
  },
}));

const chatView = (uptimeSecs: number) => (
  <ToastProvider>
    <ChatView
      status={{ ...INITIAL_STATUS, state: 'running', uptime_secs: uptimeSecs }}
      ttsStatus={{ ...INITIAL_TTS_STATUS }}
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
    />
  </ToastProvider>
);

describe('ChatView 重繪範圍', () => {
  it('輸入文字與狀態輪詢不會重繪既有訊息', async () => {
    const { rerender } = render(chatView(1));
    await screen.findByText('回答');
    const before = contentRenders.mock.calls.length;

    fireEvent.change(screen.getByPlaceholderText(/^輸入訊息|^Type/), { target: { value: '新問題' } });
    expect(screen.getByDisplayValue('新問題')).toBeInTheDocument();
    rerender(chatView(5));

    expect(contentRenders.mock.calls.length).toBe(before);
  });
});
