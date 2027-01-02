import { ENGINE_PAGE_TABS, ENGINES, rolesOnPage } from '../engines/registry';
import type { ConfigSubTab } from '../store/useStudioStore';
import type { GufoServerConfig } from '../types';

/**
 * 設定草稿只記錄「與已儲存設定不同的頂層欄位」，表單內容為 `{ ...saved, ...draft }`。
 * 因此設定從別處變更時，未編輯的欄位會自動跟著更新，編輯中的欄位則保留。
 */

/** 深層比較；忽略物件的 key 順序，並將 undefined 視同欄位不存在。 */
export function isSameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => isSameValue(item, b[i]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every((key) =>
    isSameValue(left[key], right[key]),
  );
}

function filterFields<T extends object>(
  source: Partial<T>,
  keep: (key: keyof T, value: unknown) => boolean,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(source).filter(([key, value]) => keep(key as keyof T, value)),
  ) as Partial<T>;
}

/** 由完整表單算出草稿。 */
export function diffFields<T extends object>(saved: T, form: T): Partial<T> {
  return filterFields<T>(form, (key, value) => !isSameValue(value, saved[key]));
}

/**
 * 設定更新後整理草稿：移除已送出或已與新設定相同的欄位。
 * 後端可能修正送出的值，所以要另外比對 `submitted`；儲存期間又被修改的欄位則會保留。
 */
export function settleDraft<T extends object>(
  draft: Partial<T>,
  submitted: T,
  saved: T,
): Partial<T> {
  return filterFields<T>(
    draft,
    (key, value) => !isSameValue(value, submitted[key]) && !isSameValue(value, saved[key]),
  );
}

export function omitFields<T extends object>(
  draft: Partial<T>,
  fields: ReadonlyArray<keyof T>,
): Partial<T> {
  return filterFields<T>(draft, (key) => !fields.includes(key));
}

/** 各設定頁負責的欄位；未列出的欄位都屬於對話引擎頁。 */
const PAGE_FIELDS: Partial<Record<ConfigSubTab, ReadonlyArray<keyof GufoServerConfig>>> = {
  ...Object.fromEntries(
    ENGINE_PAGE_TABS.map((tab) => [tab, rolesOnPage(tab).map((role) => ENGINES[role].configField)]),
  ),
  model_hub: ['model_store_dir'],
  server: [
    'gufo_path',
    'models_root',
    'host',
    'port',
    'api_key',
    'https_enabled',
    'https_port',
    'https_cert_path',
    'https_key_path',
    'https_sans',
    'cache_disk',
    'cache_disk_dir',
    'cache_disk_bytes',
  ],
  preferences: [
    'auto_open_gui',
    'auto_start_server',
    'sidecar_on_demand_wake',
    'sidecar_idle_unload_minutes',
    'context_auto_compact',
    'context_compact_percent',
    'thinking_loop_guard',
    'thinking_max_tokens',
  ],
};

export function configPageOf(field: keyof GufoServerConfig): ConfigSubTab {
  const owner = Object.entries(PAGE_FIELDS).find(([, fields]) => fields.includes(field));
  return (owner?.[0] as ConfigSubTab | undefined) ?? 'model';
}

/** 只取出某一頁負責的欄位，避免儲存時夾帶其他頁未確認的修改。 */
export function pickPageFields(
  page: ConfigSubTab,
  source: Partial<GufoServerConfig>,
): Partial<GufoServerConfig> {
  return filterFields<GufoServerConfig>(source, (key) => configPageOf(key) === page);
}

export function dirtyConfigPages(draft: Partial<GufoServerConfig>): Set<ConfigSubTab> {
  return new Set((Object.keys(draft) as Array<keyof GufoServerConfig>).map(configPageOf));
}
