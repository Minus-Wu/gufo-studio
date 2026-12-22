import { describe, expect, it } from 'vitest';
import {
  appendHubLog,
  formatBytes,
  installedComponentSummary,
  isModelInstalled,
  MAX_HUB_LOG_LINES,
  modelPathStatus,
} from '../modelHub';
import { HubModel } from '../../types';
import { translate } from '../i18n';

const makeModel = (overrides: Partial<HubModel> = {}): HubModel => ({
  id: 'embeddinggemma-2',
  extension: 'embedding_gemma2',
  description: 'EmbeddingGemma 2',
  status: 'available',
  downloadable: true,
  extension_status: 'built-in',
  extension_version: '0.1.0',
  provider: 'embeddinggemma-2',
  license: 'apache-2.0',
  default_bytes: 1_525_810_123,
  components: [
    {
      role: 'weights',
      option: '--model',
      install: 'required',
      source: 'google/embeddinggemma-2',
      bytes: 1_525_810_123,
      installed: false,
    },
  ],
  ...overrides,
});

describe('modelHub utils', () => {
  it('formats byte sizes using decimal SI units matching gufo CLI', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-5)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1500)).toBe('2 KB');
    expect(formatBytes(12_500_000)).toBe('12.5 MB');
    expect(formatBytes(1_525_810_123)).toBe('1.5 GB');
  });

  it('determines installed state from status and required components', () => {
    expect(isModelInstalled(makeModel())).toBe(false);
    expect(isModelInstalled(makeModel({ status: 'installed' }))).toBe(true);
    expect(
      isModelInstalled(
        makeModel({
          status: 'available',
          components: [
            {
              role: 'weights',
              option: '--model',
              install: 'required',
              source: 'x',
              bytes: 100,
              installed: true,
            },
            {
              role: 'mtp',
              option: '--mtp-model',
              install: 'optional',
              source: 'y',
              bytes: 50,
              installed: false,
            },
          ],
        })
      )
    ).toBe(true);
    expect(
      isModelInstalled(
        makeModel({
          status: 'available',
          components: [],
        })
      )
    ).toBe(false);
  });

  it('summarizes installed component count', () => {
    const model = makeModel({
      components: [
        { role: 'weights', option: '--model', install: 'required', source: 'a', bytes: 1, installed: true },
        { role: 'mtp', option: '--mtp-model', install: 'optional', source: 'b', bytes: 1, installed: false },
        { role: 'mmproj', option: '--mmproj', install: 'default', source: 'c', bytes: 1, installed: true },
      ],
    });
    expect(installedComponentSummary(model)).toBe('2/3');
  });

  it('caps appended hub log lines at MAX_HUB_LOG_LINES', () => {
    let logs: string[] = [];
    for (let i = 0; i < MAX_HUB_LOG_LINES + 25; i++) {
      logs = appendHubLog(logs, `line-${i}`);
    }
    expect(logs).toHaveLength(MAX_HUB_LOG_LINES);
    expect(logs[0]).toBe('line-25');
    expect(logs[logs.length - 1]).toBe(`line-${MAX_HUB_LOG_LINES + 24}`);
  });

  it('模型欄位的狀態區分已安裝、未安裝、不存在的 ID 與本機路徑', () => {
    const models = [
      makeModel({ id: 'ready', status: 'installed' }),
      makeModel({ id: 'missing', default_bytes: 4_400_000_000 }),
    ];
    const status = (value: string, exists = false, list: HubModel[] | null = models) =>
      modelPathStatus(value, exists, list, (key, params) => translate('zh-TW', key, params));

    expect(status(' ')).toEqual({ tone: 'warn', text: '尚未指定' });
    expect(status('ready')).toEqual({ tone: 'ok', text: '官方模型 · 已安裝' });
    expect(status('missing')).toEqual({
      tone: 'warn',
      text: '官方模型 · 尚未安裝（4.4 GB）',
      installable: true,
    });
    expect(status('typo')).toEqual({ tone: 'error', text: '模型庫沒有這個模型' });
    // 清單還沒讀到時，不能說它已安裝或不存在
    expect(status('ready', false, null)).toEqual({ tone: 'info', text: '官方模型' });
    expect(status('D:\\Models\\A', true)).toEqual({ tone: 'ok', text: '路徑存在' });
    expect(status('D:\\Models\\A')).toEqual({ tone: 'error', text: '路徑不存在' });
    expect(status('my-models', true)).toEqual({ tone: 'ok', text: '路徑存在' });
  });
});
