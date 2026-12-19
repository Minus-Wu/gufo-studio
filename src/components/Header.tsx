import React, { useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Lock,
  Play,
  Square,
} from 'lucide-react';
import {
  ModelProfile,
  ServerStatus,
} from '../types';
import { MainTab } from '../store/useStudioStore';
import { Locale, translate } from '../utils/i18n';
import { copyText } from './CopyButton';

interface HeaderProps {
  activeTab: MainTab;
  status: ServerStatus;
  modelProfiles?: ModelProfile[];
  activeProfileId?: string;
  isSwitchingProfile?: boolean;
  onStartServer: () => void;
  onStopServer: () => void;
  onSwitchProfile?: (profileId: string) => void;
  isStarting: boolean;
  locale?: Locale;
}

const PAGE_TITLE_KEYS: Record<
  MainTab,
  | 'header.pageTitleChat'
  | 'header.pageTitleImage'
  | 'header.pageTitleAudio'
  | 'header.pageTitleRag'
  | 'header.pageTitleConfig'
  | 'header.pageTitleLogs'
> = {
  chat: 'header.pageTitleChat',
  image: 'header.pageTitleImage',
  audio: 'header.pageTitleAudio',
  rag: 'header.pageTitleRag',
  config: 'header.pageTitleConfig',
  logs: 'header.pageTitleLogs',
};

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  status,
  modelProfiles,
  activeProfileId,
  isSwitchingProfile,
  onStartServer,
  onStopServer,
  onSwitchProfile,
  isStarting,
  locale = 'zh-TW',
}) => {
  const [copied, setCopied] = useState(false);

  const handleCopyEndpoint = async () => {
    if (await copyText(status.endpoint)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const formatUptime = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const hours = Math.floor(mins / 60);
    if (hours > 0) return `${hours}h ${mins % 60}m`;
    if (mins > 0) return `${mins}m ${secs % 60}s`;
    return `${secs}s`;
  };

  const userProfiles = (modelProfiles || []).filter((p) => !p.id.startsWith('__family_'));
  const hasActiveProfile = userProfiles.some((p) => p.id === activeProfileId);
  const pageTitle = translate(locale, PAGE_TITLE_KEYS[activeTab]);
  const isBusy = status.state === 'running' || status.state === 'starting';

  return (
    <header className="app-header">
      <div className="header-left">
        <h1 className="header-page-title">{pageTitle}</h1>
        {status.served_model_name && (
          <span
            className="header-model-chip"
            title={status.served_model_name}
          >
            {status.served_model_name}
          </span>
        )}
        {userProfiles.length > 0 && onSwitchProfile && (
          <div
            className="header-profile-wrap"
            title={
              locale === 'en'
                ? 'Quick switch model profile (restarts server if running)'
                : '快速切換自訂模型設定檔（若主引擎運行中將自動重啟）'
            }
          >
            {isSwitchingProfile && <Loader2 size={13} className="spin-icon" />}
            <select
              className="form-input header-profile-select"
              aria-label={locale === 'en' ? 'Switch model profile' : '快速切換模型設定檔'}
              value={hasActiveProfile ? activeProfileId : ''}
              disabled={isStarting || isSwitchingProfile}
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
        <button
          type="button"
          className="server-badge header-status-btn"
          title={
            `${locale === 'en' ? 'Copy OpenAI API endpoint' : '點擊複製 OpenAI API 端點'}：${status.endpoint}` +
            (status.served_model_name ? `\nModel: ${status.served_model_name}` : '') +
            (status.https_running && status.https_endpoint ? `\nHTTPS: ${status.https_endpoint}` : '') +
            (status.lan_ip ? `\nLAN IP: ${status.lan_ip}` : '') +
            (status.api_key ? '\n(API Key enabled)' : '')
          }
          onClick={() => void handleCopyEndpoint()}
        >
          <span className={`status-dot ${status.state}`} />
          {status.api_key && (
            <Lock size={12} color="var(--accent-emerald)" aria-hidden="true" />
          )}
          <span>
            {status.state === 'running'
              ? `:${status.port} · ${formatUptime(status.uptime_secs)}`
              : status.state === 'starting'
              ? translate(locale, 'audio.stateStarting')
              : status.state === 'error'
              ? translate(locale, 'audio.stateError')
              : translate(locale, 'audio.stateStopped')}
          </span>
          {copied ? (
            <Check size={12} color="var(--accent-emerald)" />
          ) : (
            <Copy size={12} color="var(--text-secondary)" />
          )}
        </button>

        {isBusy ? (
          <button
            type="button"
            className="btn btn-danger header-power-btn"
            onClick={onStopServer}
          >
            <Square size={12} fill="currentColor" />
            <span>{translate(locale, 'header.stopServer')}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-emerald header-power-btn"
            disabled={isStarting}
            onClick={onStartServer}
          >
            <Play size={12} fill="currentColor" />
            <span>
              {isStarting
                ? translate(locale, 'audio.stateStarting')
                : translate(locale, 'header.startServer')}
            </span>
          </button>
        )}
      </div>
    </header>
  );
};
