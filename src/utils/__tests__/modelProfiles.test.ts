import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import {
  applyProfileToConfig,
  buildCliPreview,
  LLM_FAMILY_CARDS,
  QWEN4_CONTEXT_OPTIONS,
  splitCliArgsPreview,
  toProfileSnapshot,
  upsertFamilySnapshot,
} from '../modelProfiles';

describe('modelProfiles', () => {
  it('splits quoted CLI arguments preserving spaces in Windows paths', () => {
    expect(
      splitCliArgsPreview('--flag "D:\\Models\\My Model\\ext.dll" --mode \'fast\' --n=2')
    ).toEqual(['--flag', 'D:\\Models\\My Model\\ext.dll', '--mode', 'fast', '--n=2']);
  });

  it('builds LLM CLI preview with loopback lock and auto YaRN rules', () => {
    const secured = buildCliPreview({
      ...INITIAL_CONFIG,
      api_key: 'sk-gufo-123',
      https_enabled: true,
      host: '0.0.0.0',
      context: 409600,
    });
    expect(secured).toContain('--host 127.0.0.1');
    expect(secured).toContain('--enable-yarn');
    expect(secured).toContain('--speculative mtp');

    const qwen4 = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen4-35b-a3b',
      mtp_path: '',
      context: 409600,
    });
    expect(qwen4).toContain('--host 127.0.0.1');
    expect(qwen4).not.toContain('--enable-yarn');
    expect(qwen4).toContain('--speculative mtp');
    expect(qwen4).not.toContain('--mtp-model');

    const qwen4ContextValues = QWEN4_CONTEXT_OPTIONS.map((opt) => opt.value);
    expect(qwen4ContextValues).toContain(524288);
    expect(qwen4ContextValues).toContain(1048576);

    const qwen4_1m_mtp = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen4-35b-a3b',
      context: 1048576,
      mtp_path: 'D:\\Models\\mtp-Qwen4-35B-A3B-Q8_0.gguf',
      speculative: 'mtp',
    });
    expect(qwen4_1m_mtp).toContain('--context 1048576');
    expect(qwen4_1m_mtp).not.toContain('--enable-yarn');
    expect(qwen4_1m_mtp).toContain('--speculative mtp --mtp-model D:\\Models\\mtp-Qwen4-35B-A3B-Q8_0.gguf');

    const qwen4_dflash2 = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen4-35b-a3b',
      context: 524288,
      dflash_path: 'D:\\Models\\Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf',
      speculative: 'dflash2',
    });
    expect(qwen4_dflash2).toContain('--context 524288');
    expect(qwen4_dflash2).not.toContain('--enable-yarn');
    expect(qwen4_dflash2).toContain('--speculative dflash2 --dflash-model D:\\Models\\Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf');
  });

  it('Qwythos 使用套件內建的 MTP，不自動附加 YaRN', () => {
    const preview = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwythos-9b',
      model_path: 'D:\\Models\\Loom\\Qwythos-9B-abliterated-Q8_0',
      mtp_path: '',
      vision_path: '',
      speculative: 'mtp',
      context: 409600,
    });
    expect(preview).toContain('--model D:\\Models\\Loom\\Qwythos-9B-abliterated-Q8_0');
    expect(preview).toContain('--speculative mtp');
    expect(preview).not.toContain('--mtp-model');
    expect(preview).not.toContain('--mmproj');
    expect(preview).not.toContain('--enable-yarn');
  });

  it('builds Image CLI preview with LoRAs', () => {
    const imgCmd = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen-image-2.1-turbo',
      model_path: 'qwen-image-2.1-turbo',
      served_model_name: 'Qwen-Image-2.1-Turbo',
      image_loras: 'style=D:\\Loras\\style.safetensors',
      image_lora_defaults: 'style:0.8',
    });
    expect(imgCmd).toContain('serve image');
    expect(imgCmd).toContain('--lora style=D:\\Loras\\style.safetensors');
    expect(imgCmd).toContain('--lora-default style:0.8');
  });

  it('upserts per-family snapshots without duplicating', () => {
    const once = upsertFamilySnapshot({
      ...INITIAL_CONFIG,
      model_family: 'qwen4-35b-a3b',
      context: 65536,
    });
    expect(once.model_profiles.some((p) => p.id === '__family_qwen4-35b-a3b')).toBe(true);

    const twice = upsertFamilySnapshot({
      ...once,
      context: 131072,
    });
    const matches = twice.model_profiles.filter((p) => p.id === '__family_qwen4-35b-a3b');
    expect(matches).toHaveLength(1);
    expect(matches[0].context).toBe(131072);
  });

  it('builds DFlash2, Qwen3.8-27B, and DeepSeek V4 Flash CLI previews cleanly', () => {
    const qwen27File = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen3.8-27b',
      model_path: 'D:\\Models\\Qwen3.8-27B.gguf',
      dflash_path: 'D:\\Models\\dflash2.gguf',
      speculative: 'dflash2',
      context: 409600,
      yarn_mode: 'auto',
    });
    expect(qwen27File).toContain('--speculative dflash2 --dflash-model D:\\Models\\dflash2.gguf');
    expect(qwen27File).not.toContain('--enable-yarn');

    const qwen27Managed = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'qwen3.8-27b',
      model_path: 'qwen27-q4',
      dflash_path: '',
      speculative: 'dflash2',
    });
    expect(qwen27Managed).toContain('--speculative dflash2');
    expect(qwen27Managed).not.toContain('--dflash-model');

    const deepseek = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'deepseek-v4-flash',
      model_path: 'deepseek4',
      dspark_path: '',
      speculative: 'dspark',
      context: 409600,
    });
    expect(deepseek).toContain('--speculative dspark');
    expect(deepseek).not.toContain('--dspark-model');
    expect(deepseek).not.toContain('--enable-yarn');
  });

  it('applies ModelProfile onto GufoServerConfig preserving family snapshot', () => {
    const profile = toProfileSnapshot('p1', 'DeepSeek Local', {
      ...INITIAL_CONFIG,
      model_family: 'deepseek-v4-flash',
      model_path: 'deepseek4',
      served_model_name: 'deepseek4',
      dflash_path: 'D:\\Models\\df.gguf',
      speculative: 'dspark',
      temperature: 0.6,
    });
    const next = applyProfileToConfig(INITIAL_CONFIG, profile);
    expect(next.active_profile_id).toBe('p1');
    expect(next.model_family).toBe('deepseek-v4-flash');
    expect(next.model_path).toBe('deepseek4');
    expect(next.dflash_path).toBe('D:\\Models\\df.gguf');
    expect(next.temperature).toBe(0.6);
    expect(next.model_profiles.some((p) => p.id === '__family_qwen3.8-flash-next')).toBe(true);
  });

  it('excludes Qwen-Image families from LLM_FAMILY_CARDS', () => {
    const ids = LLM_FAMILY_CARDS.map((card) => card.id);
    expect(ids).toEqual([
      'qwen3.8-flash-next',
      'inkling-2-mini',
      'qwen4-35b-a3b',
      'deepseek-v4-flash',
      'qwen3.8-27b',
      'nemochonk-nano-95b-a7b',
      'qwythos-9b',
      'custom',
    ]);
    expect(ids).not.toContain('qwen-image-2.1');
    expect(ids).not.toContain('qwen-image-2.1-turbo');
  });

  it('builds NemoChonk Nano and explicit speculative off CLI previews', () => {
    const nemo = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'nemochonk-nano-95b-a7b',
      model_path: 'nemochonk-nano-95b-a7b-q4',
      mtp_path: '',
      speculative: 'mtp',
      context: 1048576,
      yarn_mode: 'auto',
    });
    expect(nemo).toContain('--speculative mtp');
    expect(nemo).not.toContain('--mtp-model');
    expect(nemo).not.toContain('--enable-yarn');

    const off = buildCliPreview({
      ...INITIAL_CONFIG,
      model_family: 'nemochonk-nano-95b-a7b',
      model_path: 'nemochonk-nano-95b-a7b-q4',
      speculative: 'off',
    });
    expect(off).toContain('--speculative off');
  });
});
