import { describe, expect, it } from 'vitest';
import { ChatMessage } from '../../types';
import {
  collectConversationImages,
  extractImageBasename,
  makeChatImageId,
  stepConversationImageIndex,
} from '../chatImages';

describe('chatImages', () => {
  it('builds stable image IDs and extracts basenames safely', () => {
    expect(makeChatImageId('m1', 2)).toBe('m1::2');
    expect(extractImageBasename('shots/p.jpg', 'fallback.png')).toBe('p.jpg');
    expect(extractImageBasename('D:\\Shots\\hero.png', 'fallback.png')).toBe('hero.png');
    expect(extractImageBasename('', 'fallback.png')).toBe('fallback.png');
    expect(extractImageBasename(undefined, 'fallback.png')).toBe('fallback.png');
  });

  it('collects embedded images across user and assistant messages while ignoring welcome', () => {
    const messages: ChatMessage[] = [
      {
        id: 'welcome',
        role: 'assistant',
        content: 'hi',
        timestamp: 1,
        images: [{ url: 'data:image/png;base64,skip', name: 'skip.png' }],
      },
      {
        id: 'u1',
        role: 'user',
        content: 'check this',
        timestamp: 2,
        images: [{ url: 'data:image/png;base64,aaa', name: 'ref.png' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'done',
        timestamp: 3,
        images: [
          { url: 'data:image/jpeg;base64,bbb', name: 'p.jpg', sourcePath: 'shots/p.jpg' },
          { url: 'data:image/png;base64,ccc' },
        ],
      },
    ];

    expect(collectConversationImages(messages)).toEqual([
      {
        id: 'u1::0',
        messageId: 'u1',
        imageIndex: 0,
        role: 'user',
        timestamp: 2,
        url: 'data:image/png;base64,aaa',
        name: 'ref.png',
        sourcePath: undefined,
      },
      {
        id: 'a1::0',
        messageId: 'a1',
        imageIndex: 0,
        role: 'assistant',
        timestamp: 3,
        url: 'data:image/jpeg;base64,bbb',
        name: 'p.jpg',
        sourcePath: 'shots/p.jpg',
      },
      {
        id: 'a1::1',
        messageId: 'a1',
        imageIndex: 1,
        role: 'assistant',
        timestamp: 3,
        url: 'data:image/png;base64,ccc',
        name: 'image-3.png',
        sourcePath: undefined,
      },
    ]);
  });

  it('clamps navigation index cleanly', () => {
    expect(stepConversationImageIndex(0, 0, 1)).toBe(-1);
    expect(stepConversationImageIndex(0, 3, -1)).toBe(0);
    expect(stepConversationImageIndex(0, 3, 1)).toBe(1);
    expect(stepConversationImageIndex(2, 3, 1)).toBe(2);
  });
});
