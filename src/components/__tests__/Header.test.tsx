import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_ASR_STATUS,
  INITIAL_CONFIG,
  INITIAL_EMBEDDING_STATUS,
  INITIAL_IMAGE_STATUS,
  INITIAL_RERANK_STATUS,
  INITIAL_STATUS,
  INITIAL_TTS_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { Header } from '../Header';

describe('Header', () => {
  beforeEach(() => {
    useStudioStore.setState({
      config: {
        ...INITIAL_CONFIG,
        sidecar_on_demand_wake: true,
      },
    });
  });

  it('renders all 5 engine status pills without power buttons and routes clicks to config', () => {
    const onOpenEngineConfig = vi.fn();

    render(
      <Header
        activeTab="chat"
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          served_model_name: 'qwen4-35b-a3b',
          uptime_secs: 95,
        }}
        imageStatus={{
          ...INITIAL_IMAGE_STATUS,
          state: 'stopped',
          idle_unloaded: true,
          served_model_name: 'Qwen-Image-2.1-Turbo',
        }}
        rerankStatus={{
          ...INITIAL_RERANK_STATUS,
          state: 'starting',
        }}
        embeddingStatus={{
          ...INITIAL_EMBEDDING_STATUS,
          state: 'stopped',
        }}
        asrStatus={{
          ...INITIAL_ASR_STATUS,
          state: 'error',
          error_message: 'port in use',
        }}
        ttsStatus={{
          ...INITIAL_TTS_STATUS,
          state: 'stopped',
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

    expect(chatBtn.className).toContain('is-running');
    expect(imageBtn.className).toContain('is-standby');
    expect(rerankBtn.className).toContain('is-starting');
    expect(embeddingBtn.className).toContain('is-stopped');
    expect(audioBtn.className).toContain('is-error');

    fireEvent.click(chatBtn);
    fireEvent.click(imageBtn);
    fireEvent.click(rerankBtn);
    fireEvent.click(embeddingBtn);
    fireEvent.click(audioBtn);

    expect(onOpenEngineConfig.mock.calls).toEqual([
      ['model'],
      ['image_engine'],
      ['rerank_engine'],
      ['embedding_engine'],
      ['audio_engine'],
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
        imageStatus={{
          ...INITIAL_IMAGE_STATUS,
          state: 'stopped',
          served_model_name: 'Qwen-Image-2.1-Turbo',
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
        imageStatus={{
          ...INITIAL_IMAGE_STATUS,
          state: 'stopped',
          served_model_name: 'Qwen-Image-2.1-Turbo',
        }}
        locale="zh-TW"
      />,
    );

    expect(screen.queryByText('flash-next')).toBeNull();
    expect(screen.getByText('Qwen-Image-2.1-Turbo')).toBeTruthy();
  });

  it('執行中的引擎在提示中顯示端點與閒置卸載時間', () => {
    useStudioStore.setState((s) => ({ config: { ...s.config, sidecar_idle_unload_minutes: 15 } }));
    render(
      <Header
        activeTab="chat"
        status={INITIAL_STATUS}
        imageStatus={{
          ...INITIAL_IMAGE_STATUS,
          state: 'running',
          endpoint: 'http://127.0.0.1:12225/v1',
          idle_secs: 300,
        }}
        ttsStatus={{ ...INITIAL_TTS_STATUS, state: 'running', in_flight_requests: 1 }}
        locale="zh-TW"
      />,
    );
    const image = screen.getByRole('button', { name: '生圖' });
    expect(image.title).toContain('Endpoint: http://127.0.0.1:12225/v1');
    expect(image.title).toContain('10m 後卸載');
    expect(screen.getByRole('button', { name: '語音' }).title).toMatch(/TTS: 運行中 .*推論中/);
  });
});
