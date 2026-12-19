import React from 'react';
import { Loader2 } from 'lucide-react';
import {
  AsrServerStatus,
  EmbeddingServerStatus,
  ImageServerStatus,
  ModelProfile,
  MusicServerStatus,
  RerankServerStatus,
  ServerStatus,
  TtsServerStatus,
} from '../types';
import { ConfigSubTab, MainTab, useStudioStore } from '../store/useStudioStore';
import { Locale, translate } from '../utils/i18n';
import { isSidecarStandby } from '../utils/idleSchedule';

interface HeaderProps {
  activeTab: MainTab;
  status: ServerStatus;
  imageStatus?: ImageServerStatus;
  rerankStatus?: RerankServerStatus;
  embeddingStatus?: EmbeddingServerStatus;
  asrStatus?: AsrServerStatus;
  ttsStatus?: TtsServerStatus;
  musicStatus?: MusicServerStatus;
  modelProfiles?: ModelProfile[];
  activeProfileId?: string;
  isSwitchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onOpenEngineConfig?: (subTab: ConfigSubTab) => void;
  locale?: Locale;
}

type EngineVisualState = 'running' | 'starting' | 'standby' | 'error' | 'stopped';

const PAGE_TITLE_KEYS: Record<
  MainTab,
  | 'header.pageTitleChat'
  | 'header.pageTitleImage'
  | 'header.pageTitleAudio'
  | 'header.pageTitleMusic'
  | 'header.pageTitleRag'
  | 'header.pageTitleConfig'
  | 'header.pageTitleLogs'
> = {
  chat: 'header.pageTitleChat',
  image: 'header.pageTitleImage',
  audio: 'header.pageTitleAudio',
  music: 'header.pageTitleMusic',
  rag: 'header.pageTitleRag',
  config: 'header.pageTitleConfig',
  logs: 'header.pageTitleLogs',
};

function formatUptime(secs: number): string {
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  if (hours > 0) return `${hours}h ${mins % 60}m`;
  if (mins > 0) return `${mins}m ${secs % 60}s`;
  return `${secs}s`;
}

function getStateLabel(locale: Locale, state: EngineVisualState): string {
  switch (state) {
    case 'running':
      return translate(locale, 'header.engineRunning');
    case 'starting':
      return translate(locale, 'audio.stateStarting');
    case 'standby':
      return translate(locale, 'uma.standby');
    case 'error':
      return translate(locale, 'audio.stateError');
    default:
      return translate(locale, 'audio.stateStopped');
  }
}

function resolveSidecarState(
  st: { state: 'stopped' | 'starting' | 'running' | 'error'; idle_unloaded?: boolean } | undefined,
  onDemandWake: boolean,
): EngineVisualState {
  if (!st) return 'stopped';
  if (st.state === 'running' || st.state === 'starting' || st.state === 'error') {
    return st.state;
  }
  if (onDemandWake && isSidecarStandby(st)) {
    return 'standby';
  }
  return 'stopped';
}

