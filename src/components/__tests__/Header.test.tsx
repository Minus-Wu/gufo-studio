import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_CONFIG,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { Header } from '../Header';

describe('Header', () => {
  beforeEach(() => {
    useStudioStore.setState({
      config: {
        ...INITIAL_CONFIG,
        sidecar_on_demand_wake: true,
      },
      engines: enginesWith({}),
    });
  });

  it('依狀態顯示各引擎的按鈕，點擊時開啟對應的設定頁', () => {
    const onOpenEngineConfig = vi.fn();
    useStudioStore.setState({
      engines: enginesWith({
        image: { idle_unloaded: true },
        rerank: { state: 'starting' },
        asr: { state: 'error', error_message: 'port in use' },
        music: { state: 'running' },
      }),
    });

    render(
      <Header
        activeTab="chat"
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          served_model_name: 'qwen4-35b-a3b',
          uptime_secs: 95,
        }}
        onOpenEngineConfig={onOpenEngineConfig}
        locale="zh-TW"
      />,
    );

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

    fireEvent.click(chatBtn);
    fireEvent.click(imageBtn);
    fireEvent.click(rerankBtn);
    fireEvent.click(embeddingBtn);
    fireEvent.click(audioBtn);
    fireEvent.click(musicBtn);

    expect(onOpenEngineConfig.mock.calls).toEqual([
      ['model'],
      ['image_engine'],
      ['rerank_engine'],
      ['embedding_engine'],
      ['audio_engine'],
      ['music_engine'],
    ]);
  });

  it('shows context-sensitive model chip for chat vs image tabs', () => {
    const { rerender } = render(
      <Header
        activeTab="chat"
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          served_model_name: 'flash-next',
        }}
        locale="zh-TW"
      />,
    );

    expect(screen.getByText('flash-next')).toBeTruthy();
    expect(screen.queryByText('Qwen-Image-2.1-Turbo')).toBeNull();

    rerender(
      <Header
        activeTab="image"
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          served_model_name: 'flash-next',
        }}
        locale="zh-TW"
      />,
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
    render(
      <Header
        activeTab="chat"
        status={INITIAL_STATUS}
        locale="zh-TW"
      />,
    );
    const image = screen.getByRole('button', { name: '生圖' });
    expect(image.title).toContain('Endpoint: http://127.0.0.1:12225/v1');
    expect(image.title).toContain('10m 後卸載');
    expect(screen.getByRole('button', { name: '語音' }).title).toMatch(/語音合成引擎：運行中 .*推論中/);
  });
});
