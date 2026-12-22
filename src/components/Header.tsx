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
import { Locale, TranslationKey, translate } from '../utils/i18n';
import { formatIdleRemaining, isSidecarStandby } from '../utils/idleSchedule';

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

type SidecarStatus =
  | ImageServerStatus
  | RerankServerStatus
  | EmbeddingServerStatus
  | AsrServerStatus
  | TtsServerStatus
  | MusicServerStatus;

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
  const idleUnloadMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);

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

  /** 距離閒置卸載的時間；只有執行中的引擎才有。 */
  const idleText = (st: SidecarStatus | undefined) =>
    st?.state === 'running'
      ? formatIdleRemaining(st.idle_secs, idleUnloadMinutes, st.in_flight_requests, locale)
      : null;

  const describeSidecar = (
    nameKey: TranslationKey,
    st: SidecarStatus | undefined,
    state: EngineVisualState,
  ) =>
    [
      `${translate(locale, nameKey)}：${getStateLabel(locale, state)}`,
      st?.served_model_name ? `Model: ${st.served_model_name}` : null,
      st?.port ? `Port: ${st.port}` : null,
      state === 'running' && st?.endpoint ? `Endpoint: ${st.endpoint}` : null,
      idleText(st),
      state === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
      st?.state === 'error' && st.error_message ? `Error: ${st.error_message}` : null,
      clickHint,
    ]
      .filter(Boolean)
      .join('\n');

  const describeAudioEngine = (name: string, st: SidecarStatus | undefined) =>
    [
      `${name}: ${getStateLabel(locale, resolveSidecarState(st, sidecarOnDemandWake))}`,
      st?.port ? `Port ${st.port}` : null,
      idleText(st),
      st?.state === 'error' ? st.error_message : null,
    ]
      .filter(Boolean)
      .join(' · ');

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
      tooltip: describeSidecar('configNavShort.image', imageStatus, imageState),
    },
    {
      key: 'rerank',
      subTab: 'rerank_engine',
      label: translate(locale, 'header.engineRerank'),
      state: rerankState,
      tooltip: describeSidecar('configNavShort.rerank', rerankStatus, rerankState),
    },
    {
      key: 'embedding',
      subTab: 'embedding_engine',
      label: translate(locale, 'header.engineEmbedding'),
      state: embeddingState,
      tooltip: describeSidecar('configNavShort.embedding', embeddingStatus, embeddingState),
    },
    {
      key: 'audio',
      subTab: 'audio_engine',
      label: translate(locale, 'header.engineAudio'),
      state: audioState,
      tooltip: [
        `${translate(locale, 'configNavShort.audio')}：${getStateLabel(locale, audioState)}`,
        describeAudioEngine('ASR', asrStatus),
        describeAudioEngine('TTS', ttsStatus),
        clickHint,
      ].join('\n'),
    },
    {
      key: 'music',
      subTab: 'music_engine',
      label: translate(locale, 'header.engineMusic'),
      state: musicState,
      tooltip: describeSidecar('configNavShort.music', musicStatus, musicState),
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
