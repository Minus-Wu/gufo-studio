import type { GufoServerConfig } from '../types';
import type { TranslationKey } from './i18n';

/**
 * 引擎 HTTP 埠的綁定位址，與後端 `ENGINE_HTTP_HOST` 一致。
 * 引擎不驗證 API Key，所以固定只接受本機連線；設定的 `host` 只用於 HTTPS 代理。
 */
export const ENGINE_HTTP_HOST = '127.0.0.1';

/** 區域網路的裝置能否連入，以及不能連入的原因。 */
export type LanAccess = 'open' | 'httpsOff' | 'localHost' | 'noKey';

export const LAN_ACCESS_TEXT: Record<LanAccess, TranslationKey> = {
  open: 'network.lanOpen',
  httpsOff: 'network.lanHttpsOff',
  localHost: 'network.lanLocalHost',
  noKey: 'network.lanNoKey',
};

const cleanHost = (host: string) => (host || '').trim().replace(/^\[|\]$/g, '');

export function isWildcardHost(host: string): boolean {
  return ['', '0.0.0.0', '::'].includes(cleanHost(host));
}

/** 規則與後端代理的 `check_access` 一致：沒有 API Key 時，HTTPS 也只接受本機連線。 */
export function lanAccess(
  config: Pick<GufoServerConfig, 'host' | 'https_enabled' | 'api_key'>,
): LanAccess {
  if (!config.https_enabled) return 'httpsOff';
  if (/^(localhost|127\..*|::1)$/i.test(cleanHost(config.host))) return 'localHost';
  return config.api_key?.trim() ? 'open' : 'noKey';
}

/** 在本機連到 HTTPS 代理時使用的主機名稱（可直接放入網址）。 */
export function localHttpsHost(host: string): string {
  const clean = cleanHost(host);
  if (clean === '::') return '[::1]';
  if (isWildcardHost(clean)) return '127.0.0.1';
  return clean.includes(':') ? `[${clean}]` : clean;
}

/** 區域網路的裝置要使用的 HTTPS 網址；無法連入或查不到位址時為 null。 */
export function lanHttpsUrl(
  config: Pick<GufoServerConfig, 'host' | 'https_enabled' | 'https_port' | 'https_sans' | 'api_key'>,
  lanIp: string | null,
): string | null {
  if (lanAccess(config) !== 'open') return null;
  const customName = (config.https_sans || '')
    .split(/[\s,;]+/)
    .find((name) => name && !isWildcardHost(name));
  const host = isWildcardHost(config.host) ? customName || lanIp : localHttpsHost(config.host);
  return host ? `https://${host}:${config.https_port}/v1` : null;
}
