import { GufoServerConfig } from '../types';
import { engineHttpBindHost, quoteCliArg } from './modelHelpers';

const TARGET_ASR_SAMPLE_RATE = 16_000;

/**
 * 將單聲道 Float32 [-1, 1] 取樣資料編碼為標準 16-bit PCM WAV Blob。
 */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Blob {
  const safeRate = Math.max(8000, Math.min(192_000, Math.trunc(sampleRate || TARGET_ASR_SAMPLE_RATE)));
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // PCM linear quantization
  view.setUint16(22, 1, true); // Mono channel
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true); // ByteRate = SampleRate * NumChannels * BitsPerSample/8
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * 將任意聲道數與取樣率的 AudioBuffer 混音並線性重採樣至 16kHz 單聲道。
 */
export function downsampleTo16kMono(audioBuffer: AudioBuffer): Float32Array {
  const numChannels = Math.max(1, audioBuffer.numberOfChannels);
  const length = audioBuffer.length;
  const mono = new Float32Array(length);

  for (let ch = 0; ch < numChannels; ch++) {
    const channelData = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      mono[i] += channelData[i] / numChannels;
    }
  }

  const srcRate = audioBuffer.sampleRate;
  if (!srcRate || srcRate === TARGET_ASR_SAMPLE_RATE || length === 0) {
    return mono;
  }

  const ratio = srcRate / TARGET_ASR_SAMPLE_RATE;
  const targetLength = Math.max(1, Math.round(length / ratio));
  const out = new Float32Array(targetLength);

  for (let i = 0; i < targetLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    out[i] = mono[idx0] * (1 - frac) + mono[idx1] * frac;
  }
  return out;
}

/**
 * 將麥克風錄音得到的 Blob（常見為 WebM/Opus）解碼並轉存為 16kHz PCM WAV，
 * 以相容後端 ASR 推論端點；若瀏覽器環境無法解碼則回傳原 Blob。
 */
export async function convertAudioBlobToWav(blob: Blob): Promise<{ blob: Blob; filename: string }> {
  if (blob.type === 'audio/wav' || blob.type === 'audio/x-wav') {
    return { blob, filename: 'recording.wav' };
  }

  const AudioCtx =
    typeof window !== 'undefined'
      ? (window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!AudioCtx) {
    return { blob, filename: 'recording.webm' };
  }

  const ctx = new AudioCtx();
  try {
    const arrBuf = await blob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrBuf);
    const mono16k = downsampleTo16kMono(decoded);
    const wavBlob = encodePcm16Wav(mono16k, TARGET_ASR_SAMPLE_RATE);
    return { blob: wavBlob, filename: 'recording.wav' };
  } catch {
    return { blob, filename: 'recording.webm' };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 清理 AI 回覆中的思考鏈標籤、Markdown 語法與程式碼區塊，讓 TTS 朗讀自然流暢。
 */
export function stripMarkdownForTts(markdown: string): string {
  if (!markdown) return '';
  let text = markdown
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, '（程式碼區塊略過）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/\|/g, ' ')
    .replace(/https?:\/\/\S+/gi, '連結');

  text = text.replace(/\n{2,}/g, '。').replace(/\s+/g, ' ').trim();
  return text;
}

/**
 * 解析多行 `NAME=VALUE` 設定（忽略空白行與 `#` 註解）。
 */
export function parseKeyValueLines(raw: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name && value) {
      out.push({ name, value });
    }
  }
  return out;
}

export function buildAsrSidecarCliPreview(form: GufoServerConfig): string {
  const asr = form.asr_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'asr',
    '--host',
    bindHost,
    '--port',
    String(asr.port || 12227),
    '--max-request-bytes',
    String(asr.max_request_bytes || 67108864),
    '--model',
    asr.model_path || 'qwen3-asr',
    '--served-model-name',
    asr.served_model_name || 'Qwen3-ASR-1.7B',
  ];
  if (asr.mmproj_path?.trim()) {
    args.push('--mmproj', asr.mmproj_path.trim());
  }
  if (asr.context > 0) {
    args.push('--context', String(asr.context));
  }
  if (asr.npu) {
    args.push('--npu');
  }
  if (asr.extra_args?.trim()) {
    args.push(asr.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}

export function buildTtsSidecarCliPreview(form: GufoServerConfig): string {
  const tts = form.tts_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'tts',
    '--host',
    bindHost,
    '--port',
    String(tts.port || 12228),
    '--max-request-bytes',
    String(tts.max_request_bytes || 16777216),
    '--model',
    tts.model_path || 'qwen3-tts',
    '--served-model-name',
    tts.served_model_name || 'Qwen3-TTS-1.7B',
  ];
  if (tts.mmproj_path?.trim()) {
    args.push('--mmproj', tts.mmproj_path.trim());
  }
  if (tts.context > 0) {
    args.push('--context', String(tts.context));
  }
  for (const item of parseKeyValueLines(tts.voices || '')) {
    args.push('--voice', `${item.name}=${item.value}`);
  }
  for (const item of parseKeyValueLines(tts.voice_langs || '')) {
    args.push('--voice-lang', `${item.name}=${item.value}`);
  }
  for (const item of parseKeyValueLines(tts.voice_texts || '')) {
    args.push('--voice-text', `${item.name}=${item.value}`);
  }
  if (tts.npu) {
    args.push('--npu');
  }
  if (tts.extra_args?.trim()) {
    args.push(tts.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}
