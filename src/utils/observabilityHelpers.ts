import { InferenceMetrics } from '../types';

export type LogSource =
  | 'all'
  | 'primary'
  | 'image'
  | 'rerank'
  | 'embedding'
  | 'asr'
  | 'tts'
  | 'music'
  | 'proxy'
  | 'system';

export type LogLevel = 'all' | 'error' | 'warn' | 'info';

/** `id` 依加入順序遞增，舊日誌被捨棄後仍不變，可作為列表的 key。 */
export interface LogEntry {
  id: number;
  text: string;
}

export interface LogFilterOptions {
  query: string;
  source: LogSource;
  level: LogLevel;
}

export function classifyLogSource(line: string): Exclude<LogSource, 'all'> {
  if (line.includes('[生圖]')) return 'image';
  if (line.includes('[重排]')) return 'rerank';
  if (line.includes('[嵌入]')) return 'embedding';
  if (line.includes('[語音辨識]') || line.includes('[ASR]')) return 'asr';
  if (line.includes('[語音合成]') || line.includes('[TTS]')) return 'tts';
  if (line.includes('[音樂]') || line.includes('[YuE2]')) return 'music';
  if (line.includes('[代理]') || line.includes('[HTTPS')) return 'proxy';
  if (line.includes('[系統]')) return 'system';
  return 'primary';
}

const ERROR_PATTERN = /\b(error|err|fatal|panic|failed|exception)\b|錯誤|失敗/i;
const WARN_PATTERN = /\b(warn|warning|timeout|retry)\b|警告|逾時/i;

export function classifyLogLevel(line: string): Exclude<LogLevel, 'all'> {
  if (ERROR_PATTERN.test(line)) return 'error';
  if (WARN_PATTERN.test(line)) return 'warn';
  return 'info';
}

export function filterLogs(logs: LogEntry[], options: LogFilterOptions): LogEntry[] {
  const normalizedQuery = options.query.trim().toLowerCase();
  return logs.filter(({ text: line }) => {
    if (options.source !== 'all' && classifyLogSource(line) !== options.source) {
      return false;
    }
    if (options.level !== 'all' && classifyLogLevel(line) !== options.level) {
      return false;
    }
    if (normalizedQuery && !line.toLowerCase().includes(normalizedQuery)) {
      return false;
    }
    return true;
  });
}

export function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

const METRICS_CSV_HEADERS = [
  'request_id',
  'timestamp',
  'method',
  'path',
  'prompt_tokens',
  'cached_tokens',
  'cache_hit_pct',
  'cache',
  'cache_restore_ms',
  'prefill_tokens',
  'prefill_tps',
  'generated_tokens',
  'decode_tps',
  'ttft_ms',
  'duration_ms',
  'draft_accepted',
  'draft_proposed',
  'acceptance_pct',
  'finish',
] as const;

export function formatMetricsCsv(metrics: InferenceMetrics[]): string {
  const rows: string[] = [METRICS_CSV_HEADERS.join(',')];
  for (const m of metrics) {
    rows.push(
      [
        escapeCsvCell(m.request_id),
        escapeCsvCell(m.timestamp),
        escapeCsvCell(m.method),
        escapeCsvCell(m.path),
        escapeCsvCell(m.prompt_tokens),
        escapeCsvCell(m.cached_tokens),
        escapeCsvCell(m.cache_hit_pct.toFixed(2)),
        escapeCsvCell(m.cache),
        escapeCsvCell(m.cache_restore_ms.toFixed(2)),
        escapeCsvCell(m.prefill_tokens),
        escapeCsvCell(m.prefill_tps.toFixed(2)),
        escapeCsvCell(m.generated_tokens),
        escapeCsvCell(m.decode_tps.toFixed(2)),
        escapeCsvCell(m.ttft_ms.toFixed(2)),
        escapeCsvCell(m.duration_ms.toFixed(2)),
        escapeCsvCell(m.draft_accepted),
        escapeCsvCell(m.draft_proposed),
        escapeCsvCell(m.acceptance_pct != null ? m.acceptance_pct.toFixed(2) : ''),
        escapeCsvCell(m.finish),
      ].join(','),
    );
  }
  return `\uFEFF${rows.join('\n')}`;
}

export function triggerTextDownload(
  filename: string,
  content: string,
  mimeType = 'text/plain;charset=utf-8',
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
