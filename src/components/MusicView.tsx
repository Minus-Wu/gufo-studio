import React, { useEffect, useId, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  Dice5,
  Download,
  FileMusic,
  Loader2,
  Music,
  Play,
  Settings,
  Sparkles,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import { EngineStatus, ServerStatus } from '../types';
import {
  LYRICS_SECTION_TAGS,
  MAX_MUSIC_DURATION_SECS,
  MusicPlanningMode,
  ParsedMusicJob,
  buildMusicRequestBody,
  generateMusicJobId,
  isTerminalStatus,
  musicPhaseLabel,
  parseMusicJob,
} from '../utils/musicHelpers';
import { isSidecarStandby } from '../utils/idleSchedule';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useT } from '../utils/useI18n';
import { useStableCallback } from '../utils/useStableCallback';
import { useProjectItems, useProjectText } from './workspace/useProjectItems';
import { WorkspaceScope } from './workspace/workspaceTabs';
import { useEngine } from '../engines/useEngine';
import { useToast } from './ToastProvider';

interface MusicViewProps extends WorkspaceScope {
  status: ServerStatus;
}

interface MusicHistoryItem {
  id: string;
  projectId: string | null;
  prompt: string;
  audioUrl: string | null;
  score: string | null;
  elapsedMs: number;
  finish: string | null;
  seed: number | null;
  planOnly: boolean;
  createdAt: number;
}

const POLL_INTERVAL_MS = 1500;

