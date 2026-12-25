import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle,
  FolderGit2,
  FolderOpen,
  GitBranch,
  History,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { Project, ProjectRepo, RepoRemovalCheck } from '../../types';
import { formatRelativeTime } from '../../utils/formatTime';
import { useT } from '../../utils/useI18n';
import { useConfirm, useToast } from '../ToastProvider';

export type AddRepoTab = 'clone' | 'init' | 'link';

interface RepoManagerModalProps {
  mode: 'add' | 'edit';
  initialAddTab?: AddRepoTab;
  projectId: string | null;
  projects: Project[];
  repo?: ProjectRepo | null;
  onClose: () => void;
  onSaved: (repo: ProjectRepo) => void;
  onRemoved?: (repoId: string) => void;
  onMoved?: (repo: ProjectRepo) => void;
}

function inferName(url: string): string {
  const trimmed = url.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const seg = trimmed.split(/[\\/:]/).pop() ?? '';
  return seg.replace(/\.git$/i, '');
}

/** 專案儲存庫新增與管理彈窗（支援遠端 Clone、初始化空白受控 Repo、連結外部目錄、更名/改址與安全移除）。 */
export const RepoManagerModal: React.FC<RepoManagerModalProps> = ({
  mode,
  initialAddTab = 'clone',
  projectId,
  projects,
  repo,
  onClose,
  onSaved,
  onRemoved,
  onMoved,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const [addTab, setAddTab] = useState<AddRepoTab>(initialAddTab);
  const [isBusy, setIsBusy] = useState(false);

  // Add mode states
  const [remoteUrl, setRemoteUrl] = useState(mode === 'edit' ? repo?.remoteUrl ?? '' : '');
  const [remoteName, setRemoteName] = useState(mode === 'edit' ? repo?.remoteName ?? 'origin' : 'origin');
  const [displayName, setDisplayName] = useState(mode === 'edit' ? repo?.displayName ?? '' : '');
  const [nameTouched, setNameTouched] = useState(false);
  const [branch, setBranch] = useState(mode === 'add' ? '' : repo?.defaultBranch ?? '');
  const [localPath, setLocalPath] = useState('');

  // Edit mode states
  const [applyGitRemote, setApplyGitRemote] = useState(true);
  const [moveTargetProjectId, setMoveTargetProjectId] = useState<string>(repo?.projectId ?? '');
  const [showRemovePanel, setShowRemovePanel] = useState(false);
  const [removalCheck, setRemovalCheck] = useState<RepoRemovalCheck | null>(null);
  const [checkingRemoval, setCheckingRemoval] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isBusy, onClose]);

  const handleBrowseFolder = async () => {
    try {
      const picked = await invoke<string | null>('select_folder', {
        title: t('code.pickFolderTitle'),
        defaultPath: localPath || null,
        absolute: true,
      });
      if (!picked) return;
      setLocalPath(picked);
      if (!nameTouched) {
        const guessed = picked.split(/[\\/]/).filter(Boolean).pop() ?? '';
        setDisplayName(guessed);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsBusy(true);
    try {
      let created: ProjectRepo;
      if (addTab === 'clone') {
        created = await invoke<ProjectRepo>('code_clone_repo', {
          projectId,
          remoteUrl: remoteUrl.trim(),
          displayName: displayName.trim() || null,
          branch: branch.trim() || null,
        });
      } else if (addTab === 'init') {
        created = await invoke<ProjectRepo>('code_init_repo', {
          projectId,
          displayName: displayName.trim(),
          remoteUrl: remoteUrl.trim() || null,
          defaultBranch: branch.trim() || 'main',
        });
      } else {
        created = await invoke<ProjectRepo>('code_link_repo', {
          projectId,
          localPath: localPath.trim(),
          displayName: displayName.trim() || null,
        });
      }
      toast.success(t('code.repoAddedToast', { name: created.displayName }));
      onSaved(created);
      onClose();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repo) return;
    setIsBusy(true);
    try {
      const updated = await invoke<ProjectRepo>('code_update_repo', {
        repoId: repo.id,
        displayName: displayName.trim(),
        remoteName: remoteName.trim() || 'origin',
        remoteUrl: remoteUrl.trim(),
        applyGitRemote,
      });
      toast.success(t('code.repoUpdatedToast', { name: updated.displayName }));
      onSaved(updated);
      onClose();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSyncFromGit = async () => {
    if (!repo) return;
    setIsBusy(true);
    try {
      const synced = await invoke<ProjectRepo>('code_sync_repo_remote', { repoId: repo.id });
      setRemoteUrl(synced.remoteUrl);
      toast.success(t('code.repoSyncedFromGitToast'));
      onSaved(synced);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleMoveRepo = async () => {
    if (!repo) return;
    const nextProjectId = moveTargetProjectId || null;
    if (nextProjectId === repo.projectId) return;
    const sourceProj = repo.projectId ? projects.find((p) => p.id === repo.projectId) : undefined;
    const targetProj = nextProjectId ? projects.find((p) => p.id === nextProjectId) : undefined;
    if (sourceProj?.isPrivate && !targetProj?.isPrivate) {
      const targetName = targetProj?.name ?? t('workspace.general');
      const ok = await confirm({
        title: t('privacy.moveOutWarningTitle'),
        message: t('privacy.moveOutWarningMessage', {
          name: repo.displayName,
          target: targetName,
        }),
        confirmText: t('privacy.moveOutWarningConfirm'),
        danger: true,
      });
      if (!ok) return;
    }
    setIsBusy(true);
    try {
      const moved = await invoke<ProjectRepo>('code_move_repo', {
        repoId: repo.id,
        projectId: nextProjectId,
      });
      toast.success(t('code.repoMovedToast', { name: moved.displayName }));
      onMoved?.(moved);
      onClose();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const toggleRemovePanel = async () => {
    if (!repo) return;
    const next = !showRemovePanel;
    setShowRemovePanel(next);
    if (next) {
      setCheckingRemoval(true);
      try {
        const res = await invoke<RepoRemovalCheck>('code_inspect_repo_removal', {
          repoId: repo.id,
        });
        setRemovalCheck(res);
      } catch {
        setRemovalCheck(null);
      } finally {
        setCheckingRemoval(false);
      }
    }
  };

  const handleRemove = async (deleteFiles: boolean) => {
    if (!repo) return;
    setIsBusy(true);
    try {
      await invoke('code_remove_repo', { repoId: repo.id, deleteFiles });
      toast.success(t('code.repoRemovedToast', { name: repo.displayName }));
      onRemoved?.(repo.id);
      onClose();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const canAddSubmit =
    addTab === 'clone'
      ? remoteUrl.trim().length > 0
      : addTab === 'init'
      ? displayName.trim().length > 0
      : localPath.trim().length > 0;

  return (
    <div className="confirm-modal-backdrop" onClick={() => !isBusy && onClose()}>
      <div
        className="repo-modal"
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'add' ? t('code.repoAddTitle') : t('code.repoEditTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="prompt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderGit2 size={16} color="var(--text-cyan)" />
            <h3>{mode === 'add' ? t('code.repoAddTitle') : t('code.repoEditTitle')}</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            aria-label={t('common.close')}
            disabled={isBusy}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        {mode === 'add' ? (
          <form className="repo-modal-body" onSubmit={(e) => void handleAddSubmit(e)}>
            <div className="repo-add-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={addTab === 'clone'}
                className={`repo-add-tab ${addTab === 'clone' ? 'active' : ''}`}
                onClick={() => setAddTab('clone')}
              >
                <FolderGit2 size={13} />
                <span>{t('code.repoTabClone')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={addTab === 'init'}
                className={`repo-add-tab ${addTab === 'init' ? 'active' : ''}`}
                onClick={() => setAddTab('init')}
              >
                <Plus size={13} />
                <span>{t('code.repoTabInit')}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={addTab === 'link'}
                className={`repo-add-tab ${addTab === 'link' ? 'active' : ''}`}
                onClick={() => setAddTab('link')}
              >
                <Link2 size={13} />
                <span>{t('code.repoTabLink')}</span>
              </button>
            </div>

            {addTab === 'clone' && (
              <>
                <p className="repo-modal-desc">{t('code.repoCloneDesc')}</p>
                <label className="project-field">
                  <span>{t('code.repoRemoteUrlLabel')}</span>
                  <input
                    type="text"
                    className="form-input"
                    autoFocus
                    value={remoteUrl}
                    placeholder="https://github.com/org/repo.git"
                    onChange={(e) => {
                      const val = e.target.value;
                      setRemoteUrl(val);
                      if (!nameTouched) setDisplayName(inferName(val));
                    }}
                  />
                </label>
                <div className="repo-field-row">
                  <label className="project-field" style={{ flex: 1 }}>
                    <span>{t('code.repoDisplayNameLabel')}</span>
                    <input
                      type="text"
                      className="form-input"
                      value={displayName}
                      placeholder={t('code.repoDisplayNamePlaceholder')}
                      onChange={(e) => {
                        setNameTouched(true);
                        setDisplayName(e.target.value);
                      }}
                    />
                  </label>
                  <label className="project-field" style={{ width: 140 }}>
                    <span>{t('code.repoBranchOptional')}</span>
                    <input
                      type="text"
                      className="form-input"
                      value={branch}
                      placeholder="main"
                      onChange={(e) => setBranch(e.target.value)}
                    />
                  </label>
                </div>
              </>
            )}

            {addTab === 'init' && (
              <>
                <p className="repo-modal-desc">{t('code.repoInitDesc')}</p>
                <div className="repo-field-row">
                  <label className="project-field" style={{ flex: 1 }}>
                    <span>{t('code.repoDisplayNameLabel')}</span>
                    <input
                      type="text"
                      className="form-input"
                      autoFocus
                      value={displayName}
                      placeholder="my-service"
                      onChange={(e) => {
                        setNameTouched(true);
                        setDisplayName(e.target.value);
                      }}
                    />
                  </label>
                  <label className="project-field" style={{ width: 140 }}>
                    <span>{t('code.repoDefaultBranchLabel')}</span>
                    <input
                      type="text"
                      className="form-input"
                      value={branch}
                      placeholder="main"
                      onChange={(e) => setBranch(e.target.value)}
                    />
                  </label>
                </div>
                <label className="project-field">
                  <span>{t('code.repoRemoteUrlOptional')}</span>
                  <input
                    type="text"
                    className="form-input"
                    value={remoteUrl}
                    placeholder="https://github.com/org/repo.git"
                    onChange={(e) => setRemoteUrl(e.target.value)}
                  />
                </label>
              </>
            )}

            {addTab === 'link' && (
              <>
                <p className="repo-modal-desc">{t('code.repoLinkDesc')}</p>
                <div className="project-field">
                  <label htmlFor="repo-link-path">{t('code.repoLocalPathLabel')}</label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      id="repo-link-path"
                      type="text"
                      className="form-input"
                      style={{ flex: 1, minWidth: 0 }}
                      value={localPath}
                      placeholder="D:\Code\my-repo"
                      onChange={(e) => setLocalPath(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ flexShrink: 0, fontSize: 12 }}
                      onClick={() => void handleBrowseFolder()}
                    >
                      <FolderOpen size={14} />
                      <span>{t('workspace.workspacePathBrowse')}</span>
                    </button>
                  </div>
                </div>
                <label className="project-field">
                  <span>{t('code.repoDisplayNameLabel')}</span>
                  <input
                    type="text"
                    className="form-input"
                    value={displayName}
                    placeholder={t('code.repoDisplayNamePlaceholder')}
                    onChange={(e) => {
                      setNameTouched(true);
                      setDisplayName(e.target.value);
                    }}
                  />
                </label>
              </>
            )}

            <div className="prompt-modal-footer">
              <div />
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary" disabled={isBusy} onClick={onClose}>
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isBusy || !canAddSubmit}
                >
                  {isBusy && <Loader2 size={13} className="spin-icon" />}
                  <span>
                    {addTab === 'clone'
                      ? t('code.repoActionClone')
                      : addTab === 'init'
                      ? t('code.repoActionInit')
                      : t('code.repoActionLink')}
                  </span>
                </button>
              </div>
            </div>
          </form>
        ) : repo ? (
          <form className="repo-modal-body" onSubmit={(e) => void handleEditSubmit(e)}>
            <div className="repo-meta-banner">
              <span className={`repo-mode-badge mode-${repo.storageMode}`}>
                {repo.storageMode === 'managed'
                  ? t('code.repoModeManaged')
                  : t('code.repoModeLinked')}
              </span>
              <span className="repo-meta-path selectable" title={repo.localPath}>
                {repo.localPath}
              </span>
            </div>

            <label className="project-field">
              <span>{t('code.repoDisplayNameLabel')}</span>
              <input
                type="text"
                className="form-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
              <span className="repo-field-hint">{t('code.repoRenameStableHint')}</span>
            </label>

            <div className="repo-field-row">
              <label className="project-field" style={{ width: 120 }}>
                <span>{t('code.repoRemoteNameLabel')}</span>
                <input
                  type="text"
                  className="form-input"
                  value={remoteName}
                  onChange={(e) => setRemoteName(e.target.value)}
                />
              </label>
              <label className="project-field" style={{ flex: 1 }}>
                <span>{t('code.repoRemoteUrlLabel')}</span>
                <input
                  type="text"
                  className="form-input"
                  value={remoteUrl}
                  placeholder="https://github.com/org/new-name.git"
                  onChange={(e) => setRemoteUrl(e.target.value)}
                />
              </label>
            </div>

            <div className="repo-remote-options">
              <label className="project-checkbox">
                <input
                  type="checkbox"
                  checked={applyGitRemote}
                  onChange={(e) => setApplyGitRemote(e.target.checked)}
                />
                <span>{t('code.repoApplyGitRemote')}</span>
              </label>
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBusy}
                onClick={() => void handleSyncFromGit()}
              >
                <RefreshCw size={12} />
                <span>{t('code.repoSyncFromGit')}</span>
              </button>
            </div>

            {repo.remoteHistory.length > 0 && (
              <div className="repo-history-box">
                <div className="repo-history-head">
                  <History size={12} />
                  <span>{t('code.repoRemoteHistory')}</span>
                </div>
                <div className="repo-history-list">
                  {repo.remoteHistory.map((h, i) => (
                    <div key={`${h.url}-${i}`} className="repo-history-item">
                      <span className="repo-history-url selectable">{h.url}</span>
                      <span className="repo-history-time">{formatRelativeTime(h.changedAt)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="repo-move-box">
              <span className="repo-move-label">
                <GitBranch size={12} />
                {t('code.repoMoveLabel')}
              </span>
              <select
                className="form-input"
                style={{ flex: 1, minWidth: 0, fontSize: 12 }}
                value={moveTargetProjectId}
                onChange={(e) => setMoveTargetProjectId(e.target.value)}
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
                className="btn-secondary-sm"
                disabled={isBusy || (moveTargetProjectId || null) === repo.projectId}
                onClick={() => void handleMoveRepo()}
              >
                {t('code.repoMoveBtn')}
              </button>
            </div>

            {showRemovePanel && (
              <div className="prompt-save-box" role="group" aria-label={t('code.repoRemove')}>
                {checkingRemoval ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Loader2 size={12} className="spin-icon" />
                    {t('common.loading')}
                  </span>
                ) : (
                  <>
                    {(removalCheck?.hasUncommitted || (removalCheck?.aheadCommits ?? 0) > 0) && (
                      <div className="repo-remove-warning">
                        <AlertTriangle size={13} />
                        <span>
                          {t('code.repoRemoveDirtyWarning', {
                            dirty: removalCheck?.dirtyCount ?? 0,
                            ahead: removalCheck?.aheadCommits ?? 0,
                          })}
                        </span>
                      </div>
                    )}
                    <span>
                      {repo.storageMode === 'managed'
                        ? t('code.repoRemoveManagedPrompt', { name: repo.displayName })
                        : t('code.repoRemoveLinkedPrompt', { name: repo.displayName })}
                    </span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={isBusy}
                        onClick={() => void handleRemove(false)}
                      >
                        {repo.storageMode === 'managed'
                          ? t('code.repoRemoveKeepFiles')
                          : t('code.repoUnlink')}
                      </button>
                      {repo.storageMode === 'managed' && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={isBusy}
                          onClick={() => void handleRemove(true)}
                        >
                          {t('code.repoRemoveDeleteFiles')}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="prompt-modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={isBusy}
                onClick={() => void toggleRemovePanel()}
              >
                <Trash2 size={13} />
                <span>{t('code.repoRemove')}</span>
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary" disabled={isBusy} onClick={onClose}>
                  {t('common.cancel')}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isBusy || !displayName.trim()}
                >
                  {isBusy && <Loader2 size={13} className="spin-icon" />}
                  <span>{t('workspace.save')}</span>
                </button>
              </div>
            </div>
          </form>
        ) : null}
      </div>
    </div>
  );
};
