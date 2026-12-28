import React, { useEffect, useMemo, useState } from 'react';
import { Check, Folder, FolderPlus } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import {
  normalizeProjectIdList,
  projectKey,
  sameProjectIdSet,
  toggleProjectSelection,
} from '../../utils/projectMembers';
import { useT } from '../../utils/useI18n';

interface ProjectMembersModalProps {
  itemName: string;
  currentProjectId: string | null;
  /** `manage`：多選管理所屬專案（至少保留一個）；`batchAdd`：批次加入其他專案。 */
  mode?: 'manage' | 'batchAdd';
  /** `manage` 模式初始勾選的專案清單。 */
  initialProjectIds?: (string | null)[];
  title?: string;
  note?: string;
  onConfirm: (projectIds: (string | null)[]) => void;
  onClose: () => void;
}

export const ProjectMembersModal: React.FC<ProjectMembersModalProps> = ({
  itemName,
  currentProjectId,
  mode = 'manage',
  initialProjectIds,
  title,
  note,
  onConfirm,
  onClose,
}) => {
  const { t } = useT();
  const projects = useWorkspaceStore((s) => s.projects);
  const isBatchAdd = mode === 'batchAdd';

  const normalizedInitial = useMemo(
    () => (isBatchAdd ? [] : normalizeProjectIdList(initialProjectIds, currentProjectId)),
    [currentProjectId, initialProjectIds, isBatchAdd],
  );

  const [selected, setSelected] = useState<(string | null)[]>(normalizedInitial);

  const allTargets = useMemo(
    () => [
      { id: null as string | null, name: t('workspace.general') },
      ...projects.map((p) => ({ id: p.id, name: p.name })),
    ],
    [projects, t],
  );

  const targets = useMemo(
    () =>
      isBatchAdd
        ? allTargets.filter((target) => target.id !== currentProjectId)
        : allTargets,
    [allTargets, currentProjectId, isBatchAdd],
  );

  const selectedKeys = useMemo(() => new Set(selected.map(projectKey)), [selected]);
  const hasChanged = isBatchAdd
    ? selected.length > 0
    : !sameProjectIdSet(selected, normalizedInitial);
  const modalTitle =
    title ?? t(isBatchAdd ? 'image.batchAddProjectsTitle' : 'workspace.addToProjectsTitle');
  const modalNote = note ?? t('workspace.addToProjectsNote');
  const isAtMin = !isBatchAdd && selected.length <= 1;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleToggle = (targetId: string | null) => {
    setSelected((prev) => toggleProjectSelection(prev, targetId, isBatchAdd ? 0 : 1));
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
          <FolderPlus size={18} color="var(--text-sky)" />
          <h3>{modalTitle}</h3>
        </div>
        <p className="confirm-modal-body move-target-name">{itemName}</p>
        {modalNote && <p className="confirm-modal-body move-target-note">{modalNote}</p>}
        <div className="move-target-list" role="group" aria-label={modalTitle}>
          {targets.map((target) => {
            const key = projectKey(target.id);
            const checked = selectedKeys.has(key);
            const locked = isAtMin && checked;
            const isCurrent = target.id === currentProjectId;
            return (
              <button
                key={target.id ?? 'general'}
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-disabled={locked}
                disabled={locked}
                title={locked ? t('workspace.keepAtLeastOneProject') : undefined}
                className={`prompt-template-card move-target project-member-row${
                  checked ? ' is-checked' : ''
                }${locked ? ' is-locked' : ''}`}
                onClick={() => handleToggle(target.id)}
              >
                <span className={`project-member-check${checked ? ' is-checked' : ''}`}>
                  {checked && <Check size={11} />}
                </span>
                <Folder size={14} />
                <span className="project-member-name">{target.name}</span>
                {isCurrent && (
                  <span className="project-member-current">
                    {t('workspace.currentProjectBadge')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="project-members-footer">
          <span className="project-members-count">
            {isAtMin
              ? t('workspace.keepAtLeastOneProject')
              : t('workspace.selectedProjectsCount', { count: selected.length })}
          </span>
          <div className="confirm-modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hasChanged}
              onClick={() => {
                onConfirm(selected);
                onClose();
              }}
            >
              {isBatchAdd
                ? t('image.batchAddProjectsConfirm', { count: selected.length })
                : t('workspace.applyProjects')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
