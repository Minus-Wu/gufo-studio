import React, { useState } from 'react';
import { EyeOff, FolderCog, FolderPlus } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import { ProjectManagerModal } from './ProjectManagerModal';
import { useWorkspaceActions } from './useWorkspaceActions';

/** 頂欄的專案選單與無痕模式開關。 */
export const WorkspaceSwitcher: React.FC = () => {
  const { t } = useT();
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const incognito = useWorkspaceStore((s) => s.incognito);
  const chatGenerating = useWorkspaceStore((s) => s.chatGenerating);
  const { switchProject, toggleIncognito } = useWorkspaceActions();
  const [managerOpen, setManagerOpen] = useState(false);

  return (
    <div className="workspace-switcher" role="group" aria-label={t('workspace.switcherAria')}>
      {projects.length > 0 ? (
        <>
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
          <button
            type="button"
            className="workspace-btn"
            onClick={() => setManagerOpen(true)}
            title={t('workspace.manage')}
            aria-label={t('workspace.manage')}
          >
            <FolderCog size={14} />
          </button>
        </>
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
        title={t(incognito ? 'workspace.incognitoOff' : 'workspace.incognitoOn')}
      >
        <EyeOff size={14} />
        <span>{t('workspace.incognito')}</span>
      </button>

      {managerOpen && <ProjectManagerModal onClose={() => setManagerOpen(false)} />}
    </div>
  );
};
