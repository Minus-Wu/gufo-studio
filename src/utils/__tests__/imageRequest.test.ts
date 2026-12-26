import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { acceptShortage, shouldAskAbout } from '../imageMemory';
import { ImageEngineError, pendingImageRecovery, sendImageRequest, waitForImageRecovery } from '../imageRequest';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const URL = 'http://127.0.0.1:12225/v1/images/generations';
const restarts = () =>
  invokeMock.mock.calls
    .filter(([cmd]) => cmd === 'restart_image_engine')
    .map(([, payload]) => payload);

/** 實際的指令要跨程序往返，不會在同一輪事件迴圈內完成。 */
const nextTick = () => new Promise((resolve) => setTimeout(resolve));
let restart: () => Promise<unknown>;

beforeEach(() => {
  restart = () => nextTick().then(() => 'restarted');
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === 'restart_image_engine') return restart();
    if (cmd === 'get_engine_status') return { ...useStudioStore.getState().engines.image, pid: 43 };
    return INITIAL_STATUS;
  });
  useStudioStore.setState({
    status: { ...INITIAL_STATUS, pid: 7 },
    engines: enginesWith({ image: { state: 'running', pid: 42 } }),
    gufoInfo: null,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    ),
  );
});

afterEach(async () => {
  await pendingImageRecovery();
  vi.unstubAllGlobals();
});

