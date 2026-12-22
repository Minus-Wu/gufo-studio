import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Copy,
  Check,
  Download,
  FileAudio,
  Loader2,
  MessageSquarePlus,
  Mic,
  Play,
  Settings,
  Square,
  Trash2,
  Upload,
  Volume2,
} from 'lucide-react';
import { EngineStatus, ServerStatus } from '../types';
import { convertAudioBlobToWav } from '../utils/audioHelpers';
import { isSidecarStandby } from '../utils/idleSchedule';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useProjectItems, useProjectText } from './workspace/useProjectItems';
import { WorkspaceScope } from './workspace/workspaceTabs';
import { useT } from '../utils/useI18n';
import { useEngine } from '../engines/useEngine';
import { useToast } from './ToastProvider';

interface AudioViewProps extends WorkspaceScope {
  status: ServerStatus;
  defaultTtsVoice: string;
  onSendTextToChat: (text: string) => void;
}

interface TtsHistoryItem {
  id: string;
  projectId: string | null;
  text: string;
  voice: string;
  format: 'wav' | 'mp3';
  audioUrl: string;
  elapsedMs: number;
  createdAt: number;
}

const LANG_OPTIONS = [
  { value: '', label: '自動偵測語言' },
  { value: 'zh', label: '中文 (Chinese)' },
  { value: 'en', label: '英文 (English)' },
  { value: 'ja', label: '日文 (Japanese)' },
  { value: 'ko', label: '韓文 (Korean)' },
];

