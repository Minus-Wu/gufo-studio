import React, { useEffect } from 'react';
import { Folder, FolderInput } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';

interface MoveToProjectModalProps {
  itemName: string;
  currentProjectId: string | null;
  onMove: (projectId: string | null, projectName: string) => void;
  onClose: () => void;
}

export const MoveToProjectModal: React.FC<MoveToProjectModalProps> = ({
  itemName,
  currentProjectId,
  onMove,
  onClose,
}) => {
  const { t } = useT();
  const projects = useWorkspaceStore((s) => s.projects);
  const targets = [{ id: null, name: t('workspace.general') }, ...projects].filter(
    (p) => p.id !== currentProjectId,
  );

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
        aria-label={t('workspace.moveTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          <FolderInput size={18} color="var(--text-sky)" />
          <h3>{t('workspace.moveTitle')}</h3>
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
