import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FolderOpen,
  History,
  Info,
  Lock,
  Upload,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import type {
  BackupCounts,
  BackupExportOptions,
  BackupExportResult,
  BackupInspectResult,
  BackupRestoreOptions,
  BackupRestoreResult,
} from '../../types';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

export type BackupModalTab = 'export' | 'restore';
export type BackupInitialScope = 'all' | 'projects' | 'agentHistory';
type ProjectScopeMode = 'all' | 'current' | 'custom';

export interface BackupRestoreModalProps {
  open: boolean;
  initialTab?: BackupModalTab;
  initialScope?: BackupInitialScope;
  initialProjectId?: string | null;
  onClose: () => void;
  onRestored?: () => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTimestamp(ms: number): string {
  if (!ms) return '-';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '-';
  }
}

function buildDefaultFilename(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `gufo-studio-backup-${datePart}-${timePart}.gufobak`;
}

function extractFilename(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/);
  return parts[parts.length - 1] || fullPath;
}

function sumExportCounts(c: BackupCounts): number {
  return (
    c.projects +
    c.chatSessions +
    c.galleryImages +
    c.mediaItems +
    c.writingWorks +
    c.projectRepos +
    c.promptTemplates +
    c.agentFolders +
    c.agentConversations
  );
}

function sumRestoreImported(r: BackupRestoreResult): number {
  return (
    r.projectsImported +
    r.chatSessionsImported +
    r.galleryImagesImported +
    r.mediaItemsImported +
    r.writingWorksImported +
    r.projectReposImported +
    r.promptTemplatesImported +
    r.agentFoldersImported +
    r.agentConversationsImported
  );
}

function sumRestoreSkipped(r: BackupRestoreResult): number {
  return (
    r.projectsSkipped +
    r.chatSessionsSkipped +
    r.galleryImagesSkipped +
    r.mediaItemsSkipped +
    r.writingWorksSkipped +
    r.projectReposSkipped +
    r.promptTemplatesSkipped +
    r.agentFoldersSkipped +
    r.agentConversationsSkipped
  );
}

export const BackupRestoreModal: React.FC<BackupRestoreModalProps> = ({
  open,
  initialTab = 'export',
  initialScope = 'all',
  initialProjectId = null,
  onClose,
  onRestored,
}) => {
  if (!open) return null;
  return (
    <BackupRestoreModalBody
      key={`${initialTab}:${initialScope}:${initialProjectId ?? ''}`}
      initialTab={initialTab}
      initialScope={initialScope}
      initialProjectId={initialProjectId}
      onClose={onClose}
      onRestored={onRestored}
    />
  );
};

interface BackupRestoreModalBodyProps {
  initialTab: BackupModalTab;
  initialScope: BackupInitialScope;
  initialProjectId: string | null;
  onClose: () => void;
  onRestored?: () => void;
}

