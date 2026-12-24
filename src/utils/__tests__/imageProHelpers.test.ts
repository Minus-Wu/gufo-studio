import { describe, expect, it } from 'vitest';
import {
  applyNegativeStylePreset,
  applyStylePreset,
  formatPngInfoSummary,
  generateRandomSeed,
  IMAGE_NEGATIVE_STYLE_PRESETS,
  IMAGE_STYLE_PRESETS,
  parseBatchQueuePrompts,
  resolveBatchSeeds,
} from '../imageProHelpers';

describe('imageProHelpers', () => {
  it('generateRandomSeed produces positive 32-bit integer', () => {
    for (let i = 0; i < 20; i++) {
      const s = generateRandomSeed();
      expect(Number.isInteger(s)).toBe(true);
      expect(s).toBeGreaterThanOrEqual(1);
      expect(s).toBeLessThanOrEqual(2_147_483_647);
    }
  });

  it('applyStylePreset appends style once without duplication', () => {
    const preset = IMAGE_STYLE_PRESETS[0];
    const first = applyStylePreset('a cat on a roof', '', preset);
    expect(first.prompt).toContain('a cat on a roof');
    expect(first.prompt).toContain(preset.promptSuffix);
    expect(first.negativePrompt).toBe(preset.negativeSuffix);

    const second = applyStylePreset(first.prompt, first.negativePrompt, preset);
    expect(second.prompt).toBe(first.prompt);
    expect(second.negativePrompt).toBe(first.negativePrompt);
  });

  it('applyNegativeStylePreset appends negative terms once without duplication', () => {
    const preset = IMAGE_NEGATIVE_STYLE_PRESETS[0];
    const fromEmpty = applyNegativeStylePreset('', preset);
    expect(fromEmpty).toBe(preset.suffix);

    const appended = applyNegativeStylePreset('watermark', preset);
    expect(appended).toBe(`watermark, ${preset.suffix}`);

    const duplicate = applyNegativeStylePreset(appended, preset);
    expect(duplicate).toBe(appended);
  });

  it('parseBatchQueuePrompts filters blank lines cleanly', () => {
    const list = parseBatchQueuePrompts('  sunset castle \n\n  \ncyberpunk alley\r\nforest cabin');
    expect(list).toEqual(['sunset castle', 'cyberpunk alley', 'forest cabin']);
  });

  it('resolveBatchSeeds computes per-image incremental seeds', () => {
    const locked = resolveBatchSeeds('4200', true, 4);
    expect(locked.baseSeed).toBe(4200);
    expect(locked.seeds).toEqual([4200, 4201, 4202, 4203]);

    const auto = resolveBatchSeeds('', false, 3);
    expect(auto.seeds.length).toBe(3);
    expect(auto.seeds[1]).toBe(auto.baseSeed + 1);
    expect(auto.seeds[2]).toBe(auto.baseSeed + 2);
  });

  it('formatPngInfoSummary prints key generation parameters', () => {
    const text = formatPngInfoSummary({
      prompt: 'test',
      negativePrompt: '',
      modelName: 'Qwen-Image-2.1',
      mode: 'generate',
      size: '1344x768',
      steps: 40,
      seed: 999,
      guidanceScale: 2.5,
      strength: 1,
      background: 'auto',
      loras: [{ name: 'detail', scale: 0.8 }],
    });
    expect(text).toContain('Qwen-Image-2.1');
    expect(text).toContain('Seed：999');
    expect(text).toContain('CFG：2.5');
    expect(text).toContain('detail:0.8');
  });
});
