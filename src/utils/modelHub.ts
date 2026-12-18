import { HubModel } from '../types';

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