export const AudioView: React.FC<AudioViewProps> = ({
  projectId = null,
  incognito = false,
  status,
  defaultTtsVoice,
  onSendTextToChat,
}) => {
  const { t } = useT();
  const asrEngine = useEngine('asr');
  const ttsEngine = useEngine('tts');
  const openConfigPage = useStudioStore((s) => s.openConfigPage);
  const wakeEngine = useStudioStore((s) => s.wakeEngine);
  const toast = useToast();
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);

  // ---------------- ASR 狀態 ----------------
  const [asrLang, setAsrLang] = useState('');
  const [asrPromptHint, setAsrPromptHint] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [transcriptText, setTranscriptText] = useProjectText(projectId);
  const [lastAudioFilename, setLastAudioFilename] = useState<string | null>(null);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  const audioFileInputRef = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  // ---------------- TTS 狀態 ----------------
  const [ttsInput, setTtsInput] = useState('你好，這是 Gufo Studio 本機 Qwen3-TTS 語音合成測試。');
  const [availableVoices, setAvailableVoices] = useState<string[]>([]);
  const [voiceInput, setVoiceInput] = useState(defaultTtsVoice || '');
  const [ttsLang, setTtsLang] = useState('zh');
  const [ttsFormat, setTtsFormat] = useState<'wav' | 'mp3'>('wav');
  const [ttsSpeed, setTtsSpeed] = useState(1.0);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [ttsHistory, setTtsHistory] = useState<TtsHistoryItem[]>([]);
  const visibleHistory = useProjectItems(ttsHistory, projectId);
  const [activeAudioUrl, setActiveAudioUrl] = useState<string | null>(null);

  // 切換專案時停止播放前一個專案的語音
  const [shownProjectId, setShownProjectId] = useState(projectId);
  if (shownProjectId !== projectId) {
    setShownProjectId(projectId);
    setActiveAudioUrl(null);
  }
  const projectIdRef = useRef(projectId);
  useEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  /** 卸載（離開無痕模式）時中止，進行中的請求與結果都要捨棄。 */
  const lifetimeRef = useRef(new AbortController());
  const objectUrlsRef = useRef<Set<string>>(new Set());

  const asrReady = asrEngine.status.state === 'running';
  const ttsReady = ttsEngine.status.state === 'running';
  const asrCanRun = asrReady || (sidecarOnDemandWake && !asrEngine.isStarting);
  const ttsCanRun = ttsReady || (sidecarOnDemandWake && !ttsEngine.isStarting);

  // 釋放錄音裝置與建立過的 ObjectURL
  useEffect(() => {
    const urlSet = objectUrlsRef.current;
    const lifetime = new AbortController();
    lifetimeRef.current = lifetime;
    return () => {
      lifetime.abort();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // 忽略關閉階段例外
        }
      }
      if (mediaStreamRef.current) {
        for (const track of mediaStreamRef.current.getTracks()) {
          track.stop();
        }
        mediaStreamRef.current = null;
      }
      for (const u of urlSet) {
        URL.revokeObjectURL(u);
      }
      urlSet.clear();
    };
  }, []);

  // 錄音計時器
  useEffect(() => {
    if (!isRecording) return;
    const started = Date.now();
    const timer = setInterval(() => {
      setRecordingSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isRecording]);

  // 查詢 TTS 伺服器可用聲線清單
  useEffect(() => {
    if (!ttsReady) return;
    let cancelled = false;
    const headers: Record<string, string> = {};
    if (status.api_key) {
      headers['Authorization'] = `Bearer ${status.api_key}`;
    }
    fetch(`${ttsEngine.status.endpoint}/audio/voices`, { headers })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (cancelled || !data || typeof data !== 'object') return;
        const rawList = Array.isArray((data as { voices?: unknown }).voices)
          ? ((data as { voices: unknown[] }).voices)
          : Array.isArray((data as { data?: unknown }).data)
          ? ((data as { data: unknown[] }).data)
          : [];
        const names = rawList
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') {
              const obj = item as { id?: unknown; name?: unknown };
              if (typeof obj.name === 'string') return obj.name;
              if (typeof obj.id === 'string') return obj.id;
            }
            return '';
          })
          .filter((n) => n.length > 0);
        setAvailableVoices(names);
        if (names.length > 0) {
          setVoiceInput((prev) => (prev.trim() ? prev : names[0]));
        }
      })
      .catch(() => {
        // 忽略部分模型未提供 /voices 時的錯誤
      });
    return () => {
      cancelled = true;
    };
  }, [ttsReady, ttsEngine.status.endpoint, status.api_key]);

  const transcribeBlob = async (rawBlob: Blob, origFilename: string) => {
    if (!asrCanRun) {
      toast.error('語音辨識引擎 (ASR) 尚未啟動，請先於上方啟動。');
      return;
    }
    const { signal } = lifetimeRef.current;
    if (incognito) useWorkspaceStore.getState().markIncognitoContent();
    setIsTranscribing(true);
    setLastAudioFilename(origFilename);
    try {
      let targetEndpoint = asrEngine.status.endpoint;
      if (!asrReady && sidecarOnDemandWake) {
        toast.info(t('uma.wakingToast', { name: '語音辨識引擎 (ASR)' }));
        targetEndpoint = (await wakeEngine('asr')).endpoint;
      }
      invoke('touch_sidecar_activity', { role: 'asr' }).catch(() => {});

      const needsWavConvert =
        rawBlob.type.includes('webm') ||
        rawBlob.type.includes('ogg') ||
        origFilename.toLowerCase().endsWith('.webm');
      const prepared = needsWavConvert
        ? await convertAudioBlobToWav(rawBlob)
        : { blob: rawBlob, filename: origFilename };

      const formData = new FormData();
      formData.append('file', prepared.blob, prepared.filename);
      formData.append('model', asrEngine.status.served_model_name || 'Qwen3-ASR-1.7B');
      formData.append('response_format', 'json');
      if (asrLang) {
        formData.append('language', asrLang);
      }
      if (asrPromptHint.trim()) {
        formData.append('prompt', asrPromptHint.trim());
      }

      const headers: Record<string, string> = {};
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }

      const resp = await fetch(`${targetEndpoint}/audio/transcriptions`, {
        method: 'POST',
        headers,
        body: formData,
        signal,
      });
      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`HTTP ${resp.status}: ${text}`);
      }
      const data = (await resp.json()) as { text?: unknown };
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!text) {
        toast.info('語音辨識未偵測到文字內容。');
        return;
      }
      setTranscriptText(text, projectId);
      toast.success('語音辨識完成。');
    } catch (err: unknown) {
      if (signal.aborted) return;
      toast.error(`語音辨識失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      invoke('touch_sidecar_activity', { role: 'asr' }).catch(() => {});
      setIsTranscribing(false);
    }
  };

  const handleToggleRecording = async () => {
    if (isRecording) {
      const rec = mediaRecorderRef.current;
      if (rec && rec.state !== 'inactive') {
        rec.stop();
      }
      setIsRecording(false);
      setRecordingSec(0);
      return;
    }

    if (!asrCanRun) {
      toast.error('請先啟動語音辨識引擎 (ASR) 再開始錄音。');
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast.error('目前 WebView 環境不支援麥克風錄音 API，請改用上傳音訊檔案。');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      recordedChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunksRef.current.push(ev.data);
        }
      };

      const { signal } = lifetimeRef.current;
      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        recordedChunksRef.current = [];
        for (const track of stream.getTracks()) {
          track.stop();
        }
        mediaStreamRef.current = null;
        if (blob.size > 0 && !signal.aborted) {
          void transcribeBlob(blob, 'microphone.webm');
        }
      };

      recorder.start();
      setRecordingSec(0);
      setIsRecording(true);
    } catch (err: unknown) {
      toast.error(`無法開啟麥克風：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSynthesize = async () => {
    if (!ttsCanRun || isSynthesizing) return;
    const text = ttsInput.trim();
    if (!text) {
      toast.info('請先輸入要轉換成語音的文字內容。');
      return;
    }

    const { signal } = lifetimeRef.current;
    if (incognito) useWorkspaceStore.getState().markIncognitoContent();
    setIsSynthesizing(true);
    const started = performance.now();
    try {
      let targetEndpoint = ttsEngine.status.endpoint;
      if (!ttsReady && sidecarOnDemandWake) {
        toast.info(t('uma.wakingToast', { name: '語音合成引擎 (TTS)' }));
        targetEndpoint = (await wakeEngine('tts')).endpoint;
      }
      invoke('touch_sidecar_activity', { role: 'tts' }).catch(() => {});

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }

      const body: Record<string, unknown> = {
        model: ttsEngine.status.served_model_name || 'Qwen3-TTS-1.7B',
        input: text,
        response_format: ttsFormat,
        speed: ttsSpeed,
      };
      if (voiceInput.trim()) {
        body.voice = voiceInput.trim();
      }
      if (ttsLang) {
        body.language = ttsLang;
      }

      const resp = await fetch(`${targetEndpoint}/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      }
      const audioBlob = await resp.blob();
      if (audioBlob.size === 0) {
        throw new Error('伺服器回傳空白音訊檔');
      }
      const url = URL.createObjectURL(audioBlob);
      objectUrlsRef.current.add(url);
      const item: TtsHistoryItem = {
        id: `tts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        projectId,
        text,
        voice: voiceInput.trim() || '預設聲線',
        format: ttsFormat,
        audioUrl: url,
        elapsedMs: Math.round(performance.now() - started),
        createdAt: Date.now(),
      };
      if (projectIdRef.current === projectId) setActiveAudioUrl(url);
      setTtsHistory((prev) => [item, ...prev.slice(0, 19)]);
      toast.success(`語音合成完成 (${(item.elapsedMs / 1000).toFixed(1)}s)`);
    } catch (err: unknown) {
      if (signal.aborted) return;
      toast.error(`語音合成失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      invoke('touch_sidecar_activity', { role: 'tts' }).catch(() => {});
      setIsSynthesizing(false);
    }
  };

  const handleClearTtsHistory = () => {
    const cleared = new Set(visibleHistory.map((item) => item.audioUrl));
    for (const url of cleared) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
    setActiveAudioUrl(null);
    setTtsHistory((prev) => prev.filter((item) => !cleared.has(item.audioUrl)));
  };

  const effectiveVoices = ttsReady ? availableVoices : [];

  const formatEngineStateText = (st: EngineStatus) => {
    if (st.state === 'running') return t('audio.runningPort', { port: st.port });
    if (st.state === 'starting') return t('audio.stateStarting');
    if (st.state === 'error') return t('audio.stateError');
    if (isSidecarStandby(st)) return t('uma.standby');
    return t('audio.stateStopped');
  };

  return (
    <div className="audio-studio-container">
      {/* 雙語音引擎狀態列 */}
      <div className={`image-status-banner ${asrReady || ttsReady ? 'ready' : ''}`}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className={`status-dot ${isSidecarStandby(asrEngine.status) ? 'standby' : asrEngine.status.state}`} />
            <span>
              {t('audio.asrLabel')}
              <strong>{formatEngineStateText(asrEngine.status)}</strong>
            </span>
          </span>
          <span aria-hidden="true" style={{ color: 'var(--border-color)' }}>|</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className={`status-dot ${isSidecarStandby(ttsEngine.status) ? 'standby' : ttsEngine.status.state}`} />
            <span>
              {t('audio.ttsLabel')}
              <strong>{formatEngineStateText(ttsEngine.status)}</strong>
            </span>
          </span>
          {status.https_running && (asrReady || ttsReady) && (
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              · 統一 HTTPS :{status.https_port} (/v1/audio/*)
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {asrReady ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={asrEngine.stop}
            >
              <Square size={11} />
              <span>{t('audio.stopAsr')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-emerald"
              style={{ fontSize: 12, padding: '5px 10px' }}
              disabled={asrEngine.isStarting || asrEngine.status.state === 'starting'}
              onClick={asrEngine.start}
            >
              <Play size={11} />
              <span>{asrEngine.isStarting ? t('audio.loadingAsr') : t('audio.startAsr')}</span>
            </button>
          )}

          {ttsReady ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={ttsEngine.stop}
            >
              <Square size={11} />
              <span>{t('audio.stopTts')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-emerald"
              style={{ fontSize: 12, padding: '5px 10px' }}
              disabled={ttsEngine.isStarting || ttsEngine.status.state === 'starting'}
              onClick={ttsEngine.start}
            >
              <Play size={11} />
              <span>{ttsEngine.isStarting ? t('audio.loadingTts') : t('audio.startTts')}</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            onClick={() => openConfigPage('audio_engine')}
          >
            <Settings size={13} />
            <span>{t('audio.engineSettings')}</span>
          </button>
        </div>
      </div>

      {/* 雙欄工作台：ASR 左 + TTS 右 */}
      <div className="audio-studio-grid">
        {/* 左欄：ASR 語音轉文字 */}
        <section className="audio-panel">
          <div className="audio-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Mic size={17} color="var(--text-sky)" />
              <h2>{t('audio.asrTitle')}</h2>
            </div>
            <span className="image-mode-pill gen">/v1/audio/transcriptions</span>
          </div>

          <div className="audio-asr-controls">
            <button
              type="button"
              className={`btn ${isRecording ? 'btn-danger audio-recording-pulse' : 'btn-primary'}`}
              disabled={!asrCanRun && !isRecording}
              onClick={() => void handleToggleRecording()}
            >
              {isRecording ? (
                <>
                  <Square size={14} />
                  <span>停止錄音 ({recordingSec}s)</span>
                </>
              ) : (
                <>
                  <Mic size={14} />
                  <span>麥克風錄音辨識</span>
                </>
              )}
            </button>

            <button
              type="button"
              className="btn btn-secondary"
              disabled={!asrCanRun || isTranscribing || isRecording}
              onClick={() => audioFileInputRef.current?.click()}
            >
              <Upload size={14} />
              <span>上傳音訊檔案</span>
            </button>

            <input
              ref={audioFileInputRef}
              type="file"
              accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac,.webm"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) {
                  void transcribeBlob(f, f.name);
                  e.target.value = '';
                }
              }}
            />
          </div>

          <div
            className={`audio-dropzone ${isDragOver ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) {
                void transcribeBlob(file, file.name);
              }
            }}
          >
            <FileAudio size={20} color="var(--text-secondary)" />
            <span>
              {isTranscribing
                ? t('audio.transcribing', { name: lastAudioFilename || 'audio' })
                : t('audio.dropzoneHint')}
            </span>
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <label className="form-label">{t('audio.langLabel')}</label>
              <select
                className="form-input"
                value={asrLang}
                onChange={(e) => setAsrLang(e.target.value)}
              >
                {LANG_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.value === '' ? t('audio.langAuto') : opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-group">
              <label className="form-label">{t('audio.promptHintLabel')}</label>
              <input
                type="text"
                className="form-input"
                value={asrPromptHint}
                placeholder={t('audio.promptHintPlaceholder')}
                onChange={(e) => setAsrPromptHint(e.target.value)}
              />
            </div>
          </div>

          <div className="form-group" style={{ flex: 1, minHeight: 160 }}>
            <div className="form-label">
              <span>{t('audio.transcriptResult')}</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={!transcriptText.trim()}
                  onClick={() => {
                    void navigator.clipboard.writeText(transcriptText);
                    setCopiedTranscript(true);
                    setTimeout(() => setCopiedTranscript(false), 1800);
                  }}
                >
                  {copiedTranscript ? <Check size={12} color="var(--text-green)" /> : <Copy size={12} />}
                  {copiedTranscript ? t('common.copied') : t('common.copy')}
                </button>
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={!transcriptText.trim()}
                  onClick={() => onSendTextToChat(transcriptText)}
                  title={t('audio.sendToChat')}
                >
                  <MessageSquarePlus size={12} />
                  {t('audio.sendToChat')}
                </button>
              </div>
            </div>
            <textarea
              className="form-input audio-transcript-area"
              value={transcriptText}
              placeholder="錄音或上傳音訊檔完成辨識後，逐字稿將顯示於此（可直接編輯）..."
              onChange={(e) => setTranscriptText(e.target.value)}
            />
          </div>
        </section>

        {/* 右欄：TTS 文字轉語音 */}
        <section className="audio-panel">
          <div className="audio-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Volume2 size={17} color="var(--text-green)" />
              <h2>{t('audio.ttsTitle')}</h2>
            </div>
            <span className="image-mode-pill edit">/v1/audio/speech</span>
          </div>

          <div className="form-group">
            <label className="form-label">{t('audio.ttsInputLabel')}</label>
            <textarea
              className="form-input"
              rows={4}
              value={ttsInput}
              placeholder={t('audio.ttsInputPlaceholder')}
              onChange={(e) => setTtsInput(e.target.value)}
            />
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <label className="form-label">{t('audio.voiceLabel')}</label>
              {effectiveVoices.length > 0 ? (
                <select
                  className="form-input"
                  value={voiceInput}
                  onChange={(e) => setVoiceInput(e.target.value)}
                >
                  {effectiveVoices.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  className="form-input"
                  value={voiceInput}
                  placeholder={t('audio.voicePlaceholder')}
                  onChange={(e) => setVoiceInput(e.target.value)}
                />
              )}
            </div>

            <div className="form-group">
              <label className="form-label">合成語言 (Language)</label>
              <select
                className="form-input"
                value={ttsLang}
                onChange={(e) => setTtsLang(e.target.value)}
              >
                {LANG_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <label className="form-label">輸出格式 (Format)</label>
              <select
                className="form-input"
                value={ttsFormat}
                onChange={(e) => setTtsFormat(e.target.value as 'wav' | 'mp3')}
              >
                <option value="wav">WAV (無損 PCM)</option>
                <option value="mp3">MP3</option>
              </select>
            </div>

            <div className="form-group">
              <label className="form-label">語速：{ttsSpeed.toFixed(1)}x</label>
              <input
                type="range"
                min={0.5}
                max={2.0}
                step={0.1}
                value={ttsSpeed}
                onChange={(e) => setTtsSpeed(Number(e.target.value))}
              />
            </div>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            disabled={!ttsCanRun || isSynthesizing || !ttsInput.trim()}
            onClick={() => void handleSynthesize()}
          >
            {isSynthesizing ? (
              <>
                <Loader2 size={15} className="spin-icon" />
                <span>語音合成中...</span>
              </>
            ) : (
              <>
                <Volume2 size={15} />
                <span>開始合成語音</span>
              </>
            )}
          </button>

          {activeAudioUrl && (
            <div className="audio-player-box">
              <audio controls autoPlay src={activeAudioUrl} style={{ width: '100%' }} />
            </div>
          )}

          {visibleHistory.length === 0 && !activeAudioUrl && (
            <div className="audio-history-empty">
              <Volume2 size={22} opacity={0.45} />
              <span>{t('audio.ttsEmptyHistory')}</span>
            </div>
          )}

          {visibleHistory.length > 0 && (
            <div className="audio-history-section">
              <div className="form-label">
                <span>本次合成紀錄 ({visibleHistory.length})</span>
                <button
                  type="button"
                  className="btn-secondary-sm danger"
                  onClick={handleClearTtsHistory}
                >
                  <Trash2 size={12} />
                  清空
                </button>
              </div>
              <div className="audio-history-list">
                {visibleHistory.map((item) => (
                  <div
                    key={item.id}
                    className={`audio-history-item ${activeAudioUrl === item.audioUrl ? 'active' : ''}`}
                  >
                    <div className="audio-history-text" title={item.text}>
                      {item.text}
                    </div>
                    <div className="audio-history-meta">
                      <span>
                        {item.voice} · {item.format.toUpperCase()} · {(item.elapsedMs / 1000).toFixed(1)}s
                      </span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => setActiveAudioUrl(item.audioUrl)}
                          title="播放此音訊"
                        >
                          <Play size={11} />
                        </button>
                        <a
                          className="btn-secondary-sm"
                          href={item.audioUrl}
                          download={`gufo-tts-${item.id}.${item.format}`}
                          title="下載音訊檔"
                        >
                          <Download size={11} />
                        </a>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
