import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PreferencesView } from '../PreferencesView';
import { ToastProvider } from '../ToastProvider';
import { INITIAL_CONFIG, useStudioStore } from '../../store/useStudioStore';

describe('PreferencesView UMA smart scheduling', () => {
  beforeEach(() => {
    useStudioStore.setState({ locale: 'zh-TW', themeMode: 'dark' });
  });

  it('toggles on-demand wake and updates idle auto-unload presets and custom minutes', () => {
    const onPreferenceChange = vi.fn();
    render(
      <ToastProvider>
        <PreferencesView
          form={{
            ...INITIAL_CONFIG,
            sidecar_idle_unload_minutes: 0,
            sidecar_on_demand_wake: true,
          }}
          prefSaved={false}
          onPreferenceChange={onPreferenceChange}
        />
      </ToastProvider>,
    );

    const wakeToggle = screen.getByRole('checkbox', {
      name: /啟用引擎按需喚醒/i,
    });
    expect(wakeToggle).toBeChecked();
    fireEvent.click(wakeToggle);
    expect(onPreferenceChange).toHaveBeenCalledWith('sidecar_on_demand_wake', false);

    fireEvent.click(screen.getByRole('button', { name: '15m' }));
    expect(onPreferenceChange).toHaveBeenCalledWith('sidecar_idle_unload_minutes', 15);

    const customInput = screen.getByRole('spinbutton', { name: /自訂分鐘數/i });
    fireEvent.change(customInput, { target: { value: '45' } });
    expect(onPreferenceChange).toHaveBeenCalledWith('sidecar_idle_unload_minutes', 45);

    fireEvent.change(customInput, { target: { value: '9999' } });
    expect(onPreferenceChange).toHaveBeenCalledWith('sidecar_idle_unload_minutes', 1440);
  });
});
