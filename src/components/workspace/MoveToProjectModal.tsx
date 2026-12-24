import React, { useEffect } from 'react';
import { Folder, FolderInput } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';

interface MoveToProjectModalProps {
  itemName: string;
  currentProjectId: string | null;
  /** 為 true 時列出「一般」與所有專案（用於無痕作品保存）。 */
  includeCurrent?: boolean;
  title?: string;
  onMove: (projectId: string | null, projectName: string) => void;
  onClose: () => void;
}

export const MoveToProjectModal: React.FC<MoveToProjectModalProps> = ({
  itemName,
  currentProjectId,
  includeCurrent = false,
  title,
  onMove,
  onClose,
}) => {
  const { t } = useT();
  const projects = useWorkspaceStore((s) => s.projects);
  const allTargets = [{ id: null, name: t('workspace.general') }, ...projects];
  const targets = includeCurrent
    ? allTargets
    : allTargets.filter((p) => p.id !== currentProjectId);
  const modalTitle = title ?? t('workspace.moveTitle');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="confirm-modal-backdrop" onClick={onClose}>
      <div
        className="confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          <FolderInput size={18} color="var(--text-sky)" />
          <h3>{modalTitle}</h3>
        </div>
        <p className="confirm-modal-body move-target-name">{itemName}</p>
        <div className="move-target-list">
          {targets.map((target) => (
            <button
              key={target.id ?? 'general'}
              type="button"
              className="prompt-template-card move-target"
              onClick={() => {
                onMove(target.id, target.name);
                onClose();
              }}
            >
              <Folder size={14} />
              <span>{target.name}</span>
            </button>
          ))}
        </div>
        <div className="confirm-modal-actions">
          <button type="button" className="btn btn-secondary" autoFocus onClick={onClose}>
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
};
