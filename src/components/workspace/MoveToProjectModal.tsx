import React, { useEffect } from 'react';
import { Copy, Folder, FolderInput, FolderLock } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import { useConfirm } from '../ToastProvider';

interface MoveToProjectModalProps {
  itemName: string;
  currentProjectId: string | null;
  /** 為 true 時列出「一般」與所有專案（用於無痕作品保存）。 */
  includeCurrent?: boolean;
  /** 操作模式：`move`（預設）為移動，`copy` 為複製。 */
  mode?: 'move' | 'copy';
  title?: string;
  onMove: (projectId: string | null, projectName: string) => void;
  onClose: () => void;
}

export const MoveToProjectModal: React.FC<MoveToProjectModalProps> = ({
  itemName,
  currentProjectId,
  includeCurrent = false,
  mode = 'move',
  title,
  onMove,
  onClose,
}) => {
  const { t } = useT();
  const confirm = useConfirm();
  const projects = useWorkspaceStore((s) => s.projects);
  const sourceIsPrivate = Boolean(
    currentProjectId && projects.find((p) => p.id === currentProjectId)?.isPrivate,
  );
  const allTargets = [
    { id: null as string | null, name: t('workspace.general'), isPrivate: false },
    ...projects.map((p) => ({ id: p.id, name: p.name, isPrivate: Boolean(p.isPrivate) })),
  ];
  const targets = includeCurrent
    ? allTargets
    : allTargets.filter((p) => p.id !== currentProjectId);
  const isCopy = mode === 'copy';
  const modalTitle = title ?? t(isCopy ? 'workspace.copyTitle' : 'workspace.moveTitle');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSelectTarget = async (target: {
    id: string | null;
    name: string;
    isPrivate: boolean;
  }) => {
    if (sourceIsPrivate && !target.isPrivate) {
      const ok = await confirm({
        title: t(isCopy ? 'privacy.copyOutWarningTitle' : 'privacy.moveOutWarningTitle'),
        message: t(isCopy ? 'privacy.copyOutWarningMessage' : 'privacy.moveOutWarningMessage', {
          name: itemName,
          target: target.name,
        }),
        confirmText: t(isCopy ? 'privacy.copyOutWarningConfirm' : 'privacy.moveOutWarningConfirm'),
        danger: true,
      });
      if (!ok) return;
    }
    onMove(target.id, target.name);
    onClose();
  };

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
          {isCopy ? (
            <Copy size={18} color="var(--text-sky)" />
          ) : (
            <FolderInput size={18} color="var(--text-sky)" />
          )}
          <h3>{modalTitle}</h3>
        </div>
        <p className="confirm-modal-body move-target-name">{itemName}</p>
        <div className="move-target-list">
          {targets.map((target) => (
            <button
              key={target.id ?? 'general'}
              type="button"
              className="prompt-template-card move-target"
              onClick={() => void handleSelectTarget(target)}
            >
              {target.isPrivate ? <FolderLock size={14} /> : <Folder size={14} />}
              <span>{target.name}</span>
              {target.isPrivate && (
                <span className="privacy-inline-badge">{t('privacy.badge')}</span>
              )}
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