describe('sendImageRequest', () => {
  it('生成途中取消時重新啟動處理該請求的引擎，並更新狀態', async () => {
    const controller = new AbortController();
    const running = sendImageRequest('image', URL, { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');

    expect(await pendingImageRecovery()).toEqual({ outcome: 'restarted' });
    expect(restarts()).toEqual([{ role: 'image', pid: 42, reason: 'cancelled' }]);
    expect(useStudioStore.getState().engines.image.pid).toBe(43);
    expect(pendingImageRecovery()).toBeNull();
  });

  it('由對話引擎提供影像服務時重新啟動對話引擎', async () => {
    const controller = new AbortController();
    const running = sendImageRequest('primary', URL, { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');
    expect(restarts()).toEqual([{ role: 'primary', pid: 7, reason: 'cancelled' }]);
  });

  it('取消排隊中的請求時，不中斷正在生成的請求', async () => {
    const first = new AbortController();
    const second = new AbortController();
    const generating = sendImageRequest('image', URL, { signal: first.signal });
    const queued = sendImageRequest('image', URL, { signal: second.signal });

    second.abort();
    await expect(queued).rejects.toThrow('Aborted');
    expect(restarts()).toEqual([]);

    first.abort();
    await expect(generating).rejects.toThrow('Aborted');
    expect(restarts()).toHaveLength(1);
  });

  it('送出前已取消、連線失敗或正常完成時不重新啟動', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(sendImageRequest('image', URL, { signal: cancelled.signal })).rejects.toThrow(
      'Aborted',
    );
    expect(fetch).not.toHaveBeenCalled();

    const { signal } = new AbortController();
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(sendImageRequest('image', URL, { signal })).rejects.toThrow('Failed to fetch');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}'));
    await sendImageRequest('image', URL, { signal });
    expect(restarts()).toEqual([]);
  });

  it.each([
    [500, 'image_generation_failed'],
    [503, 'insufficient_gpu_memory'],
    [503, 'device_lost'],
  ])('引擎中途失敗（%s %s）時重新啟動，並說明可能的原因', async (status, code) => {
    const shortage = {
      available: 1,
      required: 2,
      freeable: 0,
      enoughAfterStop: false,
      primaryPid: 7,
    };
    acceptShortage(shortage, 1);
    const body = JSON.stringify({ error: { message: 'Qwen-Image HIP: out of memory', code } });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status }));

    const { signal } = new AbortController();
    const error = await sendImageRequest('image', URL, { signal }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ImageEngineError);
    const { message, recovery } = error as ImageEngineError;
    expect(message).toContain(`HTTP ${status}: Qwen-Image HIP: out of memory`);
    expect(message).toContain('可能是虛擬記憶體不足');
    expect(await recovery).toEqual({ outcome: 'restarted' });
    expect(restarts()).toEqual([{ role: 'image', pid: 42, reason: 'failed' }]);
    // 先前選過「仍要生成」，失敗後要重新詢問
    expect(shouldAskAbout(shortage, 1)).toBe(true);
  });

  it.each([
    [400, '{"error":{"message":"invalid size","code":"invalid_request"}}'],
    [404, '{"error":{"message":"unknown model","code":"model_not_found"}}'],
    [503, '{"error":{"message":"not configured","code":"image_service_unavailable"}}'],
    [502, 'Bad Gateway'],
  ])('其他錯誤（%s %s）不重新啟動', async (status, body) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status }));
    const { signal } = new AbortController();
    const response = await sendImageRequest('image', URL, { signal });
    expect(await response.text()).toBe(body);
    expect(pendingImageRecovery()).toBeNull();
    expect(restarts()).toEqual([]);
  });

  it('重新啟動失敗時回報原因，不拋出例外', async () => {
    restart = () => nextTick().then(() => Promise.reject('找不到模型'));
    const controller = new AbortController();
    const running = sendImageRequest('image', URL, { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');
    expect(await pendingImageRecovery()).toEqual({ outcome: 'failed', error: '找不到模型' });
  });

  it('等待重新啟動時仍可取消', async () => {
    let finish = (_outcome: string) => {};
    restart = () => new Promise((resolve) => (finish = resolve));
    const controller = new AbortController();
    const running = sendImageRequest('image', URL, { signal: controller.signal });
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');

    const next = new AbortController();
    const waiting = waitForImageRecovery(next.signal);
    next.abort();
    await expect(waiting).rejects.toThrow('Aborted');
    finish('restarted');
  });

  describe('Gufo v0.45.0+（已修復 #2377）', () => {
    beforeEach(() => {
      useStudioStore.setState({
        gufoInfo: {
          version: '0.45.0',
          revision: null,
          extensions: ['qwen_image_21'],
          providers: ['qwen-image-21'],
          supports_inkling2: true,
          supports_qwen4: true,
          supports_qwen_image: true,
          supports_qwen3_reranker: true,
          supports_embedding_gemma2: true,
          supports_qwen3_asr: true,
          supports_qwen3_tts: true,
          supports_yue2: true,
          supports_deepseek4: true,
          supports_qwen27: true,
          supports_nemochonk: true,
          gpu_arch: 'gfx1151',
          gpu_name: 'AMD Radeon(TM) 8060S Graphics',
          gpu_family_label: 'AMD Strix Halo (gfx1151)',
          raw_output: '',
        },
      });
    });

    it('取消生圖不觸發重新啟動', async () => {
      const controller = new AbortController();
      const running = sendImageRequest('image', URL, { signal: controller.signal });
      controller.abort();
      await expect(running).rejects.toThrow('Aborted');
      expect(pendingImageRecovery()).toBeNull();
      expect(restarts()).toEqual([]);
    });

    it.each([
      [500, 'image_generation_failed'],
      [503, 'insufficient_gpu_memory'],
    ])('一般失敗（%s %s）重置記憶體確認但不重啟引擎', async (status, code) => {
      const shortage = {
        available: 1,
        required: 2,
        freeable: 0,
        enoughAfterStop: false,
        primaryPid: 7,
      };
      acceptShortage(shortage, 1);
      const body = JSON.stringify({ error: { message: 'out of memory', code } });
      vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status }));

      const { signal } = new AbortController();
      const error = await sendImageRequest('image', URL, { signal }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ImageEngineError);
      expect(await (error as ImageEngineError).recovery).toEqual({ outcome: 'not_needed' });
      expect(restarts()).toEqual([]);
      expect(shouldAskAbout(shortage, 1)).toBe(true);
    });

    it('device_lost（503）仍會重新啟動引擎', async () => {
      const body = JSON.stringify({
        error: { message: 'GPU context lost; restart required', code: 'device_lost' },
      });
      vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status: 503 }));

      const { signal } = new AbortController();
      const error = await sendImageRequest('image', URL, { signal }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ImageEngineError);
      expect(await (error as ImageEngineError).recovery).toEqual({ outcome: 'restarted' });
      expect(restarts()).toEqual([{ role: 'image', pid: 42, reason: 'failed' }]);
    });
  });
});
