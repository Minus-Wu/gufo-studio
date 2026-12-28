import { describe, expect, it, vi } from 'vitest';
import { describeHttpError, readChatStream } from '../chatStream';

const responseOf = (...chunks: Array<string | Uint8Array>) => {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
        }
        controller.close();
      },
    }),
  );
};

const line = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const text = (content: string) => line({ choices: [{ delta: { content } }] });

async function read(...chunks: Array<string | Uint8Array>) {
  const onDelta = vi.fn();
  const stats = await readChatStream(responseOf(...chunks), onDelta);
  return { stats, contents: onDelta.mock.calls.map(([delta]) => delta.content), onDelta };
}

describe('readChatStream', () => {
  it('內容在任何位置被切開都能正確還原', async () => {
    const bytes = new TextEncoder().encode(text('繁體🦉') + text('中文') + 'data: [DONE]\n\n');
    for (let i = 1; i < bytes.length; i++) {
      const { contents } = await read(bytes.slice(0, i), bytes.slice(i));
      expect(contents).toEqual(['繁體🦉', '中文']);
    }
  });

  it('結束標記之後的內容、註解與無法解析的行都會略過', async () => {
    const { contents } = await read(': ping\n', 'data: {壞掉\n', text('有效'), 'data: [DONE]\n', text('多餘'));
    expect(contents).toEqual(['有效']);
  });

  it('沒有換行結尾的最後一行視為不完整，不處理', async () => {
    const { contents } = await read(text('完整'), text('不完整').trimEnd());
    expect(contents).toEqual(['完整']);
  });

  it('提供推理內容與工具呼叫片段', async () => {
    const toolCalls = [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }];
    const { onDelta } = await read(
      line({ choices: [{ delta: { reasoning_content: '甲' } }] }),
      line({ choices: [{ delta: { reasoning: '乙' } }] }),
      line({ choices: [{ delta: { tool_calls: toolCalls } }] }),
    );
    expect(onDelta.mock.calls.map(([delta]) => delta)).toEqual([
      { content: '', reasoning: '甲', toolCalls: undefined },
      { content: '', reasoning: '乙', toolCalls: undefined },
      { content: '', reasoning: '', toolCalls },
    ]);
  });

  it('統計可來自事件本身或 choice，以最後一次為準，並擷取 finishReason', async () => {
    const { stats } = await read(
      line({ usage: { completion_tokens: 1 }, choices: [] }),
      line({ choices: [{ timings: { predicted_n: 2 }, finish_reason: 'tool_calls' }] }),
      line({ usage: { completion_tokens: 3 }, choices: [{ finish_reason: 'length' }] }),
    );
    expect(stats).toEqual({
      usage: { completion_tokens: 3 },
      timings: { predicted_n: 2 },
      finishReason: 'length',
    });
    expect((await read(text('無統計'))).stats).toEqual({});
    expect((await read(line({ choices: [{ finish_reason: null }] }))).stats).toEqual({});
  });

  it.each([
    [{ error: '純文字錯誤' }, '純文字錯誤'],
    [{ error: { message: '物件錯誤' } }, '物件錯誤'],
    [{ error: { code: 7 } }, '{"code":7}'],
  ])('串流中的錯誤 %j 會拋出例外', async (event, message) => {
    await expect(read(text('前文'), line(event))).rejects.toThrow(message);
  });
});

describe('describeHttpError', () => {
  it.each([
    ['{"error":{"message":"甲"}}', 'HTTP 400 Bad Request：甲'],
    ['{"message":"乙"}', 'HTTP 400 Bad Request：乙'],
    [' 純文字 ', 'HTTP 400 Bad Request：純文字'],
    ['', 'HTTP 400 Bad Request'],
    ['長'.repeat(600), `HTTP 400 Bad Request：${'長'.repeat(500)}`],
  ])('回應 %j', async (body, expected) => {
    const response = new Response(body, { status: 400, statusText: 'Bad Request' });
    expect(await describeHttpError(response)).toBe(expected);
  });
});
