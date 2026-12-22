import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../useStudioStore';
import { InferenceMetrics, KnowledgeBaseSummary } from '../../types';

const makeMetric = (id: string, ts: number): InferenceMetrics => ({
  request_id: id,
  method: 'POST',
  path: '/v1/chat/completions',
  status: 200,
  duration_ms: 100,
  prompt_tokens: 50,
  prefill_tokens: 50,
  generated_tokens: 20,
  ttft_ms: 10,
  prefill_tps: 500,
  decode_tps: 40,
  draft_accepted: 0,
  draft_proposed: 0,
  cache: 'miss',
  cached_tokens: 0,
  cache_hit_pct: 0,
  cache_restore_ms: 0,
  timestamp: ts,
});

const makeKb = (id: string): KnowledgeBaseSummary => ({
  id,
  name: `KB ${id}`,
  description: '',
  created_at: 1,
  updated_at: 1,
  doc_count: 0,
  chunk_count: 0,
  embedded_chunk_count: 0,
  embedding_model_tag: null,
});

describe('useStudioStore', () => {
  const storageMap = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear: () => storageMap.clear(),
    getItem: (k: string) => storageMap.get(k) ?? null,
    key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
  };

  beforeEach(() => {
    storageMap.clear();
    vi.stubGlobal('window', { localStorage: mockStorage });
    useStudioStore.setState({
      activeTab: 'chat',
      configSubTab: 'model',
      logsSubTab: 'logs',
      themeMode: 'dark',
      locale: 'zh-TW',
      logs: [],
      metricsHistory: [],
      activeRequest: null,
      kbList: [],
      selectedKbIds: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const logTexts = () => useStudioStore.getState().logs.map((entry) => entry.text);

  it('合併短時間內的日誌只更新一次，並維持順序與穩定的 id', () => {
    vi.useFakeTimers();
    const store = useStudioStore.getState();
    const onChange = vi.fn();
    const unsubscribe = useStudioStore.subscribe(onChange);
    for (let i = 0; i < 1020; i++) store.appendLog(`line-${i}`);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();

    expect(logTexts()).toHaveLength(1000);
    expect(logTexts()[0]).toBe('line-20');
    const [, second] = useStudioStore.getState().logs;
    store.appendLog('line-1020');
    vi.advanceTimersByTime(100);
    expect(useStudioStore.getState().logs[0]).toBe(second);
    expect(logTexts()[999]).toBe('line-1020');
    expect(new Set(useStudioStore.getState().logs.map((entry) => entry.id)).size).toBe(1000);
  });

  it('清除日誌後，等待中的日誌不會再出現', () => {
    vi.useFakeTimers();
    const store = useStudioStore.getState();
    store.appendLog('清除前');
    store.clearLogs();
    vi.advanceTimersByTime(500);
    expect(logTexts()).toEqual([]);
    store.appendLog('清除後');
    vi.advanceTimersByTime(100);
    expect(logTexts()).toEqual(['清除後']);
  });

  it('caps metrics at 50 entries', () => {
    const store = useStudioStore.getState();
    for (let i = 0; i < 60; i++) {
      store.pushMetrics(makeMetric(`r${i}`, i));
    }
    expect(useStudioStore.getState().metricsHistory).toHaveLength(50);
    expect(useStudioStore.getState().metricsHistory[0].request_id).toBe('r10');
  });

  it('clears activeRequest only when request_id matches', () => {
    const store = useStudioStore.getState();
    store.setActiveRequest({
      request_id: 'r5',
      method: 'POST',
      path: '/v1/chat/completions',
      body_bytes: 128,
      timestamp: 1000,
    });

    store.clearActiveRequestIfMatch('r4');
    expect(useStudioStore.getState().activeRequest?.request_id).toBe('r5');

    store.clearActiveRequestIfMatch('r5');
    expect(useStudioStore.getState().activeRequest).toBeNull();

    store.setActiveRequest({
      request_id: 'r6',
      method: 'POST',
      path: '/v1/chat/completions',
      body_bytes: 256,
      timestamp: 2000,
    });
    store.pushMetrics(makeMetric('r6', 2100));
    expect(useStudioStore.getState().activeRequest).toBeNull();
  });

  it('manages KB selection and auto-selects newly created KBs', () => {
    const store = useStudioStore.getState();
    store.applyKbList([makeKb('kb1'), makeKb('kb2')]);
    expect(useStudioStore.getState().selectedKbIds).toEqual(['kb1', 'kb2']);

    store.toggleKbId('kb1');
    expect(useStudioStore.getState().selectedKbIds).toEqual(['kb2']);

    // 新增 kb3 應自動選取，且刪除 kb1 不影響剩餘選取
    store.applyKbList([makeKb('kb2'), makeKb('kb3')]);
    expect(useStudioStore.getState().selectedKbIds).toEqual(['kb2', 'kb3']);
  });

  it('navigates between config sub-tabs cleanly', () => {
    const store = useStudioStore.getState();
    store.openWebSearchSettings();
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('web_search');

    store.openRerankConfig();
    expect(useStudioStore.getState().configSubTab).toBe('rerank_engine');

    store.openEmbeddingConfig();
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('embedding_engine');
    expect(useStudioStore.getState().config.embedding_server.port).toBe(12224);
    expect(useStudioStore.getState().embeddingStatus.port).toBe(12224);

    store.openAudioConfig();
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('audio_engine');
    expect(useStudioStore.getState().config.asr_server.port).toBe(12227);
    expect(useStudioStore.getState().config.tts_server.port).toBe(12228);
    expect(useStudioStore.getState().asrStatus.port).toBe(12227);
    expect(useStudioStore.getState().ttsStatus.port).toBe(12228);

    store.openMusicConfig();
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('music_engine');
    expect(useStudioStore.getState().config.music_server.port).toBe(12229);
    expect(useStudioStore.getState().musicStatus.port).toBe(12229);

    store.openImageEngineConfig();
    expect(useStudioStore.getState().configSubTab).toBe('image_engine');

    store.openModelConfig();
    expect(useStudioStore.getState().configSubTab).toBe('model');

    store.openModelHub();
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('model_hub');
  });

  it('tracks gufoInfo and default dflash_path cleanly', () => {
    const store = useStudioStore.getState();
    expect(store.config.dflash_path).toBe('');
    expect(store.gufoInfo).toBeNull();

    store.setGufoInfo({
      version: '0.40.0',
      revision: null,
      extensions: ['deepseek_v4_flash', 'qwen'],
      providers: ['deepseek4', 'qwen27-q4'],
      supports_inkling2: true,
      supports_qwen4: true,
      supports_qwen_image: true,
      supports_qwen3_reranker: true,
      supports_embedding_gemma2: true,
      supports_qwen3_asr: true,
      supports_qwen3_tts: true,
      supports_yue2: true,
      supports_deepseek4: true,
      supports_qwen27: true,
      gpu_arch: 'gfx1150',
      gpu_name: 'AMD Radeon 890M',
      gpu_family_label: 'AMD Strix Point (gfx1150)',
      raw_output: '',
    });
    expect(useStudioStore.getState().gufoInfo?.gpu_family_label).toBe('AMD Strix Point (gfx1150)');
  });

  it('cycles theme mode, toggles locale, and opens benchmark sub-tab', () => {
    const store = useStudioStore.getState();
    expect(store.themeMode).toBe('dark');
    expect(store.locale).toBe('zh-TW');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('light');
    expect(mockStorage.getItem('gufo_studio_theme')).toBe('light');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('system');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('dark');

    store.setThemeMode('light');
    expect(useStudioStore.getState().themeMode).toBe('light');

    store.toggleLocale();
    expect(useStudioStore.getState().locale).toBe('en');
    expect(mockStorage.getItem('gufo_studio_locale')).toBe('en');

    store.toggleLocale();
    expect(useStudioStore.getState().locale).toBe('zh-TW');

    store.openHardwareTelemetry();
    expect(useStudioStore.getState().activeTab).toBe('logs');
    expect(useStudioStore.getState().logsSubTab).toBe('hardware');

    store.openBenchmark();
    expect(useStudioStore.getState().activeTab).toBe('logs');
    expect(useStudioStore.getState().logsSubTab).toBe('benchmark');
  });
});
