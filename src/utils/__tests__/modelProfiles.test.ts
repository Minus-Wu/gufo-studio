import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import {
  buildCliPreview,
  splitCliArgsPreview,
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
    expect(qwen4).toContain('--host 0.0.0.0');
    expect(qwen4).not.toContain('--enable-yarn');
    expect(qwen4).toContain('--speculative mtp');
    expect(qwen4).not.toContain('--mtp-model');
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
});
