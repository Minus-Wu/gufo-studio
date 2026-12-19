import { describe, expect, it } from 'vitest';
import { formatIdleRemaining, isSidecarStandby } from '../idleSchedule';

describe('idleSchedule helpers', () => {
  it('detects standby sidecars only when stopped and idle_unloaded', () => {
    expect(isSidecarStandby(null)).toBe(false);
    expect(isSidecarStandby({ state: 'stopped', idle_unloaded: false })).toBe(false);
    expect(isSidecarStandby({ state: 'running', idle_unloaded: true })).toBe(false);
    expect(isSidecarStandby({ state: 'stopped', idle_unloaded: true })).toBe(true);
  });

  it('formats remaining idle time and active in-flight requests', () => {
    expect(formatIdleRemaining(0, 0, 0, 'zh-TW')).toBeNull();
    expect(formatIdleRemaining(120, 15, 1, 'zh-TW')).toBe('推論中');
    expect(formatIdleRemaining(120, 15, 2, 'en')).toBe('Active');
    expect(formatIdleRemaining(180, 15, 0, 'zh-TW')).toBe('12m 後卸載');
    expect(formatIdleRemaining(180, 15, 0, 'en')).toBe('Unload in 12m');
    expect(formatIdleRemaining(875, 15, 0, 'zh-TW')).toBe('25s 後卸載');
    expect(formatIdleRemaining(875, 15, 0, 'en')).toBe('Unload in 25s');
    expect(formatIdleRemaining(900, 15, 0, 'zh-TW')).toBe('即將卸載');
    expect(formatIdleRemaining(950, 15, 0, 'en')).toBe('Unloading soon');
  });
});
