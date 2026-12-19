import { GufoServerConfig } from '../types';
import { Locale } from './i18n';
import { engineHttpBindHost, quoteCliArg } from './modelHelpers';

export type MusicPlanningMode = 'full' | 'melody' | 'off';

export type MusicJobStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface MusicRequestForm {
  prompt: string;
  lyrics: string;
  instrumental: boolean;
  duration?: number | null;
  planning: MusicPlanningMode;
  steps?: number | null;
  guidance?: number | null;
  seed?: number | null;
  score?: string | null;
  planOnly?: boolean;
}

export interface ParsedMusicJob {
  id: string;
  status: MusicJobStatus;
  progress: number;
  phase: string;
  completed: number;
  total: number;
  finish: string | null;
  seed: number | null;
  errorMessage: string | null;
}

export const LYRICS_SECTION_TAGS = [
  '[Intro]',
  '[Verse]',
  '[Pre-Chorus]',
  '[Chorus]',
  '[Bridge]',
  '[Outro]',
] as const;

export const MAX_MUSIC_DURATION_SECS = 360;

/**
 * 產生符合 Gufo `X-Gufo-Job-ID` 規範的 24 位小寫十六進位字串。
 */
export function generateMusicJobId(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 組裝送往 `POST /v1/audio/music` 的請求主體。
 * Gufo 對未宣告或空值的欄位會回 400，因此只納入使用者實際指定的有效欄位。
 */
export function buildMusicRequestBody(
  model: string,
  form: MusicRequestForm
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: model.trim() || 'yue2-3b',
  };

  const prompt = form.prompt.trim();
  if (prompt) {
    body.prompt = prompt;
  }

  if (!form.instrumental) {
    const lyrics = form.lyrics.trim();
    if (lyrics) {
      body.lyrics = lyrics;
    }
  }

  if (typeof form.duration === 'number' && Number.isFinite(form.duration) && form.duration > 0) {
    body.duration = Math.min(MAX_MUSIC_DURATION_SECS, form.duration);
  }

  if (typeof form.steps === 'number' && Number.isFinite(form.steps) && form.steps > 0) {
    body.steps = Math.round(form.steps);
  }

  if (typeof form.guidance === 'number' && Number.isFinite(form.guidance)) {
    body.guidance = form.guidance;
  }

  if (typeof form.seed === 'number' && Number.isFinite(form.seed)) {
    body.seed = Math.trunc(form.seed);
  }

  const score = (form.score ?? '').trim();
  if (score) {
    body.score = score;
  }

  if (form.planOnly) {
    body.plan_only = true;
  }

  if (form.planning !== 'full') {
    body.gufo = { planning: form.planning };
  }

  return body;
}

/**
 * 安全解析 Gufo media job JSON 回應，容忍缺少欄位或不同錯誤格式。
 */
export function parseMusicJob(raw: unknown): ParsedMusicJob {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const gufo =
    obj.gufo && typeof obj.gufo === 'object' ? (obj.gufo as Record<string, unknown>) : {};

  const statusRaw = typeof obj.status === 'string' ? obj.status : 'queued';
  const status: MusicJobStatus =
    statusRaw === 'queued' ||
    statusRaw === 'in_progress' ||
    statusRaw === 'completed' ||
    statusRaw === 'failed' ||
    statusRaw === 'cancelled'
      ? statusRaw
      : 'queued';

  const progressRaw = typeof obj.progress === 'number' && Number.isFinite(obj.progress) ? obj.progress : 0;
  const completedRaw =
    typeof gufo.completed === 'number' && Number.isFinite(gufo.completed) ? gufo.completed : 0;
  const totalRaw = typeof gufo.total === 'number' && Number.isFinite(gufo.total) ? gufo.total : 0;

  let errorMessage: string | null = null;
  if (typeof obj.error === 'string' && obj.error.trim()) {
    errorMessage = obj.error.trim();
  } else if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>;
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      errorMessage = errObj.message.trim();
    }
  }

  return {
    id: typeof obj.id === 'string' ? obj.id : '',
    status,
    progress: Math.max(0, Math.min(100, progressRaw)),
    phase: typeof gufo.phase === 'string' ? gufo.phase : '',
    completed: Math.max(0, completedRaw),
    total: Math.max(0, totalRaw),
    finish: typeof gufo.finish === 'string' && gufo.finish.trim() ? gufo.finish.trim() : null,
    seed: typeof obj.seed === 'number' && Number.isFinite(obj.seed) ? obj.seed : null,
    errorMessage,
  };
}

export function isTerminalStatus(status: MusicJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function musicPhaseLabel(phase: string, locale: Locale): string {
  const normalized = phase.trim().toLowerCase();
  if (locale === 'en') {
    switch (normalized) {
      case 'plan':
        return 'Planning score';
      case 'semantic':
        return 'Semantic tokens';
      case 'acoustic':
        return 'Acoustic synthesis';
      case 'decode':
        return 'Decoding audio';
      default:
        return normalized || 'Queued';
    }
  }
  switch (normalized) {
    case 'plan':
      return '譜寫樂譜';
    case 'semantic':
      return '語意 tokens';
    case 'acoustic':
      return '聲學生成';
    case 'decode':
      return '解碼音訊';
    default:
      return normalized || '排隊中';
  }
}

export function buildMusicSidecarCliPreview(form: GufoServerConfig): string {
  const music = form.music_server;
  const bindHost = engineHttpBindHost(form.host, form.api_key, form.https_enabled);
  const args: string[] = [
    form.gufo_path || 'gufo.exe',
    'serve',
    'audio-generation',
    '--host',
    bindHost,
    '--port',
    String(music.port || 12229),
    '--max-request-bytes',
    String(music.max_request_bytes || 16777216),
    '--model',
    music.model_path || 'yue2-3b',
    '--served-model-name',
    music.served_model_name || 'yue2-3b',
  ];
  if (music.vae_path?.trim()) {
    args.push('--vae-model', music.vae_path.trim());
  }
  args.push('--root', music.job_root?.trim() || 'gufo-media-jobs');
  if (music.job_ttl_secs > 0) {
    args.push('--ttl', String(music.job_ttl_secs));
  }
  if (music.extra_args?.trim()) {
    args.push(music.extra_args.trim());
  }
  return args.map(quoteCliArg).join(' ');
}