export const MusicView: React.FC<MusicViewProps> = ({
  projectId = null,
  incognito = false,
  status,
}) => {
  /** 一般與無痕模式會同時掛載，欄位的 ID 不可重複。 */
  const fieldId = useId();
  const { t, locale } = useT();
  const engine = useEngine('music');
  const toast = useToast();
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const openConfigPage = useStudioStore((s) => s.openConfigPage);
  const wakeEngine = useStudioStore((s) => s.wakeEngine);

  const [prompt, setPrompt] = useState(
    'English, warm piano pop, expressive female voice, 88 BPM'
  );
  const [lyrics, setLyrics] = useState(
    '[Verse]\nNeon fades along the lane\nFootsteps keep the time of rain\n\n[Chorus]\nLet the day come into view'
  );
  const [instrumental, setInstrumental] = useState(false);
  const [durationText, setDurationText] = useState('');
  const [planning, setPlanning] = useState<MusicPlanningMode>('full');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [stepsText, setStepsText] = useState('');
  const [guidanceText, setGuidanceText] = useState('');
  const [seedText, setSeedText] = useState('');

  const [scoreEditor, setScoreEditor] = useProjectText(projectId);
  const [activeJob, setActiveJob] = useState<ParsedMusicJob | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [history, setHistory] = useState<MusicHistoryItem[]>([]);
  const visibleHistory = useProjectItems(history, projectId);

  const pollTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const activeEndpointRef = useRef<string>('');
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  const musicReady = engine.status.state === 'running';
  const musicCanRun = musicReady || (sidecarOnDemandWake && !engine.isStarting);
  const isBusy = isSubmitting || (activeJob !== null && !isTerminalStatus(activeJob.status));

  const stopTimers = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      window.clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  };

  const buildHeaders = (includeJson: boolean, jobIdHeader?: string): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (includeJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (status.api_key) {
      headers['Authorization'] = `Bearer ${status.api_key}`;
    }
    if (jobIdHeader) {
      headers['X-Gufo-Job-ID'] = jobIdHeader;
    }
    return headers;
  };

  const cancelRemoteJob = useStableCallback(async (endpoint: string, jobId: string) => {
    try {
      await fetch(`${endpoint}/audio/music/${jobId}`, {
        method: 'DELETE',
        headers: buildHeaders(false),
      });
    } catch {
      // DELETE 可能因 CORS preflight 失敗，仍照常結束本地輪詢狀態
    }
  });

  useEffect(() => {
    mountedRef.current = true;
    const urlSet = objectUrlsRef.current;
    return () => {
      mountedRef.current = false;
      stopTimers();
      // 離開無痕模式時不可讓工作在引擎中繼續
      if (activeJobIdRef.current) {
        void cancelRemoteJob(activeEndpointRef.current, activeJobIdRef.current);
        activeJobIdRef.current = null;
      }
      for (const u of urlSet) {
        URL.revokeObjectURL(u);
      }
      urlSet.clear();
    };
  }, [cancelRemoteJob]);

  const formatStateText = (st: EngineStatus) => {
    if (st.state === 'running') return t('audio.runningPort', { port: st.port });
    if (st.state === 'starting') return t('audio.stateStarting');
    if (st.state === 'error') return t('audio.stateError');
    if (isSidecarStandby(st)) return t('uma.standby');
    return t('audio.stateStopped');
  };

  const parseOptionalNumber = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  };

  const insertLyricsTag = (tag: string) => {
    setLyrics((prev) => {
      const trimmedEnd = prev.replace(/\s+$/, '');
      if (!trimmedEnd) return `${tag}\n`;
      return `${trimmedEnd}\n\n${tag}\n`;
    });
  };

  const handleRandomSeed = () => {
    setSeedText(String(Math.floor(Math.random() * 2_147_483_647)));
  };

  const finalizeCompletedJob = async (
    endpoint: string,
    job: ParsedMusicJob,
    meta: { promptLabel: string; planOnly: boolean; startedAt: number }
  ) => {
    let audioUrl: string | null = null;
    let scoreText: string | null = null;
    const headers = buildHeaders(false);

    if (!meta.planOnly) {
      const contentResp = await fetch(`${endpoint}/audio/music/${job.id}/content`, { headers });
      if (contentResp.ok) {
        const wavBlob = await contentResp.blob();
        if (wavBlob.size > 0) {
          audioUrl = URL.createObjectURL(wavBlob);
          objectUrlsRef.current.add(audioUrl);
        }
      }
    }

    try {
      const scoreResp = await fetch(`${endpoint}/audio/music/${job.id}/score`, { headers });
      if (scoreResp.ok) {
        scoreText = await scoreResp.text();
      }
    } catch {
      // 樂譜下載失敗不影響音訊播放
    }

    if (!mountedRef.current) {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
        objectUrlsRef.current.delete(audioUrl);
      }
      return;
    }

    if (meta.planOnly && scoreText) {
      setScoreEditor(scoreText, projectId);
    }

    const elapsedMs = Math.max(0, Math.round(performance.now() - meta.startedAt));
    const item: MusicHistoryItem = {
      id: job.id,
      projectId,
      prompt: meta.promptLabel,
      audioUrl,
      score: scoreText,
      elapsedMs,
      finish: job.finish,
      seed: job.seed,
      planOnly: meta.planOnly,
      createdAt: Date.now(),
    };
    setHistory((prev) => [item, ...prev.slice(0, 19)]);
    toast.success(
      meta.planOnly
        ? t('music.planCompletedToast')
        : t('music.songCompletedToast', { secs: (elapsedMs / 1000).toFixed(1) })
    );
  };

  const startMusicJob = async (opts: { planOnly: boolean; useScore: boolean }) => {
    if (!musicCanRun) {
      toast.error(t('music.engineNotRunning'));
      return;
    }
    if (isBusy) return;
    if (!opts.useScore && !prompt.trim()) {
      toast.error(t('music.promptRequired'));
      return;
    }
    if (opts.useScore && !scoreEditor.trim()) {
      toast.error(t('music.scoreRequired'));
      return;
    }

    stopTimers();
    if (incognito) useWorkspaceStore.getState().markIncognitoContent();
    setIsSubmitting(true);
    setElapsedSec(0);
    const startedAt = performance.now();

    try {
      let targetEndpoint = engine.status.endpoint;
      if (!musicReady && sidecarOnDemandWake) {
        toast.info(t('uma.wakingToast', { name: '音樂生成引擎 (YuE2)' }));
        targetEndpoint = (await wakeEngine('music')).endpoint;
      }

      const clientJobHex = generateMusicJobId();
      const body = buildMusicRequestBody(engine.status.served_model_name || 'yue2-3b', {
        prompt,
        lyrics,
        instrumental,
        duration: parseOptionalNumber(durationText),
        planning,
        steps: parseOptionalNumber(stepsText),
        guidance: parseOptionalNumber(guidanceText),
        seed: parseOptionalNumber(seedText),
        score: opts.useScore ? scoreEditor : '',
        planOnly: opts.planOnly,
      });

      if (!mountedRef.current) return;
      const resp = await fetch(`${targetEndpoint}/audio/music`, {
        method: 'POST',
        headers: buildHeaders(true, clientJobHex),
        body: JSON.stringify(body),
      });

      if (!resp.ok) {
        let errDetail = `HTTP ${resp.status}`;
        if (resp.status === 429) {
          errDetail = t('music.queueFull');
        } else {
          try {
            const raw = await resp.json();
            const parsedErr = parseMusicJob(raw);
            if (parsedErr.errorMessage) {
              errDetail = parsedErr.errorMessage;
            }
          } catch {
            // 維持 HTTP 狀態碼訊息
          }
        }
        toast.error(t('music.submitFailed', { error: errDetail }));
        return;
      }

      const job = parseMusicJob(await resp.json());
      if (!job.id) {
        toast.error(t('music.submitFailed', { error: 'Missing job id' }));
        return;
      }

      if (!mountedRef.current) {
        void cancelRemoteJob(targetEndpoint, job.id);
        return;
      }

      activeJobIdRef.current = job.id;
      activeEndpointRef.current = targetEndpoint;
      setActiveJob(job);
      setIsSubmitting(false);

      elapsedTimerRef.current = window.setInterval(() => {
        if (mountedRef.current) {
          setElapsedSec(Math.floor((performance.now() - startedAt) / 1000));
        }
      }, 500);

      const promptLabel =
        prompt.trim() || (opts.useScore ? t('music.fromScoreLabel') : job.id);

      const pollOnce = async () => {
        const currentId = activeJobIdRef.current;
        if (!currentId || !mountedRef.current) return;
        invoke('touch_sidecar_activity', { role: 'music' }).catch(() => {});
        try {
          const pollResp = await fetch(`${targetEndpoint}/audio/music/${currentId}`, {
            headers: buildHeaders(false),
          });
          if (!pollResp.ok) {
            return;
          }
          const updated = parseMusicJob(await pollResp.json());
          if (!mountedRef.current || activeJobIdRef.current !== currentId) return;
          setActiveJob(updated);

          if (isTerminalStatus(updated.status)) {
            stopTimers();
            activeJobIdRef.current = null;
            if (updated.status === 'completed') {
              await finalizeCompletedJob(targetEndpoint, updated, {
                promptLabel,
                planOnly: opts.planOnly,
                startedAt,
              });
            } else if (updated.status === 'failed') {
              toast.error(
                t('music.jobFailed', {
                  error: updated.errorMessage || 'Unknown error',
                })
              );
            } else if (updated.status === 'cancelled') {
              toast.info(t('music.jobCancelled'));
            }
          }
        } catch {
          // 單次輪詢網路抖動時保留 timer 待下次重試
        }
      };

      pollTimerRef.current = window.setInterval(() => {
        void pollOnce();
      }, POLL_INTERVAL_MS);
    } catch (err: unknown) {
      toast.error(
        t('music.submitFailed', {
          error: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelJob = async () => {
    const jobId = activeJobIdRef.current;
    const endpoint = activeEndpointRef.current || engine.status.endpoint;
    stopTimers();
    activeJobIdRef.current = null;
    if (jobId) await cancelRemoteJob(endpoint, jobId);
    setActiveJob((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
    toast.info(t('music.jobCancelled'));
  };

  const handleDownloadScore = (score: string, jobId: string) => {
    const blob = new Blob([score], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `yue2-${jobId}.abc`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleRemoveHistoryItem = (id: string) => {
    setHistory((prev) => {
      const target = prev.find((it) => it.id === id);
      if (target?.audioUrl) {
        URL.revokeObjectURL(target.audioUrl);
        objectUrlsRef.current.delete(target.audioUrl);
      }
      return prev.filter((it) => it.id !== id);
    });
  };

  return (
    <div className="audio-studio-container">
      {/* 音樂生成引擎狀態列 */}
      <div className={`image-status-banner ${musicReady ? 'ready' : ''}`}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              className={`status-dot ${isSidecarStandby(engine.status) ? 'standby' : engine.status.state}`}
            />
            <span>
              {t('music.engineLabel')}
              <strong>{formatStateText(engine.status)}</strong>
            </span>
          </span>
          {status.https_running && musicReady && (
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              · 統一 HTTPS :{status.https_port} (/v1/audio/music)
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {musicReady ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={engine.stop}
            >
              <Square size={11} />
              <span>{t('music.stopEngine')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-emerald"
              style={{ fontSize: 12, padding: '5px 10px' }}
              disabled={engine.isStarting || engine.status.state === 'starting'}
              onClick={engine.start}
            >
              <Play size={11} />
              <span>{engine.isStarting ? t('music.loadingEngine') : t('music.startEngine')}</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            onClick={() => openConfigPage('music_engine')}
          >
            <Settings size={12} />
            <span>{t('music.engineSettings')}</span>
          </button>
        </div>
      </div>

      {/* 主體雙欄工作區 */}
      <div className="audio-studio-grid">
        {/* 左欄：風格、歌詞與進階參數 */}
        <div className="config-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="card-title">
            <Music size={18} color="var(--text-purple)" />
            <span>{t('music.composeTitle')}</span>
          </div>

          <div className="form-group">
            <label htmlFor={`${fieldId}-prompt-input`}>{t('music.promptLabel')}</label>
            <textarea
              id={`${fieldId}-prompt-input`}
              className="form-input"
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="English, warm piano pop, expressive female voice, 88 BPM"
              style={{ resize: 'vertical' }}
            />
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 4 }}>
              {t('music.promptHint')}
            </div>
          </div>

          <div className="form-group">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <label htmlFor={`${fieldId}-lyrics-input`} style={{ marginBottom: 0 }}>
                {t('music.lyricsLabel')}
              </label>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={instrumental}
                  onChange={(e) => setInstrumental(e.target.checked)}
                />
                <span>{t('music.instrumental')}</span>
              </label>
            </div>

            {!instrumental && (
              <>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                  {LYRICS_SECTION_TAGS.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: 11, padding: '2px 7px' }}
                      onClick={() => insertLyricsTag(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
                <textarea
                  id={`${fieldId}-lyrics-input`}
                  className="form-input"
                  rows={7}
                  value={lyrics}
                  onChange={(e) => setLyrics(e.target.value)}
                  placeholder={'[Verse]\n...\n\n[Chorus]\n...'}
                  style={{ resize: 'vertical', marginTop: 6, fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
                />
              </>
            )}
          </div>

          <div className="form-row">
            <div className="form-group">
              <label htmlFor={`${fieldId}-duration-input`}>{t('music.durationLabel')}</label>
              <input
                id={`${fieldId}-duration-input`}
                type="number"
                className="form-input"
                min={1}
                max={MAX_MUSIC_DURATION_SECS}
                value={durationText}
                onChange={(e) => setDurationText(e.target.value)}
                placeholder="Auto (≤ 360s)"
              />
            </div>
            <div className="form-group">
              <label htmlFor={`${fieldId}-planning-select`}>{t('music.planningLabel')}</label>
              <select
                id={`${fieldId}-planning-select`}
                className="form-input"
                value={planning}
                onChange={(e) => setPlanning(e.target.value as MusicPlanningMode)}
              >
                <option value="full">{t('music.planningFull')}</option>
                <option value="melody">{t('music.planningMelody')}</option>
                <option value="off">{t('music.planningOff')}</option>
              </select>
            </div>
          </div>

          <div>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t('music.advancedParams')}</span>
            </button>

            {showAdvanced && (
              <div className="form-row" style={{ marginTop: 10 }}>
                <div className="form-group">
                  <label htmlFor={`${fieldId}-steps-input`}>Steps</label>
                  <input
                    id={`${fieldId}-steps-input`}
                    type="number"
                    className="form-input"
                    min={1}
                    max={200}
                    value={stepsText}
                    onChange={(e) => setStepsText(e.target.value)}
                    placeholder="32"
                  />
                </div>
                <div className="form-group">
                  <label htmlFor={`${fieldId}-guidance-input`}>Guidance (CFG)</label>
                  <input
                    id={`${fieldId}-guidance-input`}
                    type="number"
                    className="form-input"
                    step={0.01}
                    value={guidanceText}
                    onChange={(e) => setGuidanceText(e.target.value)}
                    placeholder="1"
                  />
                </div>
                <div className="form-group">
                  <label htmlFor={`${fieldId}-seed-input`}>Seed</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      id={`${fieldId}-seed-input`}
                      type="number"
                      className="form-input"
                      value={seedText}
                      onChange={(e) => setSeedText(e.target.value)}
                      placeholder="831001"
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      title={t('music.randomSeed')}
                      onClick={handleRandomSeed}
                      style={{ padding: '0 8px' }}
                    >
                      <Dice5 size={14} />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!musicCanRun || isBusy}
              onClick={() => void startMusicJob({ planOnly: false, useScore: false })}
            >
              {isBusy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
              <span>{isBusy ? t('music.generating') : t('music.generateSong')}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!musicCanRun || isBusy}
              onClick={() => void startMusicJob({ planOnly: true, useScore: false })}
            >
              <FileMusic size={14} />
              <span>{t('music.planOnlyBtn')}</span>
            </button>
            {isBusy && (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleCancelJob()}
              >
                <XCircle size={14} />
                <span>{t('music.cancelBtn')}</span>
              </button>
            )}
          </div>
        </div>

        {/* 右欄：任務進度、ABC 樂譜編輯與歷史紀錄 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {activeJob && (
            <div className="config-card">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 8,
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  {!isTerminalStatus(activeJob.status) && <Loader2 size={14} className="spin" />}
                  <strong>{musicPhaseLabel(activeJob.phase, locale)}</strong>
                  <span style={{ color: 'var(--text-muted)' }}>
                    {activeJob.total > 0
                      ? `${activeJob.completed} / ${activeJob.total}`
                      : !isTerminalStatus(activeJob.status)
                      ? t('music.decidingLength')
                      : ''}
                  </span>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {elapsedSec}s · {Math.round(activeJob.progress)}%
                </span>
              </div>
              <div
                style={{
                  width: '100%',
                  height: 8,
                  borderRadius: 999,
                  background: 'var(--bg-secondary)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${activeJob.status === 'completed' ? 100 : Math.max(2, activeJob.progress)}%`,
                    height: '100%',
                    background:
                      activeJob.status === 'failed'
                        ? 'var(--text-rose)'
                        : activeJob.status === 'cancelled'
                        ? 'var(--text-muted)'
                        : 'var(--text-purple)',
                    transition: 'width 250ms ease',
                  }}
                />
              </div>
              {activeJob.errorMessage && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-rose)' }}>
                  {activeJob.errorMessage}
                </div>
              )}
            </div>
          )}

          {scoreEditor.trim().length > 0 && (
            <div className="config-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                className="card-title"
                style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <FileMusic size={17} color="var(--text-sky)" />
                  <span>{t('music.scoreEditorTitle')}</span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                    disabled={!musicCanRun || isBusy}
                    onClick={() => void startMusicJob({ planOnly: false, useScore: true })}
                  >
                    <Play size={12} />
                    <span>{t('music.generateFromScore')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ fontSize: 12, padding: '4px 10px' }}
                    onClick={() => setScoreEditor('')}
                  >
                    <Trash2 size={12} />
                    <span>{t('music.clearScore')}</span>
                  </button>
                </div>
              </div>
              <textarea
                className="form-input"
                rows={10}
                value={scoreEditor}
                onChange={(e) => setScoreEditor(e.target.value)}
                style={{ fontFamily: 'var(--font-mono)', fontSize: 12, resize: 'vertical' }}
              />
            </div>
          )}

          <div className="config-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card-title">
              <Music size={17} color="var(--text-green)" />
              <span>{t('music.historyTitle')}</span>
            </div>

            {visibleHistory.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: '12px 0' }}>
                {t('music.emptyHistory')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {visibleHistory.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      border: '1px solid var(--border-color)',
                      borderRadius: 8,
                      padding: 10,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      background: 'var(--bg-secondary)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: 8,
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 500, wordBreak: 'break-word' }}>
                        {item.prompt}
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
                        {item.finish === 'truncated' && (
                          <span
                            style={{
                              fontSize: 11,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'rgba(245, 158, 11, 0.2)',
                              color: 'var(--text-amber)',
                            }}
                          >
                            {t('music.truncatedBadge')}
                          </span>
                        )}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {(item.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      </div>
                    </div>

                    {item.audioUrl && (
                      <audio controls src={item.audioUrl} style={{ width: '100%', height: 34 }} />
                    )}

                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {item.audioUrl && (
                        <a
                          href={item.audioUrl}
                          download={`yue2-${item.id}.wav`}
                          className="btn btn-secondary"
                          style={{ fontSize: 11.5, padding: '3px 8px', textDecoration: 'none' }}
                        >
                          <Download size={12} />
                          <span>WAV</span>
                        </a>
                      )}
                      {item.score && (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ fontSize: 11.5, padding: '3px 8px' }}
                            onClick={() => handleDownloadScore(item.score as string, item.id)}
                          >
                            <Download size={12} />
                            <span>.abc</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ fontSize: 11.5, padding: '3px 8px' }}
                            onClick={() => setScoreEditor(item.score as string)}
                          >
                            <FileMusic size={12} />
                            <span>{t('music.loadScoreBtn')}</span>
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ fontSize: 11.5, padding: '3px 8px', marginLeft: 'auto' }}
                        onClick={() => handleRemoveHistoryItem(item.id)}
                        title={t('music.deleteItem')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 授權提醒 */}
      <div
        style={{
          fontSize: 11.5,
          color: 'var(--text-muted)',
          padding: '8px 12px',
          borderRadius: 6,
          border: '1px solid var(--border-color)',
          background: 'var(--bg-secondary)',
        }}
      >
        {t('music.licenseNotice')}
      </div>
    </div>
  );
};
