import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_CONFIG,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { Header } from '../Header';
import { ToastProvider } from '../ToastProvider';

function renderHeader(props: React.ComponentProps<typeof Header>) {
  return render(
    <ToastProvider>
      <Header {...props} />
    </ToastProvider>,
  );
}

describe('Header', () => {
  const startEngine = vi.fn(async () => {});
  const stopEngine = vi.fn(async () => {});
  const startServer = vi.fn(async () => {});
  const stopServer = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    useStudioStore.setState({
      config: {
        ...INITIAL_CONFIG,
        sidecar_on_demand_wake: true,
      },
      engines: enginesWith({}),
      isStarting: false,
      startingEngines: {},
      startEngine,
      stopEngine,
      startServer,
      stopServer,
    });
  });

  it('依狀態顯示各引擎的按鈕，點擊開啟面板並可前往對應的設定頁', () => {
    const onOpenEngineConfig = vi.fn();
    useStudioStore.setState({
      engines: enginesWith({
        image: { idle_unloaded: true },
        rerank: { state: 'starting' },
        asr: { state: 'error', error_message: 'port in use' },
        music: { state: 'running' },
      }),
    });

    renderHeader({
      activeTab: 'chat',
      status: {
        ...INITIAL_STATUS,
        state: 'running',
        served_model_name: 'qwen4-35b-a3b',
        uptime_secs: 95,
      },
      onOpenEngineConfig,
      locale: 'zh-TW',
    });

    expect(screen.queryByRole('button', { name: /啟動伺服器|停止伺服器/ })).toBeNull();

    const chatBtn = screen.getByRole('button', { name: '對話' });
    const imageBtn = screen.getByRole('button', { name: '生圖' });
    const rerankBtn = screen.getByRole('button', { name: /重排/ });
    const embeddingBtn = screen.getByRole('button', { name: '嵌入' });
    const audioBtn = screen.getByRole('button', { name: '語音' });
    const musicBtn = screen.getByRole('button', { name: '音樂' });

    expect(chatBtn.className).toContain('is-running');
    expect(imageBtn.className).toContain('is-standby');
    expect(rerankBtn.className).toContain('is-starting');
    expect(embeddingBtn.className).toContain('is-stopped');
    expect(audioBtn.className).toContain('is-error');
    expect(audioBtn.title).toContain('語音辨識引擎：錯誤');
    expect(audioBtn.title).toContain('port in use');
    expect(audioBtn.title).toContain('語音合成引擎：已停止');
    expect(musicBtn.className).toContain('is-running');

    const cases = [
      [chatBtn, '對話引擎', 'model'],
      [imageBtn, '生圖引擎', 'image_engine'],
      [rerankBtn, '重排引擎', 'rerank_engine'],
      [embeddingBtn, '嵌入引擎', 'embedding_engine'],
      [audioBtn, '語音引擎', 'audio_engine'],
      [musicBtn, '音樂引擎', 'music_engine'],
    ] as const;

    for (const [index, [btn, dialogName, subTab]] of cases.entries()) {
      fireEvent.click(btn);
      expect(onOpenEngineConfig).toHaveBeenCalledTimes(index);
      const dialog = screen.getByRole('dialog', { name: dialogName });
      fireEvent.click(within(dialog).getByRole('button', { name: '引擎設定' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onOpenEngineConfig).toHaveBeenLastCalledWith(subTab);
    }

    expect(onOpenEngineConfig.mock.calls).toEqual(cases.map(([, , subTab]) => [subTab]));
  });

  it('語音面板同時列出語音辨識與語音合成兩列', () => {
    useStudioStore.setState({
      engines: enginesWith({
        asr: { state: 'error', error_message: 'port in use' },
        tts: { state: 'running' },
      }),
    });

    renderHeader({
      activeTab: 'chat',
      status: INITIAL_STATUS,
      locale: 'zh-TW',
    });

    fireEvent.click(screen.getByRole('button', { name: '語音' }));
    const dialog = screen.getByRole('dialog', { name: '語音引擎' });
    expect(within(dialog).getByText('語音辨識引擎')).toBeInTheDocument();
    expect(within(dialog).getByText('port in use')).toBeInTheDocument();
    expect(within(dialog).getByText('語音合成引擎')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '啟動 語音辨識引擎' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: '停止 語音合成引擎' })).toBeEnabled();
  });

  it('可從面板啟動與停止副引擎及對話引擎', () => {
    useStudioStore.setState({
      engines: enginesWith({
        image: { state: 'stopped' },
        music: { state: 'running' },
      }),
    });

    const { rerender } = renderHeader({
      activeTab: 'chat',
      status: { ...INITIAL_STATUS, state: 'stopped' },
      locale: 'zh-TW',
    });

    fireEvent.click(screen.getByRole('button', { name: '生圖' }));
    fireEvent.click(screen.getByRole('button', { name: '啟動 生圖引擎' }));
    expect(startEngine).toHaveBeenCalledWith('image');

    fireEvent.click(screen.getByRole('button', { name: '音樂' }));
    fireEvent.click(screen.getByRole('button', { name: '停止 音樂引擎' }));
    expect(stopEngine).toHaveBeenCalledWith('music');

    fireEvent.click(screen.getByRole('button', { name: '對話' }));
    fireEvent.click(screen.getByRole('button', { name: '啟動 對話引擎' }));
    expect(startServer).toHaveBeenCalledTimes(1);

    rerender(
      <ToastProvider>
        <Header
          activeTab="chat"
          status={{ ...INITIAL_STATUS, state: 'running' }}
          locale="zh-TW"
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '停止 對話引擎' }));
    expect(stopServer).toHaveBeenCalledTimes(1);
  });

  it('啟動對話引擎失敗時顯示錯誤提示', async () => {
    startServer.mockRejectedValueOnce(new Error('找不到模型'));

    renderHeader({
      activeTab: 'chat',
      status: { ...INITIAL_STATUS, state: 'error', error_message: '模型路徑錯誤' },
      locale: 'zh-TW',
    });

    fireEvent.click(screen.getByRole('button', { name: '對話' }));
    expect(screen.getByText('模型路徑錯誤')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '啟動 對話引擎' }));
    expect(await screen.findByText(/找不到模型/)).toBeInTheDocument();
  });

  it('按 Escape 關閉面板並將焦點還給按鈕', () => {
    renderHeader({
      activeTab: 'chat',
      status: INITIAL_STATUS,
      locale: 'zh-TW',
    });

    const imageBtn = screen.getByRole('button', { name: '生圖' });
    fireEvent.click(imageBtn);
    expect(screen.getByRole('dialog', { name: '生圖引擎' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(imageBtn).toHaveFocus();
  });

  it('shows context-sensitive model chip for chat vs image tabs', () => {
    const { rerender } = renderHeader({
      activeTab: 'chat',
      status: {
        ...INITIAL_STATUS,
        state: 'running',
        served_model_name: 'flash-next',
      },
      locale: 'zh-TW',
    });

    expect(screen.getByText('flash-next')).toBeTruthy();
    expect(screen.queryByText('Qwen-Image-2.1-Turbo')).toBeNull();

    rerender(
      <ToastProvider>
        <Header
          activeTab="image"
          status={{
            ...INITIAL_STATUS,
            state: 'running',
            served_model_name: 'flash-next',
          }}
          locale="zh-TW"
        />
      </ToastProvider>,
    );

    expect(screen.queryByText('flash-next')).toBeNull();
    expect(screen.getByText('Qwen-Image-2.1-Turbo')).toBeTruthy();
  });

  it('執行中的引擎在提示中顯示端點與閒置卸載時間', () => {
    useStudioStore.setState((s) => ({
      config: { ...s.config, sidecar_idle_unload_minutes: 15 },
      engines: enginesWith({
        image: { state: 'running', idle_secs: 300 },
        tts: { state: 'running', in_flight_requests: 1 },
      }),
    }));
    renderHeader({
      activeTab: 'chat',
      status: INITIAL_STATUS,
      locale: 'zh-TW',
    });
    const image = screen.getByRole('button', { name: '生圖' });
    expect(image.title).toContain('Endpoint: http://127.0.0.1:12225/v1');
    expect(image.title).toContain('10m 後卸載');
    expect(screen.getByRole('button', { name: '語音' }).title).toMatch(/語音合成引擎：運行中 .*推論中/);
  });
});
