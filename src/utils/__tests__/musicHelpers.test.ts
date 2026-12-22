import { describe, expect, it } from 'vitest';
import {
  buildMusicRequestBody,
  generateMusicJobId,
  isTerminalStatus,
  musicPhaseLabel,
  parseMusicJob,
} from '../musicHelpers';

describe('musicHelpers', () => {
  it('generates 24-char lowercase hex job ids', () => {
    const id = generateMusicJobId();
    expect(id).toMatch(/^[0-9a-f]{24}$/);
  });

  it('builds minimal valid request bodies omitting empty or default fields', () => {
    const body = buildMusicRequestBody('yue2-3b', {
      prompt: '  English, warm piano pop, 88 BPM  ',
      lyrics: '  [Verse]\nHello  ',
      instrumental: false,
      duration: null,
      planning: 'full',
      steps: null,
      guidance: null,
      seed: null,
      score: '',
      planOnly: false,
    });
    expect(body).toEqual({
      model: 'yue2-3b',
      prompt: 'English, warm piano pop, 88 BPM',
      lyrics: '[Verse]\nHello',
    });

    const instrumental = buildMusicRequestBody('yue2-3b', {
      prompt: 'Ambient synth pad',
      lyrics: '[Verse]\nshould be ignored',
      instrumental: true,
      duration: 999,
      planning: 'off',
      steps: 16.4,
      guidance: 1.01,
      seed: 42.9,
      score: 'X:1\nT:Test',
      planOnly: true,
    });
    expect(instrumental).toEqual({
      model: 'yue2-3b',
      prompt: 'Ambient synth pad',
      duration: 360,
      steps: 16,
      guidance: 1.01,
      seed: 42,
      score: 'X:1\nT:Test',
      plan_only: true,
      gufo: { planning: 'off' },
    });
  });

  it('parses job objects defensively and checks terminal status', () => {
    const parsed = parseMusicJob({
      id: 'audio_abc123',
      status: 'in_progress',
      progress: 42.5,
      seed: 831001,
      gufo: {
        phase: 'acoustic',
        completed: 14,
        total: 32,
        finish: 'truncated',
      },
    });
    expect(parsed).toEqual({
      id: 'audio_abc123',
      status: 'in_progress',
      progress: 42.5,
      phase: 'acoustic',
      completed: 14,
      total: 32,
      finish: 'truncated',
      seed: 831001,
      errorMessage: null,
    });
    expect(isTerminalStatus('in_progress')).toBe(false);
    expect(isTerminalStatus('queued')).toBe(false);
    expect(isTerminalStatus('completed')).toBe(true);
    expect(isTerminalStatus('failed')).toBe(true);
    expect(isTerminalStatus('cancelled')).toBe(true);

    const failed = parseMusicJob({
      id: 'audio_err',
      status: 'failed',
      error: { message: 'out of memory' },
    });
    expect(failed.errorMessage).toBe('out of memory');

    const failedStr = parseMusicJob({ status: 'failed', error: 'cancelled by user' });
    expect(failedStr.errorMessage).toBe('cancelled by user');
  });

  it('formats phase labels for zh-TW and en', () => {
    expect(musicPhaseLabel('plan', 'zh-TW')).toBe('譜寫樂譜');
    expect(musicPhaseLabel('semantic', 'zh-TW')).toBe('語意 tokens');
    expect(musicPhaseLabel('acoustic', 'zh-TW')).toBe('聲學生成');
    expect(musicPhaseLabel('decode', 'zh-TW')).toBe('解碼音訊');
    expect(musicPhaseLabel('acoustic', 'en')).toBe('Acoustic synthesis');
  });
});
