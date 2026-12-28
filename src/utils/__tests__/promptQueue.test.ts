import { describe, expect, it } from 'vitest';
import {
  dequeuePrompt,
  enqueuePrompt,
  formatQueuedSummary,
  moveQueuedPromptUp,
  QueuedCodePrompt,
  removeQueuedPrompt,
} from '../promptQueue';

const makeItem = (id: string, text: string, extra?: Partial<QueuedCodePrompt>): QueuedCodePrompt => ({
  id,
  text,
  attachedPaths: [],
  images: [],
  createdAt: 1,
  ...extra,
});

describe('promptQueue', () => {
  it('enqueues and dequeues prompts in FIFO order without mutating source arrays', () => {
    const empty: QueuedCodePrompt[] = [];
    const q1 = enqueuePrompt(empty, makeItem('1', '先不要跑測試'));
    const q2 = enqueuePrompt(q1, makeItem('2', '直接修好編譯錯誤'));

    expect(empty).toHaveLength(0);
    expect(q1).toHaveLength(1);
    expect(q2.map((i) => i.id)).toEqual(['1', '2']);

    const first = dequeuePrompt(q2);
    expect(first.item?.id).toBe('1');
    expect(first.rest.map((i) => i.id)).toEqual(['2']);

    const second = dequeuePrompt(first.rest);
    expect(second.item?.id).toBe('2');
    expect(second.rest).toEqual([]);

    expect(dequeuePrompt([])).toEqual({ item: null, rest: [] });
  });

  it('removes and reorders queued prompts immutably', () => {
    const q = [makeItem('a', 'A'), makeItem('b', 'B'), makeItem('c', 'C')];
    expect(removeQueuedPrompt(q, 'b').map((i) => i.id)).toEqual(['a', 'c']);
    expect(moveQueuedPromptUp(q, 'c').map((i) => i.id)).toEqual(['a', 'c', 'b']);
    expect(moveQueuedPromptUp(q, 'a').map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(q.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('formats concise single-line summaries for text, images, and @files', () => {
    expect(formatQueuedSummary(makeItem('1', '  第一行\n  第二行  '))).toBe('第一行 第二行');
    expect(formatQueuedSummary(makeItem('2', 'abcdefghij'), 5)).toBe('abcde…');
    expect(
      formatQueuedSummary(
        makeItem('3', '', { images: [{ url: 'data:image/png;base64,abc', name: 's.png' }] }),
      ),
    ).toBe('[1 張圖片]');
    expect(
      formatQueuedSummary(makeItem('4', '', { attachedPaths: ['src/app.ts'] })),
    ).toBe('@src/app.ts');
  });
});
