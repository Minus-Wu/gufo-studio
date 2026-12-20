import { ModelFamily, SpeculativeMode } from '../types';

export const DEFAULT_RAG_PROMPT_TEMPLATE =
  '請優先依據以下「檢索參考資料」回答使用者的問題。回答時若引用了資料內容，請以 [來源編號]（例如 [1]、[2]）標註出處；若參考資料不足以回答或與問題無關，請誠實說明，不要編造事實。\n\n【檢索參考資料】\n{{context}}';

/** 判斷是否為官方 `gufo model install` 託管的簡短模型 ID（非本地檔案或資料夾路徑）。 */
export function isManagedModelId(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(':')) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.endsWith('.gguf') ||
    lower.endsWith('.safetensors') ||
    lower.endsWith('.ckpt') ||
    lower.endsWith('.pt') ||
    lower.endsWith('.bin')
  ) {
    return false;
  }
  return /^[A-Za-z0-9._-]+$/.test(trimmed);
}

/** 依投機解碼設定與模型家族解析顯示名稱。 */
export function resolveSpeculativeLabel(
  spec?: SpeculativeMode,
  family?: ModelFamily,
  fallback = '投機'
): string {
  if (spec === 'dspark') return 'DSpark';
  if (spec === 'dflash2') return 'DFlash2';
  if (spec === 'mtp') return 'MTP';
  if (family === 'qwen4-35b-a3b') return 'MTP';
  if (family === 'deepseek-v4-flash') return 'DSpark';
  if (family === 'inkling-2-mini' || family === 'qwen3.8-27b') return 'DFlash2';
  return fallback;
}

/** 為 CLI 預覽參數加上必要的雙引號。 */
export function quoteCliArg(arg: string): string {
  return arg.includes(' ') ? `"${arg}"` : arg;
}

export function clampNumber(raw: string, min: number, max: number, fallback: number): number {
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function clampInt(raw: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  return Math.trunc(clampNumber(raw, min, max, min));
}

/**
 * 與後端 `engine_http_bind_host` 一致：
 * 當啟用 API Key + HTTPS 代理且原綁定為萬用位址 (`0.0.0.0` / `::`) 時，
 * 底層裸 HTTP 引擎會自動鎖定於本機迴環 (`127.0.0.1` / `::1`)。
 */
export function engineHttpBindHost(
  host: string,
  apiKey: string,
  httpsEnabled: boolean
): string {
  const stripped = (host || '').trim().replace(/^\[|\]$/g, '') || '0.0.0.0';
  const isWildcard = stripped === '0.0.0.0' || stripped === '::';
  if (apiKey.trim().length > 0 && httpsEnabled && isWildcard) {
    return stripped === '::' ? '::1' : '127.0.0.1';
  }
  return stripped;
}
