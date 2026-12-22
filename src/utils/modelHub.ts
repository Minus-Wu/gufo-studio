import { HubModel } from '../types';
import type { TranslationKey } from './i18n';
import { isManagedModelId } from './modelHelpers';

export const MAX_HUB_LOG_LINES = 500;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes >= 1e9) {
    return `${(bytes / 1e9).toFixed(1)} GB`;
  }
  if (bytes >= 1e6) {
    return `${(bytes / 1e6).toFixed(1)} MB`;
  }
  if (bytes >= 1e3) {
    return `${Math.round(bytes / 1e3)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function isModelInstalled(m: HubModel): boolean {
  const status = (m.status || '').trim().toLowerCase();
  if (status && status !== 'available') {
    return true;
  }
  const required = m.components.filter((c) => c.install === 'required');
  return required.length > 0 && required.every((c) => c.installed);
}

export function installedComponentSummary(m: HubModel): string {
  const total = m.components.length;
  const installed = m.components.filter((c) => c.installed).length;
  return `${installed}/${total}`;
}

export function appendHubLog(lines: string[], line: string): string[] {
  const next = [...lines, line];
  if (next.length > MAX_HUB_LOG_LINES) {
    return next.slice(next.length - MAX_HUB_LOG_LINES);
  }
  return next;
}

/** 欄位標題右側的狀態文字。 */
export interface FieldStatus {
  tone: 'ok' | 'info' | 'warn' | 'error' | 'muted';
  text: string;
}

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string;

/** 模型欄位的狀態；`installable` 代表可以到模型庫安裝。 */
export function modelPathStatus(
  value: string,
  exists: boolean,
  hubModels: HubModel[] | null,
  t: Translate,
): FieldStatus & { installable?: boolean } {
  if (!value.trim()) return { tone: 'warn', text: t('modelPath.empty') };
  if (!isManagedModelId(value)) {
    return exists
      ? { tone: 'ok', text: t('modelPath.found') }
      : { tone: 'error', text: t('modelPath.missing') };
  }
  if (!hubModels) return { tone: 'info', text: t('modelPath.official') };
  const model = hubModels.find((m) => m.id === value.trim());
  // 與模型 ID 格式相同的相對資料夾名稱
  if (!model && exists) return { tone: 'ok', text: t('modelPath.found') };
  if (!model) return { tone: 'error', text: t('modelPath.unknownId') };
  if (isModelInstalled(model)) return { tone: 'ok', text: t('modelPath.installed') };
  return {
    tone: 'warn',
    text: t('modelPath.notInstalled', { size: formatBytes(model.default_bytes) }),
    installable: model.downloadable,
  };
}
