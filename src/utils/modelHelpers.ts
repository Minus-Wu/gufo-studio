import { GufoServerConfig, ModelFamily, SpeculativeMode } from '../types';

export const DEFAULT_RAG_PROMPT_TEMPLATE =
  '請優先依據以下「檢索參考資料」回答使用者的問題。回答時若引用了資料內容，請以 [來源編號]（例如 [1]、[2]）標註出處；若參考資料不足以回答或與問題無關，請誠實說明，不要編造事實。\n\n【檢索參考資料】\n{{context}}';

/** `version` 是否比 `minimum` 舊；無法判斷時回傳 false。 */
export function isOlderVersion(version: string | null | undefined, minimum: string): boolean {
  const parse = (value: string) => value.match(/\d+(?:\.\d+)*/)?.[0].split('.').map(Number);
  const left = parse(version ?? '');
  const right = parse(minimum);
  if (!left || !right) return false;
  for (let i = 0; i < right.length; i++) {
    const diff = (left[i] ?? 0) - right[i];
    if (diff !== 0) return diff < 0;
  }
  return false;
}

/** 判斷是否為 `gufo model install` 使用的官方模型 ID（非本地檔案或資料夾路徑）。 */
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

/** 不指定 `--mtp-model` 也能使用 MTP 的模型家族；要與後端的 `has_builtin_mtp` 相同。 */
export function hasBuiltinMtp(family: ModelFamily): boolean {
  return family === 'qwen4-35b-a3b' || family === 'qwythos-9b';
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
  if (family && (hasBuiltinMtp(family) || family === 'nemochonk-nano-95b-a7b')) return 'MTP';
  if (family === 'deepseek-v4-flash') return 'DSpark';
  if (family === 'inkling-2-mini' || family === 'qwen3.8-27b') return 'DFlash2';
  return fallback;
}

/** 為 CLI 預覽參數加上必要的雙引號。 */
export function quoteCliArg(arg: string): string {
  return arg.includes(' ') ? `"${arg}"` : arg;
}

/** 組成可直接貼到 PowerShell 執行的 gufo 指令；自訂的模型庫位置要以環境變數帶入。 */
export function formatGufoCommand(cfg: GufoServerConfig, args: string[]): string {
  const exe = quoteCliArg(cfg.gufo_path || 'gufo.exe');
  const command = [exe.startsWith('"') ? `& ${exe}` : exe, ...args.map(quoteCliArg)].join(' ');
  const store = cfg.model_store_dir.trim();
  return store ? `$env:GUFO_MODELS_DIR='${store.replace(/'/g, "''")}'; ${command}` : command;
}

export function clampNumber(raw: string, min: number, max: number, fallback: number): number {
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function clampInt(raw: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  return Math.trunc(clampNumber(raw, min, max, min));
}
