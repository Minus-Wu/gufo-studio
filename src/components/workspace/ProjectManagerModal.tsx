import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  EyeOff,
  Folder,
  FolderPlus,
  Trash2,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project, ProjectInput, ProjectTabPrefs } from '../../types';
import { estimateTextTokens } from '../../utils/chatHelpers';
import { useT } from '../../utils/useI18n';
import { useStableCallback } from '../../utils/useStableCallback';
import {
  DEFAULT_PROJECT_TAB_PREFS,
  isDefaultProjectTabPrefs,
  normalizeProjectTabPrefs,
  resolveFallbackProjectTab,
} from '../../utils/workspaceTabPrefs';
import { useConfirm, useToast } from '../ToastProvider';
import { useWorkspaceActions } from './useWorkspaceActions';
import { WorkspaceTabsEditor } from './WorkspaceTabsEditor';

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
        ...(project.tabPrefs ? { tabPrefs: normalizeProjectTabPrefs(project.tabPrefs) } : {}),
      }
    : EMPTY;

const serializePrefs = (prefs: ProjectTabPrefs | null | undefined): string => {
  const norm = prefs ? normalizeProjectTabPrefs(prefs) : DEFAULT_PROJECT_TAB_PREFS;
  return isDefaultProjectTabPrefs(norm) ? 'default' : JSON.stringify(norm);
};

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
  const environments = useWorkspaceStore((s) => s.environments);
  const activeEnvironmentId = useWorkspaceStore((s) => s.activeEnvironmentId);
  const { createProject, updateProject, deleteProject, moveProjectToEnvironment } =
    useWorkspaceStore.getState();
  const { confirmLeaveIncognito, switchProject } = useWorkspaceActions();

  const otherEnvironments = environments.filter((e) => e.id !== activeEnvironmentId);

  /** 編輯中的專案；null 代表新增。 */
  const [editingId, setEditingId] = useState(
    initialProjectId === undefined ? activeProjectId : initialProjectId,
  );
  const [form, setForm] = useState(() => toInput(projects.find((p) => p.id === editingId)));
  const [targetEnvId, setTargetEnvId] = useState(() => otherEnvironments[0]?.id ?? '');
  const [tabsExpanded, setTabsExpanded] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const confirmingRef = useRef(false);

  const editingProject = projects.find((p) => p.id === editingId);
  const saved = toInput(editingProject);
  const formTabPrefs = form.tabPrefs
    ? normalizeProjectTabPrefs(form.tabPrefs)
    : DEFAULT_PROJECT_TAB_PREFS;
  const tabPrefsDirty = serializePrefs(form.tabPrefs) !== serializePrefs(saved.tabPrefs);
  const isDirty =
    form.name !== saved.name ||
    form.instructions !== saved.instructions ||
    form.incognitoDefault !== saved.incognitoDefault ||
    (form.workspacePath ?? '') !== (saved.workspacePath ?? '') ||
    tabPrefsDirty;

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

  const run = async (
    errorKey: 'workspace.saveFailed' | 'workspace.deleteFailed',
    task: () => Promise<void>,
  ) => {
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
      const payload: ProjectInput = {
        name: form.name,
        instructions: form.instructions,
        incognitoDefault: form.incognitoDefault,
        workspacePath: form.workspacePath ?? '',
        ...(tabPrefsDirty
          ? {
              tabPrefs: isDefaultProjectTabPrefs(formTabPrefs)
                ? DEFAULT_PROJECT_TAB_PREFS
                : formTabPrefs,
            }
          : {}),
      };
      if (editingId) {
        const updated = await updateProject(editingId, payload);
        edit(updated);
        if (editingId === activeProjectId) {
          const studio = useStudioStore.getState();
          const prefs = updated.tabPrefs
            ? normalizeProjectTabPrefs(updated.tabPrefs)
            : DEFAULT_PROJECT_TAB_PREFS;
          const fallback = resolveFallbackProjectTab(studio.activeTab, prefs);
          if (fallback !== studio.activeTab) {
            studio.setActiveTab(fallback);
          }
        }
        toast.success(t('workspace.saved'));
        return;
      }
      const created = await createProject(payload);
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

  const effectiveTargetEnvId = otherEnvironments.some((e) => e.id === targetEnvId)
    ? targetEnvId
    : otherEnvironments[0]?.id ?? '';

  const handleMoveToEnv = async () => {
    if (!editingId || !editingProject || !effectiveTargetEnvId || isBusy) return;
    const targetEnv = otherEnvironments.find((e) => e.id === effectiveTargetEnvId);
    if (!targetEnv) return;
    const ok = await confirm({
      title: t('env.moveProjectEnvConfirmTitle'),
      message: t('env.moveProjectEnvConfirmMsg', {
        project: editingProject.name,
        env: targetEnv.name,
      }),
      confirmText: t('env.moveProjectEnvBtn'),
    });
    if (!ok) return;
    setIsBusy(true);
    try {
      await moveProjectToEnvironment(editingId, targetEnv.id);
      toast.success(
        t('env.moveProjectEnvSuccess', {
          project: editingProject.name,
          env: targetEnv.name,
        }),
      );
      edit(undefined);
    } catch (err) {
      toast.error(t('env.moveProjectEnvFailed', { error: String(err) }));
    } finally {
      setIsBusy(false);
    }
  };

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
            <div className="project-toggle-row">
              <button
                type="button"
                role="switch"
                aria-checked={form.incognitoDefault}
                title={t('workspace.incognitoDefaultTooltip')}
                className={`project-toggle-btn ${form.incognitoDefault ? 'is-incognito-on' : ''}`}
                onClick={() => setForm({ ...form, incognitoDefault: !form.incognitoDefault })}
              >
                <EyeOff size={14} />
                <span>{t('workspace.incognitoDefaultShort')}</span>
                <span className="project-toggle-track" aria-hidden="true">
                  <span className="project-toggle-thumb" />
                </span>
              </button>
            </div>

            {editingId && otherEnvironments.length > 0 && (
              <div className="project-field env-move-box">
                <span style={{ fontSize: 12, fontWeight: 600 }}>
                  {t('env.moveProjectEnvLabel')}
                </span>
                <div className="env-move-row">
                  <select
                    className="form-input"
                    aria-label={t('env.moveProjectEnvLabel')}
                    value={effectiveTargetEnvId}
                    disabled={isBusy}
                    onChange={(e) => setTargetEnvId(e.target.value)}
                  >
                    {otherEnvironments.map((env) => (
                      <option key={env.id} value={env.id}>
                        {env.hasPassword ? `🔒 ${env.name}` : env.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isBusy || !effectiveTargetEnvId || (chatGenerating && editingId === activeProjectId)}
                    onClick={() => void handleMoveToEnv()}
                  >
                    <ArrowRightLeft size={14} />
                    <span>{t('env.moveProjectEnvBtn')}</span>
                  </button>
                </div>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  {t('env.moveProjectEnvHint')}
                </span>
              </div>
            )}

            <div className="project-field">
              <span style={{ fontSize: 12, fontWeight: 600 }}>{t('workspace.workspacePathLabel')}</span>
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('workspace.workspaceManagedInCodeHint')}
              </span>
            </div>

            <div className="project-tabs-collapsible">
              <button
                type="button"
                className="project-tabs-collapse-btn"
                aria-expanded={tabsExpanded}
                onClick={() => setTabsExpanded((v) => !v)}
              >
                {tabsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>{t('workspace.projectTabsSection')}</span>
                <span className="project-tabs-state-badge">
                  {t(
                    isDefaultProjectTabPrefs(formTabPrefs)
                      ? 'workspace.projectTabsDefault'
                      : 'workspace.projectTabsCustomized',
                  )}
                </span>
              </button>
              {tabsExpanded && (
                <div className="project-tabs-collapse-body">
                  <WorkspaceTabsEditor
                    compact
                    value={formTabPrefs}
                    onChange={(next) => setForm({ ...form, tabPrefs: next })}
                  />
                </div>
              )}
            </div>

            {isDeleting && (
              <div className="prompt-save-box" role="group" aria-label={t('workspace.delete')}>
                <span>{t('workspace.deletePrompt', { name: saved.name })}</span>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={isBusy}
                    onClick={() => void handleDelete(true)}
                  >
                    {t('workspace.deleteAll')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isBusy}
                    onClick={() => void handleDelete(false)}
                  >
                    {t('workspace.deleteKeep')}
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