const BackupRestoreModalBody: React.FC<BackupRestoreModalBodyProps> = ({
  initialTab,
  initialScope,
  initialProjectId,
  onClose,
  onRestored,
}) => {
  const { t } = useT();
  const toast = useToast();
  const projects = useWorkspaceStore((s) => s.projects);
  const privacyStatus = useWorkspaceStore((s) => s.privacyStatus);
  const loadProjects = useWorkspaceStore((s) => s.loadProjects);
  const notifyContentChanged = useWorkspaceStore((s) => s.notifyContentChanged);

  const [tab, setTab] = useState<BackupModalTab>(initialTab);
  const [busy, setBusy] = useState(false);

  // 匯出狀態
  const [includeProjectsSection, setIncludeProjectsSection] = useState(
    initialScope !== 'agentHistory',
  );
  const [scopeMode, setScopeMode] = useState<ProjectScopeMode>('all');
  const [includeGeneral, setIncludeGeneral] = useState(true);
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>(() =>
    initialProjectId ? [initialProjectId] : projects.filter((p) => !p.isPrivate).map((p) => p.id),
  );
  const [includePrivateExport, setIncludePrivateExport] = useState(false);
  const [includeChat, setIncludeChat] = useState(true);
  const [includeImages, setIncludeImages] = useState(true);
  const [includeMedia, setIncludeMedia] = useState(true);
  const [includeWriting, setIncludeWriting] = useState(true);
  const [includeRepos, setIncludeRepos] = useState(true);
  const [includePromptTemplates, setIncludePromptTemplates] = useState(
    initialScope !== 'agentHistory',
  );
  const [includeAgentHistoryExport, setIncludeAgentHistoryExport] = useState(
    initialScope !== 'projects',
  );
  const [exportResult, setExportResult] = useState<BackupExportResult | null>(null);

  // 還原狀態
  const [inspected, setInspected] = useState<BackupInspectResult | null>(null);
  const [restoreProjects, setRestoreProjects] = useState(true);
  const [restoreAgentHistory, setRestoreAgentHistory] = useState(true);
  const [restoreIncludePrivate, setRestoreIncludePrivate] = useState(() => privacyStatus.unlocked);
  const [restoreResult, setRestoreResult] = useState<BackupRestoreResult | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const privateProjectCount = useMemo(
    () => projects.filter((p) => p.isPrivate).length,
    [projects],
  );

  const visibleSelectableProjects = useMemo(() => {
    if (privacyStatus.unlocked && includePrivateExport) {
      return projects;
    }
    return projects.filter((p) => !p.isPrivate);
  }, [projects, privacyStatus.unlocked, includePrivateExport]);

  const currentProjectObj = useMemo(
    () => (initialProjectId ? projects.find((p) => p.id === initialProjectId) ?? null : null),
    [initialProjectId, projects],
  );

  const canSelectCurrent =
    initialProjectId === null ||
    Boolean(
      currentProjectObj &&
        (!currentProjectObj.isPrivate || (privacyStatus.unlocked && includePrivateExport)),
    );

  const toggleProjectId = (id: string) => {
    setSelectedProjectIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const buildExportOptions = (): BackupExportOptions => {
    const allowPrivate = privacyStatus.unlocked && includePrivateExport;
    let incProjects = false;
    let incGeneral = false;
    let projectIds: string[] | null = null;

    if (includeProjectsSection) {
      if (scopeMode === 'all') {
        incProjects = true;
        incGeneral = true;
        projectIds = null;
      } else if (scopeMode === 'current') {
        if (initialProjectId === null) {
          incProjects = false;
          incGeneral = true;
          projectIds = [];
        } else {
          incProjects = true;
          incGeneral = false;
          projectIds = [initialProjectId];
        }
      } else {
        incGeneral = includeGeneral;
        const allowedSet = new Set(
          (allowPrivate ? projects : projects.filter((p) => !p.isPrivate)).map((p) => p.id),
        );
        const filtered = selectedProjectIds.filter((id) => allowedSet.has(id));
        incProjects = filtered.length > 0;
        projectIds = filtered;
      }
    }

    return {
      includeProjects: incProjects,
      includeGeneral: incGeneral,
      projectIds,
      includePrivate: allowPrivate,
      includeChat: includeProjectsSection && includeChat,
      includeImages: includeProjectsSection && includeImages,
      includeMedia: includeProjectsSection && includeMedia,
      includeWriting: includeProjectsSection && includeWriting,
      includeRepos: includeProjectsSection && includeRepos,
      includePromptTemplates: includeProjectsSection && includePromptTemplates,
      includeAgentHistory: includeAgentHistoryExport,
    };
  };

  const handleExport = async () => {
    if (busy) return;
    const options = buildExportOptions();
    const anyProjectScope = options.includeProjects || options.includeGeneral;
    const anyProjectType =
      options.includeChat ||
      options.includeImages ||
      options.includeMedia ||
      options.includeWriting ||
      options.includeRepos;
    if (
      !(anyProjectScope && anyProjectType) &&
      !options.includePromptTemplates &&
      !options.includeAgentHistory
    ) {
      toast.error(t('backup.exportNothingSelected'));
      return;
    }

    setBusy(true);
    setExportResult(null);
    try {
      const result = await invoke<BackupExportResult | null>('backup_export', {
        options,
        defaultFilename: buildDefaultFilename(),
      });
      if (!result) return;
      setExportResult(result);
      toast.success(t('backup.exportSuccessToast', { size: formatBytes(result.fileSizeBytes) }));
    } catch (err) {
      toast.error(t('backup.exportFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const handlePickAndInspect = async () => {
    if (busy) return;
    setBusy(true);
    setRestoreResult(null);
    try {
      const result = await invoke<BackupInspectResult | null>('backup_pick_and_inspect');
      if (!result) return;
      setInspected(result);
      const { includes, counts } = result.manifest;
      const hasWorkspace =
        includes.projects ||
        includes.general ||
        includes.promptTemplates ||
        counts.projects > 0 ||
        counts.chatSessions > 0 ||
        counts.galleryImages > 0 ||
        counts.mediaItems > 0 ||
        counts.writingWorks > 0 ||
        counts.projectRepos > 0 ||
        counts.promptTemplates > 0;
      const hasAgent =
        includes.agentHistory || counts.agentConversations > 0 || counts.agentFolders > 0;
      setRestoreProjects(hasWorkspace);
      setRestoreAgentHistory(hasAgent);
      setRestoreIncludePrivate(privacyStatus.unlocked && counts.privateProjects > 0);
    } catch (err) {
      toast.error(t('backup.inspectFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    if (busy || !inspected) return;
    if (!restoreProjects && !restoreAgentHistory) {
      toast.error(t('backup.restoreNothingSelected'));
      return;
    }
    const options: BackupRestoreOptions = {
      includeProjects: restoreProjects,
      includePrivate:
        privacyStatus.unlocked &&
        inspected.manifest.counts.privateProjects > 0 &&
        restoreIncludePrivate,
      includeAgentHistory: restoreAgentHistory,
    };

    setBusy(true);
    setRestoreResult(null);
    try {
      const result = await invoke<BackupRestoreResult>('backup_restore', {
        filePath: inspected.filePath,
        options,
      });
      setRestoreResult(result);
      await loadProjects();
      notifyContentChanged();
      onRestored?.();
      toast.success(
        t('backup.restoreSuccessToast', {
          imported: sumRestoreImported(result),
          skipped: sumRestoreSkipped(result),
        }),
      );
    } catch (err) {
      toast.error(t('backup.restoreFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const inspectedHasWorkspace = inspected
    ? inspected.manifest.includes.projects ||
      inspected.manifest.includes.general ||
      inspected.manifest.includes.promptTemplates ||
      inspected.manifest.counts.projects > 0 ||
      inspected.manifest.counts.chatSessions > 0 ||
      inspected.manifest.counts.galleryImages > 0 ||
      inspected.manifest.counts.mediaItems > 0 ||
      inspected.manifest.counts.writingWorks > 0 ||
      inspected.manifest.counts.projectRepos > 0 ||
      inspected.manifest.counts.promptTemplates > 0
    : false;

  const inspectedHasAgent = inspected
    ? inspected.manifest.includes.agentHistory ||
      inspected.manifest.counts.agentConversations > 0 ||
      inspected.manifest.counts.agentFolders > 0
    : false;

  return (
    <div
      className="confirm-modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <div
        className="confirm-modal backup-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('backup.modalTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          <Archive size={18} color="var(--text-sky)" />
          <h3>{t('backup.modalTitle')}</h3>
          <button
            type="button"
            className="toast-close-btn"
            style={{ marginLeft: 'auto' }}
            disabled={busy}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="backup-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'export'}
            className={`backup-tab-btn ${tab === 'export' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => setTab('export')}
          >
            <Download size={14} />
            <span>{t('backup.tabExport')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'restore'}
            className={`backup-tab-btn ${tab === 'restore' ? 'active' : ''}`}
            disabled={busy}
            onClick={() => setTab('restore')}
          >
            <Upload size={14} />
            <span>{t('backup.tabRestore')}</span>
          </button>
        </div>

        <div className="backup-modal-body">
          {tab === 'export' ? (
            <>
              <div className="backup-section">
                <label className="backup-section-header">
                  <input
                    type="checkbox"
                    checked={includeProjectsSection}
                    disabled={busy}
                    onChange={(e) => setIncludeProjectsSection(e.target.checked)}
                  />
                  <div>
                    <div className="backup-section-title">
                      <Archive size={14} />
                      <span>{t('backup.sectionProjects')}</span>
                    </div>
                    <div className="backup-section-desc">{t('backup.sectionProjectsDesc')}</div>
                  </div>
                </label>

                {includeProjectsSection && (
                  <div className="backup-section-body">
                    <div className="backup-scope-pills">
                      <button
                        type="button"
                        className={`backup-scope-pill ${scopeMode === 'all' ? 'active' : ''}`}
                        disabled={busy}
                        onClick={() => setScopeMode('all')}
                      >
                        {t('backup.scopeAll')}
                      </button>
                      <button
                        type="button"
                        className={`backup-scope-pill ${scopeMode === 'current' ? 'active' : ''}`}
                        disabled={busy || !canSelectCurrent}
                        onClick={() => setScopeMode('current')}
                      >
                        {t('backup.scopeCurrent')}
                      </button>
                      <button
                        type="button"
                        className={`backup-scope-pill ${scopeMode === 'custom' ? 'active' : ''}`}
                        disabled={busy}
                        onClick={() => setScopeMode('custom')}
                      >
                        {t('backup.scopeCustom')}
                      </button>
                    </div>

                    {scopeMode === 'custom' && (
                      <div className="backup-project-checklist">
                        <label className="backup-check-row">
                          <input
                            type="checkbox"
                            checked={includeGeneral}
                            disabled={busy}
                            onChange={(e) => setIncludeGeneral(e.target.checked)}
                          />
                          <span>{t('backup.generalOption')}</span>
                        </label>
                        {visibleSelectableProjects.length === 0 ? (
                          <div className="backup-section-desc" style={{ paddingLeft: 22 }}>
                            {t('backup.noProjectsHint')}
                          </div>
                        ) : (
                          visibleSelectableProjects.map((p) => (
                            <label key={p.id} className="backup-check-row">
                              <input
                                type="checkbox"
                                checked={selectedProjectIds.includes(p.id)}
                                disabled={busy}
                                onChange={() => toggleProjectId(p.id)}
                              />
                              <span>{p.name}</span>
                              {p.isPrivate && (
                                <span className="privacy-inline-badge">
                                  <Lock size={10} />
                                  <span>{t('privacy.badge')}</span>
                                </span>
                              )}
                            </label>
                          ))
                        )}
                      </div>
                    )}

                    <div className="backup-sublabel">{t('backup.contentTypesLabel')}</div>
                    <div className="backup-type-grid">
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includeChat}
                          disabled={busy}
                          onChange={(e) => setIncludeChat(e.target.checked)}
                        />
                        <span>{t('backup.typeChat')}</span>
                      </label>
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includeImages}
                          disabled={busy}
                          onChange={(e) => setIncludeImages(e.target.checked)}
                        />
                        <span>{t('backup.typeImages')}</span>
                      </label>
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includeMedia}
                          disabled={busy}
                          onChange={(e) => setIncludeMedia(e.target.checked)}
                        />
                        <span>{t('backup.typeMedia')}</span>
                      </label>
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includeWriting}
                          disabled={busy}
                          onChange={(e) => setIncludeWriting(e.target.checked)}
                        />
                        <span>{t('backup.typeWriting')}</span>
                      </label>
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includeRepos}
                          disabled={busy}
                          onChange={(e) => setIncludeRepos(e.target.checked)}
                        />
                        <span>{t('backup.typeRepos')}</span>
                      </label>
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={includePromptTemplates}
                          disabled={busy}
                          onChange={(e) => setIncludePromptTemplates(e.target.checked)}
                        />
                        <span>{t('backup.typePromptTemplates')}</span>
                      </label>
                    </div>

                    {includeRepos && (
                      <div className="backup-banner is-info">
                        <Info size={14} />
                        <span>{t('backup.gitExcludedNote')}</span>
                      </div>
                    )}

                    {privacyStatus.unlocked && privateProjectCount > 0 && (
                      <div className="backup-private-box">
                        <label className="backup-check-row">
                          <input
                            type="checkbox"
                            checked={includePrivateExport}
                            disabled={busy}
                            onChange={(e) => setIncludePrivateExport(e.target.checked)}
                          />
                          <span>
                            {t('backup.includePrivateLabel', { count: privateProjectCount })}
                          </span>
                        </label>
                        {includePrivateExport && (
                          <div className="backup-banner is-warning">
                            <AlertTriangle size={14} />
                            <span>{t('backup.privateUnencryptedWarning')}</span>
                          </div>
                        )}
                      </div>
                    )}

                    {!privacyStatus.unlocked && privacyStatus.hasPrivateProjects && (
                      <div className="backup-banner is-info">
                        <Lock size={14} />
                        <span>{t('backup.privateLockedExportHint')}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="backup-section">
                <label className="backup-section-header">
                  <input
                    type="checkbox"
                    checked={includeAgentHistoryExport}
                    disabled={busy}
                    onChange={(e) => setIncludeAgentHistoryExport(e.target.checked)}
                  />
                  <div>
                    <div className="backup-section-title">
                      <History size={14} />
                      <span>{t('backup.sectionAgentHistory')}</span>
                    </div>
                    <div className="backup-section-desc">{t('backup.sectionAgentHistoryDesc')}</div>
                  </div>
                </label>
              </div>

              {exportResult && (
                <div className="backup-result-card" role="status">
                  <div className="backup-result-title">
                    <CheckCircle2 size={15} />
                    <span>{t('backup.exportResultTitle')}</span>
                  </div>
                  <div className="backup-meta-grid">
                    <div className="backup-meta-item" style={{ gridColumn: '1 / -1' }}>
                      <span className="backup-meta-label">{t('backup.exportResultPath')}</span>
                      <span className="backup-meta-value">{exportResult.filePath}</span>
                    </div>
                    <div className="backup-meta-item">
                      <span className="backup-meta-label">{t('backup.exportResultSize')}</span>
                      <span className="backup-meta-value">
                        {formatBytes(exportResult.fileSizeBytes)}
                      </span>
                    </div>
                    <div className="backup-meta-item">
                      <span className="backup-meta-label">{t('backup.exportResultTotal')}</span>
                      <span className="backup-meta-value">
                        {sumExportCounts(exportResult.manifest.counts)}
                      </span>
                    </div>
                  </div>
                  {exportResult.warnings.length > 0 && (
                    <div className="backup-banner is-warning">
                      <AlertTriangle size={14} />
                      <div>
                        <div>
                          {t('backup.warningsTitle', { count: exportResult.warnings.length })}
                        </div>
                        <ul className="backup-warnings-list">
                          {exportResult.warnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              {!inspected ? (
                <div className="backup-pick-box">
                  <FolderOpen size={24} color="var(--text-sky)" />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => void handlePickAndInspect()}
                  >
                    <FolderOpen size={14} />
                    <span>{busy ? t('backup.inspecting') : t('backup.pickFileBtn')}</span>
                  </button>
                  <span>{t('backup.safeMergeNote')}</span>
                </div>
              ) : (
                <>
                  <div className="backup-section">
                    <div className="backup-file-head">
                      <div className="backup-file-name" title={inspected.filePath}>
                        {extractFilename(inspected.filePath)}
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => void handlePickAndInspect()}
                      >
                        {t('backup.changeFileBtn')}
                      </button>
                    </div>

                    <div className="backup-meta-grid">
                      <div className="backup-meta-item">
                        <span className="backup-meta-label">{t('backup.archiveCreatedAt')}</span>
                        <span className="backup-meta-value">
                          {formatTimestamp(inspected.manifest.createdAt)}
                        </span>
                      </div>
                      <div className="backup-meta-item">
                        <span className="backup-meta-label">{t('backup.archiveSize')}</span>
                        <span className="backup-meta-value">
                          {formatBytes(inspected.fileSizeBytes)}
                        </span>
                      </div>
                      <div className="backup-meta-item">
                        <span className="backup-meta-label">{t('backup.archiveVersion')}</span>
                        <span className="backup-meta-value">
                          v{inspected.manifest.formatVersion}
                        </span>
                      </div>
                    </div>

                    <div className="backup-stats-grid">
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countProjects')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.projects}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countChatSessions')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.chatSessions}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countImages')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.galleryImages}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countMedia')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.mediaItems}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countWritings')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.writingWorks}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countRepos')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.projectRepos}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countTemplates')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.promptTemplates}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">{t('backup.countAgentFolders')}</span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.agentFolders}
                        </span>
                      </div>
                      <div className="backup-stat-cell">
                        <span className="backup-stat-label">
                          {t('backup.countAgentConversations')}
                        </span>
                        <span className="backup-stat-value">
                          {inspected.manifest.counts.agentConversations}
                        </span>
                      </div>
                    </div>

                    {inspected.manifest.projects.length > 0 && (
                      <>
                        <div className="backup-sublabel">{t('backup.archiveProjectsList')}</div>
                        <div className="backup-project-pills">
                          {inspected.manifest.projects.map((p) => (
                            <span key={p.id} className="backup-project-pill">
                              {p.isPrivate && <Lock size={10} />}
                              <span>{p.name}</span>
                            </span>
                          ))}
                        </div>
                      </>
                    )}
                  </div>

                  <div className="backup-section">
                    <div className="backup-sublabel">{t('backup.restoreOptionsTitle')}</div>
                    {inspectedHasWorkspace && (
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={restoreProjects}
                          disabled={busy}
                          onChange={(e) => setRestoreProjects(e.target.checked)}
                        />
                        <span>{t('backup.restoreProjectsLabel')}</span>
                      </label>
                    )}
                    {inspectedHasAgent && (
                      <label className="backup-check-row">
                        <input
                          type="checkbox"
                          checked={restoreAgentHistory}
                          disabled={busy}
                          onChange={(e) => setRestoreAgentHistory(e.target.checked)}
                        />
                        <span>{t('backup.restoreAgentHistoryLabel')}</span>
                      </label>
                    )}
                    {inspected.manifest.counts.privateProjects > 0 &&
                      (privacyStatus.unlocked ? (
                        <label className="backup-check-row">
                          <input
                            type="checkbox"
                            checked={restoreIncludePrivate}
                            disabled={busy || !restoreProjects}
                            onChange={(e) => setRestoreIncludePrivate(e.target.checked)}
                          />
                          <span>
                            {t('backup.restoreIncludePrivateLabel', {
                              count: inspected.manifest.counts.privateProjects,
                            })}
                          </span>
                        </label>
                      ) : (
                        <div className="backup-banner is-warning">
                          <Lock size={14} />
                          <span>
                            {t('backup.restorePrivateLockedHint', {
                              count: inspected.manifest.counts.privateProjects,
                            })}
                          </span>
                        </div>
                      ))}

                    <div className="backup-banner is-info">
                      <Info size={14} />
                      <span>{t('backup.safeMergeNote')}</span>
                    </div>
                  </div>
                </>
              )}

              {restoreResult && (
                <div className="backup-result-card" role="status">
                  <div className="backup-result-title">
                    <CheckCircle2 size={15} />
                    <span>{t('backup.restoreResultTitle')}</span>
                  </div>
                  <div className="backup-stats-grid">
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countProjects')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.projectsImported,
                          skipped: restoreResult.projectsSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countChatSessions')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.chatSessionsImported,
                          skipped: restoreResult.chatSessionsSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countImages')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.galleryImagesImported,
                          skipped: restoreResult.galleryImagesSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countMedia')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.mediaItemsImported,
                          skipped: restoreResult.mediaItemsSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countWritings')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.writingWorksImported,
                          skipped: restoreResult.writingWorksSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countRepos')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.projectReposImported,
                          skipped: restoreResult.projectReposSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countTemplates')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.promptTemplatesImported,
                          skipped: restoreResult.promptTemplatesSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">{t('backup.countAgentFolders')}</span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.agentFoldersImported,
                          skipped: restoreResult.agentFoldersSkipped,
                        })}
                      </span>
                    </div>
                    <div className="backup-stat-cell">
                      <span className="backup-stat-label">
                        {t('backup.countAgentConversations')}
                      </span>
                      <span className="backup-stat-value">
                        {t('backup.resultImportedSkipped', {
                          imported: restoreResult.agentConversationsImported,
                          skipped: restoreResult.agentConversationsSkipped,
                        })}
                      </span>
                    </div>
                  </div>
                  {restoreResult.skippedPrivateProjects > 0 && (
                    <div className="backup-banner is-warning">
                      <Lock size={14} />
                      <span>
                        {t('backup.skippedPrivateNotice', {
                          count: restoreResult.skippedPrivateProjects,
                        })}
                      </span>
                    </div>
                  )}
                  {restoreResult.warnings.length > 0 && (
                    <div className="backup-banner is-warning">
                      <AlertTriangle size={14} />
                      <div>
                        <div>
                          {t('backup.warningsTitle', { count: restoreResult.warnings.length })}
                        </div>
                        <ul className="backup-warnings-list">
                          {restoreResult.warnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="backup-modal-footer">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </button>
          {tab === 'export' ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleExport()}
            >
              <Download size={14} />
              <span>{busy ? t('backup.exporting') : t('backup.exportAction')}</span>
            </button>
          ) : (
            inspected && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleRestore()}
              >
                <Upload size={14} />
                <span>{busy ? t('backup.restoring') : t('backup.restoreAction')}</span>
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
};