function resolveAudioState(
  asrStatus: AsrServerStatus | undefined,
  ttsStatus: TtsServerStatus | undefined,
  onDemandWake: boolean,
): EngineVisualState {
  const asr = resolveSidecarState(asrStatus, onDemandWake);
  const tts = resolveSidecarState(ttsStatus, onDemandWake);
  const states: EngineVisualState[] = [asr, tts];
  if (states.includes('running')) return 'running';
  if (states.includes('starting')) return 'starting';
  if (states.includes('error')) return 'error';
  if (states.includes('standby')) return 'standby';
  return 'stopped';
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  status,
  imageStatus,
  rerankStatus,
  embeddingStatus,
  asrStatus,
  ttsStatus,
  musicStatus,
  modelProfiles,
  activeProfileId,
  isSwitchingProfile,
  onSwitchProfile,
  onOpenEngineConfig,
  locale = 'zh-TW',
}) => {
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);

  const userProfiles = (modelProfiles || []).filter((p) => !p.id.startsWith('__family_'));
  const hasActiveProfile = userProfiles.some((p) => p.id === activeProfileId);
  const pageTitle = translate(locale, PAGE_TITLE_KEYS[activeTab]);
  const clickHint = translate(locale, 'header.engineClickToConfig');

  const contextModelName =
    activeTab === 'chat'
      ? status.served_model_name
      : activeTab === 'image'
      ? imageStatus?.served_model_name
      : '';

  const chatState: EngineVisualState = status.state;
  const imageState = resolveSidecarState(imageStatus, sidecarOnDemandWake);
  const rerankState = resolveSidecarState(rerankStatus, sidecarOnDemandWake);
  const embeddingState = resolveSidecarState(embeddingStatus, sidecarOnDemandWake);
  const audioState = resolveAudioState(asrStatus, ttsStatus, sidecarOnDemandWake);
  const musicState = resolveSidecarState(musicStatus, sidecarOnDemandWake);

  const enginePills: Array<{
    key: string;
    subTab: ConfigSubTab;
    label: string;
    state: EngineVisualState;
    tooltip: string;
  }> = [
    {
      key: 'chat',
      subTab: 'model',
      label: translate(locale, 'header.engineChat'),
      state: chatState,
      tooltip: [
        `${translate(locale, 'configNavShort.model')}：${getStateLabel(locale, chatState)}`,
        status.served_model_name ? `Model: ${status.served_model_name}` : null,
        status.port ? `Port: ${status.port}` : null,
        status.endpoint ? `Endpoint: ${status.endpoint}` : null,
        chatState === 'running' ? `Uptime: ${formatUptime(status.uptime_secs)}` : null,
        status.https_running && status.https_endpoint ? `HTTPS: ${status.https_endpoint}` : null,
        status.state === 'error' && status.error_message ? `Error: ${status.error_message}` : null,
        clickHint,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    {
      key: 'image',
      subTab: 'image_engine',
      label: translate(locale, 'header.engineImage'),
      state: imageState,
      tooltip: [
        `${translate(locale, 'configNavShort.image')}：${getStateLabel(locale, imageState)}`,
        imageStatus?.served_model_name ? `Model: ${imageStatus.served_model_name}` : null,
        imageStatus?.port ? `Port: ${imageStatus.port}` : null,
        imageState === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
        imageStatus?.state === 'error' && imageStatus.error_message
          ? `Error: ${imageStatus.error_message}`
          : null,
        clickHint,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    {
      key: 'rerank',
      subTab: 'rerank_engine',
      label: translate(locale, 'header.engineRerank'),
      state: rerankState,
      tooltip: [
        `${translate(locale, 'configNavShort.rerank')}：${getStateLabel(locale, rerankState)}`,
        rerankStatus?.served_model_name ? `Model: ${rerankStatus.served_model_name}` : null,
        rerankStatus?.port ? `Port: ${rerankStatus.port}` : null,
        rerankState === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
        rerankStatus?.state === 'error' && rerankStatus.error_message
          ? `Error: ${rerankStatus.error_message}`
          : null,
        clickHint,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    {
      key: 'embedding',
      subTab: 'embedding_engine',
      label: translate(locale, 'header.engineEmbedding'),
      state: embeddingState,
      tooltip: [
        `${translate(locale, 'configNavShort.embedding')}：${getStateLabel(locale, embeddingState)}`,
        embeddingStatus?.served_model_name ? `Model: ${embeddingStatus.served_model_name}` : null,
        embeddingStatus?.port ? `Port: ${embeddingStatus.port}` : null,
        embeddingState === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
        embeddingStatus?.state === 'error' && embeddingStatus.error_message
          ? `Error: ${embeddingStatus.error_message}`
          : null,
        clickHint,
      ]
        .filter(Boolean)
        .join('\n'),
    },
    {
      key: 'audio',
      subTab: 'audio_engine',
      label: translate(locale, 'header.engineAudio'),
      state: audioState,
      tooltip: [
        `${translate(locale, 'configNavShort.audio')}：${getStateLabel(locale, audioState)}`,
        `ASR: ${getStateLabel(locale, resolveSidecarState(asrStatus, sidecarOnDemandWake))}${
          asrStatus?.port ? ` (Port ${asrStatus.port})` : ''
        }`,
        `TTS: ${getStateLabel(locale, resolveSidecarState(ttsStatus, sidecarOnDemandWake))}${
          ttsStatus?.port ? ` (Port ${ttsStatus.port})` : ''
        }`,
        clickHint,
      ].join('\n'),
    },
    {
      key: 'music',
      subTab: 'music_engine',
      label: translate(locale, 'header.engineMusic'),
      state: musicState,
      tooltip: [
        `${translate(locale, 'configNavShort.music')}：${getStateLabel(locale, musicState)}`,
        musicStatus?.served_model_name ? `Model: ${musicStatus.served_model_name}` : null,
        musicStatus?.port ? `Port: ${musicStatus.port}` : null,
        musicState === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
        musicStatus?.state === 'error' && musicStatus.error_message
          ? `Error: ${musicStatus.error_message}`
          : null,
        clickHint,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ];

  return (
    <header className="app-header">
      <div className="header-left">
        <h1 className="header-page-title">{pageTitle}</h1>
        {contextModelName && (
          <span className="header-model-chip" title={contextModelName}>
            {contextModelName}
          </span>
        )}
        {activeTab === 'chat' && userProfiles.length > 0 && onSwitchProfile && (
          <div
            className="header-profile-wrap"
            title={
              locale === 'en'
                ? 'Quick switch model profile (restarts chat engine if running)'
                : '快速切換自訂模型設定檔（若對話引擎運行中將自動重啟）'
            }
          >
            {isSwitchingProfile && <Loader2 size={13} className="spin-icon" />}
            <select
              className="form-input header-profile-select"
              aria-label={locale === 'en' ? 'Switch model profile' : '快速切換模型設定檔'}
              value={hasActiveProfile ? activeProfileId : ''}
              disabled={status.state === 'starting' || isSwitchingProfile}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId) {
                  onSwitchProfile(nextId);
                }
              }}
            >
              <option value="" disabled>
                {locale === 'en' ? 'Switch profile...' : '切換設定檔...'}
              </option>
              {userProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="header-actions">
        <div
          className="header-engine-strip"
          role="group"
          aria-label={translate(locale, 'header.engineStatusAria')}
        >
          {enginePills.map((pill) => (
            <button
              key={pill.key}
              type="button"
              className={`header-engine-pill is-${pill.state}`}
              title={pill.tooltip}
              onClick={() => onOpenEngineConfig?.(pill.subTab)}
            >
              <span className={`status-dot header-engine-dot ${pill.state}`} />
              <span>
                {pill.label}
                {pill.state === 'starting' ? '…' : ''}
              </span>
            </button>
          ))}
        </div>
      </div>
    </header>
  );
};
