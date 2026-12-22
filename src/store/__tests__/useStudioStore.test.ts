import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { SIDECAR_ROLES } from '../../engines/registry';
import { INITIAL_CONFIG, INITIAL_STATUS, useStudioStore } from '../useStudioStore';
import { EngineStatus, InferenceMetrics, KnowledgeBaseSummary } from '../../types';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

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

  describe('舊版 localStorage 設定遷移', () => {
    const KEY = 'gufo_studio_config';

    async function init({ hasSaved = false, saveFails = false } = {}) {
      vi.stubGlobal('localStorage', mockStorage);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      invokeMock.mockReset().mockImplementation(async (cmd: string, args?: { role?: string }) => {
        switch (cmd) {
          case 'get_config':
            return { ...INITIAL_CONFIG, served_model_name: 'disk' };
          case 'has_saved_config':
            return hasSaved;
          case 'save_config':
            if (saveFails) throw new Error('磁碟已滿');
            return undefined;
          case 'get_server_status':
            return INITIAL_STATUS;
          case 'get_engine_status':
            return useStudioStore.getState().engines[args?.role as (typeof SIDECAR_ROLES)[number]];
          case 'get_recent_logs':
          case 'get_recent_metrics':
          case 'rag_list_kbs':
            return [];
          default:
            return null;
        }
      });
      await useStudioStore.getState().initFromBackend();
      return useStudioStore.getState().config.served_model_name;
    }

    const saveCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === 'save_config');

    it('寫入成功後才套用並移除舊資料', async () => {
      mockStorage.setItem(KEY, JSON.stringify({ served_model_name: 'legacy' }));
      expect(await init()).toBe('legacy');
      expect(saveCalls()).toHaveLength(1);
      expect(mockStorage.getItem(KEY)).toBeNull();
    });

    it('寫入失敗時保留舊資料，並顯示後端實際的設定', async () => {
      const legacy = JSON.stringify({ served_model_name: 'legacy' });
      mockStorage.setItem(KEY, legacy);
      expect(await init({ saveFails: true })).toBe('disk');
      expect(mockStorage.getItem(KEY)).toBe(legacy);
    });

    it('已有設定檔時不覆寫，只移除舊資料', async () => {
      mockStorage.setItem(KEY, JSON.stringify({ served_model_name: 'legacy' }));
      expect(await init({ hasSaved: true })).toBe('disk');
      expect(saveCalls()).toHaveLength(0);
      expect(mockStorage.getItem(KEY)).toBeNull();
    });
  });

  it('忽略舊版儲存的英文介面選擇', async () => {
    mockStorage.setItem('gufo_studio_locale', 'en');
    vi.resetModules();
    const fresh = await import('../useStudioStore');
    expect(fresh.useStudioStore.getState().locale).toBe('zh-TW');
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

    store.openConfigPage('rerank_engine');
    expect(useStudioStore.getState().activeTab).toBe('config');
    expect(useStudioStore.getState().configSubTab).toBe('rerank_engine');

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

  it('cycles theme mode and opens benchmark sub-tab', () => {
    const store = useStudioStore.getState();
    expect(store.themeMode).toBe('dark');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('light');
    expect(mockStorage.getItem('gufo_studio_theme')).toBe('light');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('system');

    store.cycleThemeMode();
    expect(useStudioStore.getState().themeMode).toBe('dark');

    store.setThemeMode('light');
    expect(useStudioStore.getState().themeMode).toBe('light');

    store.openHardwareTelemetry();
    expect(useStudioStore.getState().activeTab).toBe('logs');
    expect(useStudioStore.getState().logsSubTab).toBe('hardware');

    store.openBenchmark();
    expect(useStudioStore.getState().activeTab).toBe('logs');
    expect(useStudioStore.getState().logsSubTab).toBe('benchmark');
  });

  describe('引擎狀態', () => {
    let backend: Record<string, EngineStatus>;
    const engines = () => useStudioStore.getState().engines;

    beforeEach(() => {
      backend = enginesWith({});
      invokeMock.mockReset();
      invokeMock.mockImplementation(async (cmd: string, payload?: { role: string }) => {
        if (cmd === 'get_server_status') return INITIAL_STATUS;
        return cmd === 'wake_sidecar_engine' ? null : { ...backend[payload!.role] };
      });
      useStudioStore.setState({ engines: enginesWith({}), startingEngines: {} });
    });

    it('輪詢時只更新有變化的引擎', async () => {
      const before = engines();
      await useStudioStore.getState().pollStatuses();
      expect(engines()).toBe(before);

      backend = enginesWith({ tts: { state: 'running', uptime_secs: 4 } });
      await useStudioStore.getState().pollStatuses();
      expect(engines().tts).toMatchObject({ state: 'running', uptime_secs: 4 });
      for (const role of SIDECAR_ROLES.filter((r) => r !== 'tts')) {
        expect(engines()[role]).toBe(before[role]);
      }
    });

    it('啟動期間只標示該引擎，失敗時更新狀態並切換到日誌頁', async () => {
      let fail!: (reason: string) => void;
      invokeMock.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
      const starting = useStudioStore.getState().startEngine('rerank');
      expect(useStudioStore.getState().startingEngines).toEqual({ rerank: true });

      backend = enginesWith({ rerank: { state: 'error', error_message: 'no model' } });
      fail('no model');
      await expect(starting).rejects.toBe('no model');
      expect(engines().rerank.error_message).toBe('no model');
      expect(useStudioStore.getState().activeTab).toBe('logs');
      expect(useStudioStore.getState().startingEngines).toEqual({ rerank: false });
    });

    it('喚醒後回傳最新狀態', async () => {
      backend = enginesWith({ music: { state: 'running', endpoint: 'http://127.0.0.1:7777/v1' } });
      const status = await useStudioStore.getState().wakeEngine('music');
      expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual([
        'wake_sidecar_engine',
        'get_engine_status',
      ]);
      expect(status.endpoint).toBe('http://127.0.0.1:7777/v1');
      expect(engines().music).toBe(status);
    });
  });
});
