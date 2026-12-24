import React, { useCallback, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { EngineStatus, ModelProfile, ServerStatus, SidecarRole } from '../types';
import { ENGINE_PAGE_TABS, ENGINE_PAGES, engineNameKey, rolesOnPage } from '../engines/registry';
import { ConfigSubTab, MainTab, useStudioStore } from '../store/useStudioStore';
import { Locale, translate } from '../utils/i18n';
import {
  combineVisualStates,
  engineVisualState,
  EngineVisualState,
  formatIdleRemaining,
} from '../utils/idleSchedule';
import { EnginePopover, getEngineStateLabel } from './EnginePopover';

interface HeaderProps {
  activeTab: MainTab;
  status: ServerStatus;
  modelProfiles?: ModelProfile[];
  activeProfileId?: string;
  isSwitchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onOpenEngineConfig?: (subTab: ConfigSubTab) => void;
  locale?: Locale;
  /** 專案分頁的專案選單與無痕模式開關。 */
  workspaceControls?: React.ReactNode;
}

const PAGE_TITLE_KEYS: Record<
  MainTab,
  | 'nav.project'
  | 'header.pageTitleRag'
  | 'header.pageTitleConfig'
  | 'header.pageTitleLogs'
> = {
  project: 'nav.project',
  chat: 'nav.project',
  image: 'nav.project',
  audio: 'nav.project',
  music: 'nav.project',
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

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  status,
  modelProfiles,
  activeProfileId,
  isSwitchingProfile,
  onSwitchProfile,
  onOpenEngineConfig,
  locale = 'zh-TW',
  workspaceControls,
}) => {
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const engines = useStudioStore((s) => s.engines);
  const idleUnloadMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);
  const [openPill, setOpenPill] = useState<{ key: string; anchor: HTMLElement } | null>(null);
  const closePopover = useCallback(() => setOpenPill(null), []);

  const userProfiles = (modelProfiles || []).filter((p) => !p.id.startsWith('__family_'));
  const hasActiveProfile = userProfiles.some((p) => p.id === activeProfileId);
  const pageTitle = translate(locale, PAGE_TITLE_KEYS[activeTab]);
  const clickHint = translate(locale, 'header.engineClickToConfig');

  const contextModelName =
    activeTab === 'chat'
      ? status.served_model_name
      : activeTab === 'image'
      ? engines.image.served_model_name
      : '';

  const chatState: EngineVisualState = status.state;
  /** 距離閒置卸載的時間；只有執行中的引擎才有。 */
  const idleText = (st: EngineStatus) =>
    st.state === 'running'
      ? formatIdleRemaining(st.idle_secs, idleUnloadMinutes, st.in_flight_requests, locale)
      : null;

  const describeEngine = (st: EngineStatus) => {
    const state = engineVisualState(st, sidecarOnDemandWake);
    return [
      `${translate(locale, engineNameKey(st.role))}：${getEngineStateLabel(locale, state)}`,
      st.served_model_name ? `Model: ${st.served_model_name}` : null,
      `Port: ${st.port}`,
      state === 'running' ? `Endpoint: ${st.endpoint}` : null,
      idleText(st),
      state === 'standby' ? translate(locale, 'uma.standbyTooltip') : null,
      st.state === 'error' && st.error_message ? `Error: ${st.error_message}` : null,
    ].filter(Boolean);
  };

  /** 多座引擎共用一個按鈕時，每座引擎各用一行說明。 */
  const describePage = (statuses: EngineStatus[]) =>
    (statuses.length === 1
      ? describeEngine(statuses[0])
      : statuses.map((st) => describeEngine(st).join(' · '))
    )
      .concat(clickHint)
      .join('\n');

  const enginePills: Array<{
    key: string;
    subTab: ConfigSubTab;
    roles: SidecarRole[] | 'chat';
    label: string;
    state: EngineVisualState;
    tooltip: string;
  }> = [
    {
      key: 'chat',
      subTab: 'model',
      roles: 'chat',
      label: translate(locale, 'header.engineChat'),
      state: chatState,
      tooltip: [
        `${translate(locale, 'configNavShort.model')}：${getEngineStateLabel(locale, chatState)}`,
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
    ...ENGINE_PAGE_TABS.map((subTab) => {
      const roles = rolesOnPage(subTab);
      const statuses = roles.map((role) => engines[role]);
      return {
        key: subTab,
        subTab,
        roles,
        label: translate(locale, ENGINE_PAGES[subTab].shortTitleKey),
        state: combineVisualStates(
          statuses.map((st) => engineVisualState(st, sidecarOnDemandWake)),
        ),
        tooltip: describePage(statuses),
      };
    }),
  ];

  const activePill = openPill ? enginePills.find((p) => p.key === openPill.key) ?? null : null;

  return (
    <header className="app-header">
      <div className="header-left">
        <h1 className="header-page-title">{pageTitle}</h1>
        {workspaceControls}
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
          {enginePills.map((pill) => {
            const expanded = activePill?.key === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                className={`header-engine-pill is-${pill.state}`}
                title={pill.tooltip}
                aria-haspopup="dialog"
                aria-expanded={expanded}
                onClick={(e) => {
                  const anchor = e.currentTarget;
                  setOpenPill((prev) =>
                    prev?.key === pill.key ? null : { key: pill.key, anchor },
                  );
                }}
              >
                <span className={`status-dot header-engine-dot ${pill.state}`} />
                <span>
                  {pill.label}
                  {pill.state === 'starting' ? '…' : ''}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {activePill && openPill && (
        <EnginePopover
          anchor={openPill.anchor}
          label={activePill.label}
          roles={activePill.roles}
          chatStatus={status}
          locale={locale}
          onOpenSettings={() => onOpenEngineConfig?.(activePill.subTab)}
          onClose={closePopover}
        />
      )}
    </header>
  );
};
