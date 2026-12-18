import { describe, expect, it } from 'vitest';
import { INITIAL_CONFIG } from '../../store/useStudioStore';
import {
  buildAsrSidecarCliPreview,
  buildTtsSidecarCliPreview,
  downsampleTo16kMono,
  encodePcm16Wav,
  parseKeyValueLines,
  stripMarkdownForTts,
} from '../audioHelpers';

describe('audioHelpers', () => {
  it('encodes 16-bit mono PCM WAV with valid RIFF/WAVE headers', async () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodePcm16Wav(samples, 16000);
    expect(wav.type).toBe('audio/wav');
    expect(wav.size).toBe(44 + samples.length * 2);

    const bytes = new Uint8Array(await wav.arrayBuffer());
    const header = String.fromCharCode(...bytes.slice(0, 4), ...bytes.slice(8, 12));
    expect(header).toBe('RIFFWAVE');
  });

  it('downsamples multi-channel audio buffer to 16kHz mono', () => {
    const fakeBuffer = {
      numberOfChannels: 2,
      sampleRate: 48000,
      length: 480,
      getChannelData: (ch: number) => {
        const arr = new Float32Array(480);
        arr.fill(ch === 0 ? 0.6 : 0.2);
        return arr;
      },
    } as unknown as AudioBuffer;

    const mono16k = downsampleTo16kMono(fakeBuffer);
    expect(mono16k.length).toBe(160);
    expect(mono16k[0]).toBeCloseTo(0.4, 4);
  });

  it('strips think blocks, code blocks, links, and markdown for TTS', () => {
    const raw = `<think>internal thought</think>
### 標題一
這是 **粗體** 與 [官方文件](https://example.com)。
\`\`\`ts
console.log('hi');
\`\`\`
詳情請看 https://example.org/docs 囉！`;
    const cleaned = stripMarkdownForTts(raw);
    expect(cleaned).not.toContain('internal thought');
    expect(cleaned).not.toContain('console.log');
    expect(cleaned).toContain('標題一');
    expect(cleaned).toContain('粗體');
    expect(cleaned).toContain('官方文件');
    expect(cleaned).toContain('程式碼區塊略過');
    expect(cleaned).toContain('連結');
  });

  it('parses KEY=VALUE lines and skips comments/blank lines', () => {
    const parsed = parseKeyValueLines('# note\n\nnarrator = voices/ref.wav\nbadline\nlead=hello = world');
    expect(parsed).toEqual([
      { name: 'narrator', value: 'voices/ref.wav' },
      { name: 'lead', value: 'hello = world' },
    ]);
  });

  it('builds CLI previews for both ASR and TTS sidecars', () => {
    const cfg = {
      ...INITIAL_CONFIG,
      api_key: 'sk-test',
      https_enabled: true,
      asr_server: {
        ...INITIAL_CONFIG.asr_server,
        npu: true,
      },
      tts_server: {
        ...INITIAL_CONFIG.tts_server,
        voices: 'narrator=voices/ref.wav',
        voice_langs: 'narrator=zh',
      },
    };
    const asrCmd = buildAsrSidecarCliPreview(cfg);
    expect(asrCmd).toContain('serve asr --host 127.0.0.1 --port 12227');
    expect(asrCmd).toContain('--npu');

    const ttsCmd = buildTtsSidecarCliPreview(cfg);
    expect(ttsCmd).toContain('serve tts --host 127.0.0.1 --port 12228');
    expect(ttsCmd).toContain('--voice narrator=voices/ref.wav');
    expect(ttsCmd).toContain('--voice-lang narrator=zh');
  });
});
