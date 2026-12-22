import { describe, expect, it } from 'vitest';
import { lanAccess, lanHttpsUrl, localHttpsHost } from '../networkAccess';

describe('networkAccess', () => {
  it.each([
    ['0.0.0.0', true, 'sk-1', 'open'],
    ['', true, 'sk-1', 'open'],
    ['[::]', true, 'sk-1', 'open'],
    ['192.168.1.50', true, 'sk-1', 'open'],
    ['0.0.0.0', true, '', 'noKey'],
    ['192.168.1.50', true, '   ', 'noKey'],
    ['127.0.0.1', true, 'sk-1', 'localHost'],
    ['localhost', true, '', 'localHost'],
    ['[::1]', true, 'sk-1', 'localHost'],
    ['0.0.0.0', false, 'sk-1', 'httpsOff'],
  ] as const)('host=%s https=%s key=%s → %s', (host, https_enabled, api_key, expected) => {
    expect(lanAccess({ host, https_enabled, api_key })).toBe(expected);
  });

  it('本機連到 HTTPS 代理的位址', () => {
    expect(localHttpsHost('0.0.0.0')).toBe('127.0.0.1');
    expect(localHttpsHost('')).toBe('127.0.0.1');
    expect(localHttpsHost('::')).toBe('[::1]');
    expect(localHttpsHost('192.168.1.50')).toBe('192.168.1.50');
    expect(localHttpsHost('fe80::1')).toBe('[fe80::1]');
  });

  it('只有區域網路真的能連入時才提供網址', () => {
    const config = { host: '0.0.0.0', https_enabled: true, https_port: 12443, https_sans: '', api_key: 'sk-1' };
    expect(lanHttpsUrl(config, '192.168.1.20')).toBe('https://192.168.1.20:12443/v1');
    expect(lanHttpsUrl({ ...config, https_sans: '0.0.0.0, gufo.lan' }, '192.168.1.20')).toBe(
      'https://gufo.lan:12443/v1',
    );
    expect(lanHttpsUrl({ ...config, host: '192.168.1.50' }, null)).toBe('https://192.168.1.50:12443/v1');
    expect(lanHttpsUrl(config, null)).toBeNull();
    expect(lanHttpsUrl({ ...config, api_key: '' }, '192.168.1.20')).toBeNull();
    expect(lanHttpsUrl({ ...config, https_enabled: false }, '192.168.1.20')).toBeNull();
    expect(lanHttpsUrl({ ...config, host: '127.0.0.1' }, '192.168.1.20')).toBeNull();
  });
});
