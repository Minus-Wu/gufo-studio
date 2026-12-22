import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import type { GufoServerConfig } from '../../types';
import { buildCliPreview } from '../../utils/modelProfiles';
import { buildEngineCliPreview } from '../cliPreview';
import { ENGINES, SIDECAR_ROLES } from '../registry';

const config = (patch: Partial<GufoServerConfig>): GufoServerConfig => ({
  ...INITIAL_CONFIG,
  gufo_path: 'gufo.exe',
  ...patch,
});

describe('buildEngineCliPreview', () => {
  it.each(SIDECAR_ROLES)('%s 使用本機位址與自己的埠號，額外參數逐一分開', (role) => {
    const { configField, serveCommand } = ENGINES[role];
    const server = { ...INITIAL_CONFIG[configField], extra_args: '--log-level debug --tag "a b"' };
    const command = buildEngineCliPreview(config({ [configField]: server }), role);
    expect(command).toContain(
      `gufo.exe serve ${serveCommand} --host 127.0.0.1 --port ${server.port} `,
    );
    expect(command).toMatch(/ --log-level debug --tag "a b"$/);
  });

  it('生圖：帶入 LoRA 與步數，步數小於 2 時不帶入', () => {
    const image_server = {
      ...INITIAL_CONFIG.image_server,
      model_path: 'D:\\Models\\Custom Diffusers\\MyModel',
      served_model_name: 'My-Custom-Image',
      steps_default: 24,
      loras: 'style=D:\\LoRAs\\my style.safetensors',
      lora_defaults: 'style:0.75',
    };
    const command = buildEngineCliPreview(config({ image_server }), 'image');
    expect(command).toContain('--model "D:\\Models\\Custom Diffusers\\MyModel"');
    expect(command).toContain('--served-model-name My-Custom-Image');
    expect(command).toContain('--steps-default 24');
    expect(command).toContain('--lora "style=D:\\LoRAs\\my style.safetensors"');
    expect(command).toContain('--lora-default style:0.75');

    const noSteps = config({ image_server: { ...image_server, steps_default: 0 } });
    expect(buildEngineCliPreview(noSteps, 'image')).not.toContain('--steps-default');
  });

  it('語音：帶入 NPU 與參考聲線', () => {
    const cfg = config({
      asr_server: { ...INITIAL_CONFIG.asr_server, npu: true },
      tts_server: {
        ...INITIAL_CONFIG.tts_server,
        mmproj_path: 'D:\\mmproj.gguf',
        voices: 'narrator=voices/ref.wav',
        voice_langs: 'narrator=zh',
      },
    });
    expect(buildEngineCliPreview(cfg, 'asr')).toContain('--npu');
    const tts = buildEngineCliPreview(cfg, 'tts');
    expect(tts).toContain('--mmproj D:\\mmproj.gguf');
    expect(tts).toContain('--voice narrator=voices/ref.wav');
    expect(tts).toContain('--voice-lang narrator=zh');
  });

  it('音樂：帶入解碼器、工作目錄與保留時間', () => {
    const music_server = { ...INITIAL_CONFIG.music_server, vae_path: 'D:\\Models\\YuE2-Vae' };
    const command = buildEngineCliPreview(config({ music_server }), 'music');
    expect(command).toContain('--model yue2-3b');
    expect(command).toContain('--vae-model D:\\Models\\YuE2-Vae');
    expect(command).toContain('--root gufo-media-jobs');
    expect(command).toContain('--ttl 3600');
  });

  it('自訂模型庫位置與含空白的執行檔路徑可直接在 PowerShell 執行', () => {
    const cfg = config({ gufo_path: 'C:\\my apps\\gufo.exe', model_store_dir: "D:\\AI's models" });
    const prefix = "$env:GUFO_MODELS_DIR='D:\\AI''s models'; & \"C:\\my apps\\gufo.exe\" serve ";
    expect(buildEngineCliPreview(cfg, 'asr').startsWith(prefix)).toBe(true);
    expect(buildCliPreview(cfg).startsWith(prefix)).toBe(true);
    expect(buildEngineCliPreview(config({}), 'asr')).not.toContain('GUFO_MODELS_DIR');
  });
});
