import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import { buildImageSidecarCliPreview } from '../ImageEngineConfigView';

describe('buildImageSidecarCliPreview', () => {
  it('includes --steps-default when configured >= 2 and splits extra_args', () => {
    const cli = buildImageSidecarCliPreview({
      ...INITIAL_CONFIG,
      image_server: {
        ...INITIAL_CONFIG.image_server,
        model_family: 'custom-image',
        model_path: 'D:\\Models\\Custom Diffusers\\MyModel',
        served_model_name: 'My-Custom-Image',
        steps_default: 24,
        loras: 'style=D:\\LoRAs\\my style.safetensors',
        lora_defaults: 'style:0.75',
        extra_args: '--log-level debug --max-connections 4',
      },
    });

    expect(cli).toContain('serve image');
    expect(cli).toContain('--model "D:\\Models\\Custom Diffusers\\MyModel"');
    expect(cli).toContain('--served-model-name My-Custom-Image');
    expect(cli).toContain('--steps-default 24');
    expect(cli).toContain('--lora "style=D:\\LoRAs\\my style.safetensors"');
    expect(cli).toContain('--lora-default style:0.75');
    expect(cli).toContain('--log-level debug --max-connections 4');
  });

  it('omits --steps-default when set to 0', () => {
    const cli = buildImageSidecarCliPreview({
      ...INITIAL_CONFIG,
      image_server: {
        ...INITIAL_CONFIG.image_server,
        steps_default: 0,
      },
    });
    expect(cli).not.toContain('--steps-default');
  });
});
