import { describe, expect, it } from 'vitest';
import {
  describeCacheMissReason,
  formatCacheSourceLabel,
  formatPayloadSize,
  formatTokenCount,
} from '../metricsFormat';

describe('metricsFormat', () => {
  it('formats token counts compactly', () => {
    expect(formatTokenCount(500)).toBe('500');
    expect(formatTokenCount(1250)).toBe('1.25k');
    expect(formatTokenCount(15400)).toBe('15.4k');
    expect(formatTokenCount(-1)).toBe('0');
  });

  it('formats cache sources and payload sizes', () => {
    expect(formatCacheSourceLabel('disk')).toBe('Disk');
    expect(formatCacheSourceLabel('memory')).toBe('RAM');
    expect(formatCacheSourceLabel('miss')).toBe('Miss');
    expect(formatPayloadSize(512)).toBe('512 B');
    expect(formatPayloadSize(2048)).toBe('2.0 KB');
    expect(formatPayloadSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  it('describes cache miss reasons with prefix diagnostics', () => {
    const desc = describeCacheMissReason('prefix_changed', 1024, 2048);
    expect(desc).toContain('前綴變更');
    expect(desc).toContain('1,024');
    expect(desc).toContain('2,048');
  });
});
