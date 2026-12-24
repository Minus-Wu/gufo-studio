import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Folder, FolderOpen, FolderPlus, Trash2, X } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project, ProjectInput } from '../../types';
import { estimateTextTokens } from '../../utils/chatHelpers';
import { useT } from '../../utils/useI18n';
import { useStableCallback } from '../../utils/useStableCallback';
import { useConfirm, useToast } from '../ToastProvider';
import { useWorkspaceActions } from './useWorkspaceActions';

const EMPTY: ProjectInput = {
  name: '',
  instructions: '',
  incognitoDefault: false,
  workspacePath: '',
};

const toInput = (project: Project | undefined): ProjectInput =>
  project
    ? {
        name: project.name,
        instructions: project.instructions,
        incognitoDefault: project.incognitoDefault,
        workspacePath: project.workspacePath ?? '',
      }
    : EMPTY;

interface ProjectManagerModalProps {
  /** 開啟時選取的專案；null 代表新增，未指定時選取目前的專案。 */
  initialProjectId?: string | null;
  onClose: () => void;
}

export const ProjectManagerModal: React.FC<ProjectManagerModalProps> = ({
  initialProjectId,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const chatGenerating = useWorkspaceStore((s) => s.chatGenerating);
  const { createProject, updateProject, deleteProject } = useWorkspaceStore.getState();
  const { confirmLeaveIncognito, switchProject } = useWorkspaceActions();

  /** 編輯中的專案；null 代表新增。 */
  const [editingId, setEditingId] = useState(
    initialProjectId === undefined ? activeProjectId : initialProjectId,
  );
  const [form, setForm] = useState(() => toInput(projects.find((p) => p.id === editingId)));
  const [isDeleting, setIsDeleting] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const confirmingRef = useRef(false);

  const saved = toInput(projects.find((p) => p.id === editingId));
  const isDirty =
    form.name !== saved.name ||
    form.instructions !== saved.instructions ||
    form.incognitoDefault !== saved.incognitoDefault ||
    (form.workspacePath ?? '') !== (saved.workspacePath ?? '');

  /** 表單有未儲存的內容時先確認，再執行 `next`。 */
  const leaveForm = useStableCallback(async (next: () => void) => {
    if (confirmingRef.current) return;
    if (isDirty) {
      confirmingRef.current = true;
      const ok = await confirm({
        title: t('workspace.discardTitle'),
        message: t('workspace.discardMessage'),
        confirmText: t('workspace.discardConfirm'),
        danger: true,
      });
      confirmingRef.current = false;
      if (!ok) return;
    }
    next();
  });
  const requestClose = useStableCallback(() => void leaveForm(onClose));

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [requestClose]);

  const edit = (project: Project | undefined) => {
    setEditingId(project?.id ?? null);
    setForm(toInput(project));
    setIsDeleting(false);
  };

  const run = async (errorKey: 'workspace.saveFailed' | 'workspace.deleteFailed', task: () => Promise<void>) => {
    setIsBusy(true);
    try {
      await task();
    } catch (err: unknown) {
      toast.error(t(errorKey, { error: String(err) }));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSave = () =>
    run('workspace.saveFailed', async () => {
      if (editingId) {
        edit(await updateProject(editingId, form));
        toast.success(t('workspace.saved'));
        return;
      }
      const created = await createProject(form);
      onClose();
      if (!(await switchProject(created.id))) {
        toast.info(t('workspace.createdNotSwitched', { name: created.name }));
      }
    });

  const handleDelete = (deleteContents: boolean) =>
    run('workspace.deleteFailed', async () => {
      if (!editingId) return;
      if (editingId === activeProjectId && !(await confirmLeaveIncognito())) return;
      await deleteProject(editingId, deleteContents);
      toast.success(t('workspace.deleted', { name: saved.name }));
      edit(undefined);
    });

  return (
    <div className="confirm-modal-backdrop" onClick={requestClose}>
      <div
        className="prompt-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.manage')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="prompt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Folder size={16} color="var(--text-sky)" />
            <h3>{t('workspace.manage')}</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            onClick={requestClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="prompt-modal-body">
          <div className="prompt-library-pane">
            <div className="prompt-template-list">
              <button
                type="button"
                className={`prompt-template-card move-target ${editingId === null ? 'selected' : ''}`}
                onClick={() => void leaveForm(() => edit(undefined))}
              >
                <FolderPlus size={14} />
                <span>{t('workspace.create')}</span>
              </button>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`prompt-template-card move-target ${editingId === p.id ? 'selected' : ''}`}
                  onClick={() => void leaveForm(() => edit(p))}
                >
                  <Folder size={14} />
                  <span>{p.name}</span>
                </button>
              ))}
            </div>
          </div>

          <form
            className="prompt-editor-pane"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            <label className="project-field">
              <span>{t('workspace.nameLabel')}</span>
              <input
                key={editingId ?? 'new'}
                type="text"
                className="form-input"
                autoFocus
                maxLength={60}
                value={form.name}
                placeholder={t('workspace.namePlaceholder')}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label className="project-field project-field-grow">
              <span className="prompt-editor-meta">
                <span>{t('workspace.instructionsLabel')}</span>
                <span className="prompt-token-count">
                  {t('promptModal.tokenEstimate', { count: estimateTextTokens(form.instructions) })}
                </span>
              </span>
              <textarea
                className="form-input prompt-editor-textarea"
                style={{ minHeight: 140 }}
                value={form.instructions}
                placeholder={t('workspace.instructionsPlaceholder')}
                onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              />
            </label>
            <label className="project-checkbox">
              <input
                type="checkbox"
                checked={form.incognitoDefault}
                onChange={(e) => setForm({ ...form, incognitoDefault: e.target.checked })}
              />
              <span>{t('workspace.incognitoDefaultLabel')}</span>
            </label>

            <div className="project-field">
              <label htmlFor="project-workspace-path">{t('workspace.workspacePathLabel')}</label>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  id="project-workspace-path"
                  type="text"
                  className="form-input"
                  style={{ flex: 1, minWidth: 0 }}
                  value={form.workspacePath ?? ''}
                  placeholder={t('workspace.workspacePathPlaceholder')}
                  onChange={(e) => setForm({ ...form, workspacePath: e.target.value })}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ flexShrink: 0, fontSize: 12 }}
                  onClick={async () => {
                    try {
                      const picked = await invoke<string | null>('select_folder', {
                        title: t('code.pickFolderTitle'),
                        defaultPath: form.workspacePath || null,
                        absolute: true,
                      });
                      if (picked) setForm((prev) => ({ ...prev, workspacePath: picked }));
                    } catch (err: unknown) {
                      toast.error(String(err));
                    }
                  }}
                >
                  <FolderOpen size={14} />
                  <span>{t('workspace.workspacePathBrowse')}</span>
                </button>
                {form.workspacePath && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flexShrink: 0, padding: '0 10px' }}
                    aria-label={t('workspace.workspacePathClear')}
                    onClick={() => setForm({ ...form, workspacePath: '' })}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('workspace.workspacePathHint')}
              </span>
            </div>

            {isDeleting && (
              <div className="prompt-save-box" role="group" aria-label={t('workspace.delete')}>
                <span>{t('workspace.deletePrompt', { name: saved.name })}</span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isBusy}
                    onClick={() => void handleDelete(false)}
                  >
                    {t('workspace.deleteKeep')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={isBusy}
                    onClick={() => void handleDelete(true)}
                  >
                    {t('workspace.deleteAll')}
                  </button>
                </div>
              </div>
            )}

            <div className="prompt-modal-footer">
              <div>
                {editingId && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    aria-expanded={isDeleting}
                    disabled={isBusy || (chatGenerating && editingId === activeProjectId)}
                    onClick={() => setIsDeleting((v) => !v)}
                  >
                    <Trash2 size={14} />
                    <span>{t('workspace.delete')}</span>
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary" onClick={requestClose}>
                  {t('common.close')}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isBusy || !isDirty || !form.name.trim()}
                >
                  {t(editingId ? 'workspace.save' : 'workspace.createAndEnter')}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
