import React, { useState } from 'react';
import { EyeOff, FolderCog, FolderPlus, Layers, LockOpen } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  PUBLIC_ENVIRONMENT_ID,
  selectActiveEnvironment,
  useWorkspaceStore,
} from '../../store/useWorkspaceStore';
import { TranslationKey } from '../../utils/i18n';
import { useT } from '../../utils/useI18n';
import { resolveFallbackProjectTab } from '../../utils/workspaceTabPrefs';
import { useToast } from '../ToastProvider';
import { EnvironmentManagerModal } from './EnvironmentManagerModal';
import { EnvironmentPasswordModal } from './EnvironmentPasswordModal';
import { ProjectManagerModal } from './ProjectManagerModal';
import { useWorkspaceActions } from './useWorkspaceActions';
import { WorkspaceTab } from './workspaceTabs';

/** 無痕模式管不到的部分，放在按鈕提示中提醒。 */
const LIMIT_KEYS: Partial<Record<WorkspaceTab, TranslationKey>> = {
  chat: 'workspace.incognitoLimitChat',
  image: 'workspace.incognitoLimitImage',
  music: 'workspace.incognitoLimitMusic',
};

/** 頂欄的環境選單、環境管理／鎖定按鈕、專案選單與無痕模式開關。 */
export const WorkspaceSwitcher: React.FC = () => {
  const { t } = useT();
  const toast = useToast();
  const activeTab = useStudioStore((s) => s.activeTab);
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const incognito = useWorkspaceStore((s) => s.incognito);
  const chatGenerating = useWorkspaceStore((s) => s.chatGenerating);
  const environments = useWorkspaceStore((s) => s.environments);
  const activeEnvironmentId = useWorkspaceStore((s) => s.activeEnvironmentId);
  const closeCurrentEnvironment = useWorkspaceStore((s) => s.closeCurrentEnvironment);
  const switchEnvironment = useWorkspaceStore((s) => s.switchEnvironment);
  const { switchProject, toggleIncognito } = useWorkspaceActions();
  const activeEnv = selectActiveEnvironment({ environments, activeEnvironmentId });

  const [managerOpen, setManagerOpen] = useState(false);
  const [envManagerOpen, setEnvManagerOpen] = useState(false);
  const [unlockTarget, setUnlockTarget] = useState<{ id: string; name: string } | null>(null);

  const limitKey = LIMIT_KEYS[activeTab as WorkspaceTab];
  const incognitoTitle = incognito
    ? [t('workspace.incognitoNotice'), limitKey && t(limitKey), t('workspace.incognitoOff')]
        .filter(Boolean)
        .join('\n')
    : t('workspace.incognitoOn');

  const returnToPublicTabIfNeeded = () => {
    const st = useStudioStore.getState();
    const fallback = resolveFallbackProjectTab(
      st.activeTab,
      useWorkspaceStore.getState().generalTabPrefs,
    );
    if (fallback !== st.activeTab) st.setActiveTab(fallback);
  };

  const handleRequestSwitchEnv = async (targetId: string) => {
    if (!targetId || targetId === activeEnvironmentId) return;
    const target = environments.find((e) => e.id === targetId);
    if (!target) return;

    // 切換環境一律先立刻關閉目前環境並退回「公開」
    if (activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID) {
      await closeCurrentEnvironment();
      returnToPublicTabIfNeeded();
    }

    if (target.hasPassword) {
      setUnlockTarget({ id: target.id, name: target.name });
      return;
    }

    try {
      await switchEnvironment(target.id);
      returnToPublicTabIfNeeded();
      if (target.id !== PUBLIC_ENVIRONMENT_ID) {
        toast.success(t('env.switchedToast', { name: target.name }));
      }
    } catch (err) {
      toast.error(t('env.opFailed', { error: String(err) }));
    }
  };

  const handleQuickLock = () => {
    void closeCurrentEnvironment().then(() => {
      returnToPublicTabIfNeeded();
      toast.info(t('env.lockedToPublicToast'));
    });
  };

  return (
    <div className="workspace-switcher" role="group" aria-label={t('workspace.switcherAria')}>
      {environments.length > 1 && (
        <select
          className="form-input workspace-env-select"
          aria-label={t('env.switcherAria')}
          title={t('env.switcherAria')}
          value={activeEnvironmentId}
          onChange={(e) => void handleRequestSwitchEnv(e.target.value)}
        >
          {environments.map((env) => (
            <option key={env.id} value={env.id}>
              {env.hasPassword ? `🔒 ${env.name}` : env.name}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="workspace-btn"
        onClick={() => setEnvManagerOpen(true)}
        title={t('env.manage')}
        aria-label={t('env.manage')}
      >
        <Layers size={14} />
      </button>
      {activeEnv.hasPassword && (
        <button
          type="button"
          className="workspace-btn is-privacy-unlocked"
          aria-label={t('env.lockAndReturnBtn')}
          title={t('env.lockAndReturnTooltip')}
          onClick={handleQuickLock}
        >
          <LockOpen size={14} />
        </button>
      )}

      <select
        className="form-input workspace-project-select"
        aria-label={t('workspace.switchProject')}
        title={t(chatGenerating ? 'workspace.switchBlocked' : 'workspace.switchProject')}
        value={activeProjectId ?? ''}
        disabled={chatGenerating}
        onChange={(e) => void switchProject(e.target.value || null)}
      >
        <option value="">{t('workspace.general')}</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      {projects.length > 0 ? (
        <button
          type="button"
          className="workspace-btn"
          onClick={() => setManagerOpen(true)}
          title={t('workspace.manage')}
          aria-label={t('workspace.manage')}
        >
          <FolderCog size={14} />
        </button>
      ) : (
        <button type="button" className="workspace-btn" onClick={() => setManagerOpen(true)}>
          <FolderPlus size={14} />
          <span>{t('workspace.create')}</span>
        </button>
      )}
      <button
        type="button"
        className={`workspace-btn ${incognito ? 'is-incognito' : ''}`}
        aria-pressed={incognito}
        onClick={() => void toggleIncognito()}
        title={incognitoTitle}
      >
        <EyeOff size={14} />
        <span>{t('workspace.incognito')}</span>
      </button>

      {managerOpen && <ProjectManagerModal onClose={() => setManagerOpen(false)} />}
      {envManagerOpen && (
        <EnvironmentManagerModal
          onClose={() => setEnvManagerOpen(false)}
          onRequestSwitch={(id) => void handleRequestSwitchEnv(id)}
        />
      )}
      {unlockTarget && (
        <EnvironmentPasswordModal
          mode="unlock"
          environmentId={unlockTarget.id}
          environmentName={unlockTarget.name}
          onSuccess={returnToPublicTabIfNeeded}
          onCancel={() => toast.info(t('env.cancelReturnPublicToast'))}
          onClose={() => setUnlockTarget(null)}
        />
      )}
    </div>
  );
};
