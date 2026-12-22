import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import type { GufoServerConfig, ModelProfile } from '../../types';
import { applyProfileToConfig, toProfileSnapshot } from '../modelProfiles';
import {
  configPageOf,
  diffFields,
  dirtyConfigPages,
  isSameValue,
  omitFields,
  pickPageFields,
  settleDraft,
} from '../configDraft';

describe('configDraft', () => {
  it('compares values regardless of key order and missing fields', () => {
    expect(isSameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(isSameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(isSameValue({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(isSameValue([], {})).toBe(false);
    expect(isSameValue(null, {})).toBe(false);
  });

  it('keeps only the fields that differ from the saved settings', () => {
    const image_server = { ...INITIAL_CONFIG.image_server, port: 9 };
    expect(diffFields(INITIAL_CONFIG, { ...INITIAL_CONFIG, port: 1, image_server })).toEqual({
      port: 1,
      image_server,
    });
    expect(diffFields(INITIAL_CONFIG, structuredClone(INITIAL_CONFIG))).toEqual({});
  });

  it('settles submitted fields, including values adjusted by the backend', () => {
    const submitted = { a: 999, b: 1, c: 1 };
    const saved = { a: 100, b: 1, c: 1 };
    // a：後端已修正；b：儲存期間又被改成 2；c：與新設定相同
    expect(settleDraft({ a: 999, b: 2, c: 1 }, submitted, saved)).toEqual({ b: 2 });
  });

  it('omits the given fields', () => {
    expect(omitFields<{ a: number; b: number }>({ a: 1, b: 2 }, ['a'])).toEqual({ b: 2 });
  });

  it('assigns every config field to exactly one page', () => {
    const pages = [
      'model',
      'image_engine',
      'rerank_engine',
      'embedding_engine',
      'audio_engine',
      'music_engine',
      'model_hub',
      'server',
      'preferences',
    ] as const;
    const merged = Object.assign({}, ...pages.map((p) => pickPageFields(p, INITIAL_CONFIG)));
    const total = pages.reduce((n, p) => n + Object.keys(pickPageFields(p, INITIAL_CONFIG)).length, 0);
    expect(merged).toEqual(INITIAL_CONFIG);
    expect(total).toBe(Object.keys(INITIAL_CONFIG).length);
    expect(configPageOf('model_path')).toBe('model');
    expect(configPageOf('api_key')).toBe('server');
  });

  it('treats every field changed by a model profile as part of the chat engine page', () => {
    // 切換設定檔只會寫入對話引擎頁的欄位；歸到其他頁的欄位會被略過
    const base = toProfileSnapshot('p1', 'P', INITIAL_CONFIG);
    const profile = Object.fromEntries(
      Object.entries(base).map(([key, value]) => [
        key,
        typeof value === 'number' ? value + 1 : `${value}-changed`,
      ]),
    ) as unknown as ModelProfile;
    const changed = Object.keys(
      diffFields(INITIAL_CONFIG, applyProfileToConfig(INITIAL_CONFIG, profile)),
    ) as Array<keyof GufoServerConfig>;

    // 設定檔除了 id 與 name，其餘欄位都要套用；另含 active_profile_id 與 model_profiles
    expect(changed).toHaveLength(Object.keys(base).length);
    expect(changed.filter((key) => configPageOf(key) !== 'model')).toEqual([]);
  });

  it('lists the pages that have unsaved fields', () => {
    expect([...dirtyConfigPages({ port: 1, tts_server: INITIAL_CONFIG.tts_server })]).toEqual([
      'server',
      'audio_engine',
    ]);
  });
});
