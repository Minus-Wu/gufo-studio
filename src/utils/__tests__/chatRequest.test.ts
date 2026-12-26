import { describe, expect, it } from 'vitest';
import { ChatMessage } from '../../types';
import {
  buildApiMessages,
  buildChatRequestBody,
  buildJsonHeaders,
  buildReasoningParams,
} from '../chatRequest';

const user = (id: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'user',
  content,
  timestamp: 1,
  ...extra,
});

describe('buildApiMessages', () => {
  it('檢索結果只加在本次提問，並保留附件', () => {
    const attachments = [{ id: 'f', name: 'a.txt', mimeType: 'text/plain', size: 1, content: '附件' }];
    const [first, target] = buildApiMessages({
      systemPrompt: '  ',
      history: [user('u1', '先前'), user('u2', '現在', { attachments })],
      targetUserMsgId: 'u2',
      retrievedContext: '參考資料',
    });
    expect(first).toEqual({ role: 'user', content: '先前' });
    expect(target.content).toMatch(/^參考資料\n\n【使用者問題】\n【附件 1：a\.txt[\s\S]*附件[\s\S]*\n\n現在$/);
  });

  it('只有圖片的提問不送出空白文字', () => {
    const [message] = buildApiMessages({
      systemPrompt: '',
      history: [user('u1', '', { images: [{ url: 'data:x' }] })],
      targetUserMsgId: 'u1',
    });
    expect(message.content).toEqual([{ type: 'image_url', image_url: { url: 'data:x' } }]);
  });
});

describe('buildChatRequestBody', () => {
  it('沒有工具時不送出工具欄位', () => {
    const body = buildChatRequestBody({
      model: 'demo',
      messages: [],
      temperature: 0,
      reasoningParams: {},
    });
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });
});

describe('buildJsonHeaders', () => {
  it('設定 API Key 時才加上驗證標頭', () => {
    expect(buildJsonHeaders('')).toEqual({ 'Content-Type': 'application/json' });
    expect(buildJsonHeaders('test-key').Authorization).toBe('Bearer test-key');
  });
});

describe('buildReasoningParams', () => {
  it('NemoChonk Nano 支援 reasoning_effort', () => {
    expect(
      buildReasoningParams({
        modelFamily: 'nemochonk-nano-95b-a7b',
        thinkMode: true,
        reasoningEffort: 'auto',
      }),
    ).toEqual({});
    expect(
      buildReasoningParams({
        modelFamily: 'nemochonk-nano-95b-a7b',
        thinkMode: true,
        reasoningEffort: 'max',
      }),
    ).toEqual({
      reasoning_effort: 'max',
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(
      buildReasoningParams({
        modelFamily: 'nemochonk-nano-95b-a7b',
        thinkMode: false,
        reasoningEffort: 'none',
      }),
    ).toEqual({
      chat_template_kwargs: { enable_thinking: false },
    });
  });
});
