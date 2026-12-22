import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { StatusBar } from '../StatusBar';

describe('StatusBar', () => {
  it('shows hardware telemetry, active request indicator, and HTTPS endpoint', () => {
    const onOpenHardware = vi.fn();

    useStudioStore.setState({
      hardwareTelemetry: {
        timestamp_ms: 1,
        ram_total_bytes: 32 * 1024 ** 3,
        ram_used_bytes: 20 * 1024 ** 3,
        ram_available_bytes: 12 * 1024 ** 3,
        ram_used_pct: 62.5,
        gpu_name: 'AMD Radeon 8060S',
        gpu_arch: 'gfx1151',
        gpu_compute_units: 40,
        is_unified_memory: true,
        memory_type: 'LPDDR5X',
        gpu_vram_total_bytes: 96 * 1024 ** 3,
        gpu_dedicated_used_bytes: 30 * 1024 ** 3,
        gpu_shared_used_bytes: 2 * 1024 ** 3,
        gpu_utilization_pct: 50,
        engines: [],
        engines_total_bytes: 0,
        memory_pressure: 'normal',
      },
      activeRequest: {
        request_id: 'r42',
        method: 'POST',
        path: '/v1/chat/completions',
        body_bytes: 2048,
        timestamp: 1000,
      },
    });
    render(
      <StatusBar
        status={{
          ...INITIAL_STATUS,
          state: 'running',
          https_running: true,
          https_port: 12443,
          https_endpoint: 'https://127.0.0.1:12443/v1',
        }}
        locale="zh-TW"
        onOpenHardware={onOpenHardware}
      />,
    );

    expect(screen.getByText(/推論中 #r42/)).toBeInTheDocument();
    expect(screen.getByText(/HTTPS :12443/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/RAM 20/));
    expect(onOpenHardware).toHaveBeenCalledTimes(1);
  });
});
