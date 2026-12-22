import { describe, expect, it } from 'vitest';
import { InferenceMetrics } from '../../types';
import {
  classifyLogLevel,
  classifyLogSource,
  escapeCsvCell,
  filterLogs,
  formatMetricsCsv,
} from '../observabilityHelpers';

const SAMPLE_METRIC: InferenceMetrics = {
  request_id: 'req-1',
  timestamp: 1766113200000,
  method: 'POST',
  path: '/v1/chat/completions',
  status: 200,
  prompt_tokens: 1024,
  cached_tokens: 512,
  cache_hit_pct: 50,
  cache: 'memory',
  cache_restore_ms: 4.5,
  prefill_tokens: 512,
  prefill_tps: 820.25,
  generated_tokens: 128,
  decode_tps: 48.75,
  ttft_ms: 620.4,
  duration_ms: 3250.8,
  draft_accepted: 60,
  draft_proposed: 80,
  acceptance_pct: 75,
  finish: 'stop',
};

describe('observabilityHelpers', () => {
  it('classifies all 8 log sources accurately', () => {
    expect(classifyLogSource('[生圖] model loaded')).toBe('image');
    expect(classifyLogSource('[重排] ready on 12226')).toBe('rerank');
    expect(classifyLogSource('[嵌入] ready on 12224')).toBe('embedding');
    expect(classifyLogSource('[語音辨識] listening')).toBe('asr');
    expect(classifyLogSource('[ASR] ready')).toBe('asr');
    expect(classifyLogSource('[語音合成] ready')).toBe('tts');
    expect(classifyLogSource('[TTS] ready')).toBe('tts');
    expect(classifyLogSource('[代理] route /v1/messages')).toBe('proxy');
    expect(classifyLogSource('[HTTPS Proxy] listening on 12443')).toBe('proxy');
    expect(classifyLogSource('[系統] server started')).toBe('system');
    expect(classifyLogSource('gufo server listening on 0.0.0.0:12223')).toBe('primary');
  });

  it('classifies log severity levels in both English and Traditional Chinese', () => {
    expect(classifyLogLevel('FATAL: out of memory')).toBe('error');
    expect(classifyLogLevel('[系統] 啟動伺服器失敗')).toBe('error');
    expect(classifyLogLevel('WARN: slow cache restore')).toBe('warn');
    expect(classifyLogLevel('[代理] 連線逾時重試中')).toBe('warn');
    expect(classifyLogLevel('GET /v1/models 200 OK')).toBe('info');
  });

  it('filters logs by source, level, and case-insensitive keyword', () => {
    const lines = [
      '[系統] 伺服器已啟動於 12223',
      '[生圖] WARN: VRAM usage high',
      '[生圖] ERROR: out of memory',
      '[重排] ready on port 12226',
    ].map((text, id) => ({ id, text }));
    expect(filterLogs(lines, { query: '', source: 'image', level: 'all' })).toHaveLength(2);
    expect(filterLogs(lines, { query: '', source: 'image', level: 'error' })).toEqual([
      { id: 2, text: '[生圖] ERROR: out of memory' },
    ]);
    expect(filterLogs(lines, { query: 'PORT', source: 'all', level: 'all' })).toEqual([
      { id: 3, text: '[重排] ready on port 12226' },
    ]);
  });

  it('escapes RFC 4180 CSV cells and exports metrics CSV with UTF-8 BOM', () => {
    expect(escapeCsvCell('plain')).toBe('plain');
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');

    const csv = formatMetricsCsv([
      { ...SAMPLE_METRIC, path: '/v1/chat,completions' },
    ]);
    expect(csv.startsWith('\uFEFFrequest_id,timestamp,method,path,')).toBe(true);
    const lines = csv.slice(1).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"/v1/chat,completions"');
    expect(lines[1]).toContain('48.75');
    expect(lines[1]).toContain('75.00');
  });
});
