import React, { useState } from 'react';
import { EyeOff, FolderCog, FolderPlus } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { TranslationKey } from '../../utils/i18n';
import { useT } from '../../utils/useI18n';
import { ProjectManagerModal } from './ProjectManagerModal';
import { useWorkspaceActions } from './useWorkspaceActions';
import { WorkspaceTab } from './workspaceTabs';

/** 無痕模式管不到的部分，放在按鈕提示中提醒。 */
const LIMIT_KEYS: Partial<Record<WorkspaceTab, TranslationKey>> = {
  chat: 'workspace.incognitoLimitChat',
  image: 'workspace.incognitoLimitImage',
  music: 'workspace.incognitoLimitMusic',
};

/** 頂欄的專案選單與無痕模式開關。 */
export const WorkspaceSwitcher: React.FC = () => {
  const { t } = useT();
  const activeTab = useStudioStore((s) => s.activeTab);
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const incognito = useWorkspaceStore((s) => s.incognito);
  const chatGenerating = useWorkspaceStore((s) => s.chatGenerating);
  const { switchProject, toggleIncognito } = useWorkspaceActions();
  const [managerOpen, setManagerOpen] = useState(false);

  const limitKey = LIMIT_KEYS[activeTab as WorkspaceTab];
  const incognitoTitle = incognito
    ? [t('workspace.incognitoNotice'), limitKey && t(limitKey), t('workspace.incognitoOff')]
        .filter(Boolean)
        .join('\n')
    : t('workspace.incognitoOn');

  return (
    <div className="workspace-switcher" role="group" aria-label={t('workspace.switcherAria')}>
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
    </div>
  );
};
