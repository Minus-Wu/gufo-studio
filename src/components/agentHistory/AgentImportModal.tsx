import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { FolderOpen, FolderPlus, RefreshCw, X } from 'lucide-react';
import type {
  AgentFolder,
  AgentImportCandidate,
  AgentImportResult,
  AgentImportScan,
  AgentSource,
} from '../../types';
import {
  AGENT_SOURCES,
  agentSourceLabelKey,
  defaultImportSelection,
  flattenFolderOptions,
  pathBasename,
} from '../../utils/agentHistory';
import { formatRelativeTime } from '../../utils/formatTime';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';
import { AgentFolderModal } from './AgentFolderModal';

const LEGACY_SOURCE_DIR_KEY = 'gufo.agentImport.sourceDir';
const LAST_SOURCE_STORAGE_KEY = 'gufo.agentImport.lastSource';

function sourceDirStorageKey(source: AgentSource): string {
  return `gufo.agentImport.sourceDir.${source}`;
}

function readSavedSource(): AgentSource {
  try {
    const raw = window.localStorage.getItem(LAST_SOURCE_STORAGE_KEY);
    if (raw && (AGENT_SOURCES as readonly string[]).includes(raw)) {
      return raw as AgentSource;
    }
  } catch {
    // 忽略 localStorage 讀取失敗
  }
  return 'antigravity';
}

function readSavedSourceDir(source: AgentSource): string {
  try {
    const val = window.localStorage.getItem(sourceDirStorageKey(source));
    if (val && val.trim()) return val;
    if (source === 'antigravity') {
      return window.localStorage.getItem(LEGACY_SOURCE_DIR_KEY) ?? '';
    }
  } catch {
    // 忽略 localStorage 讀取失敗
  }
  return '';
}

function saveSourceDir(source: AgentSource, dir: string): void {
  try {
    window.localStorage.setItem(sourceDirStorageKey(source), dir);
    if (source === 'antigravity') {
      window.localStorage.setItem(LEGACY_SOURCE_DIR_KEY, dir);
    }
  } catch {
    // 忽略 localStorage 寫入失敗
  }
}

interface AgentImportModalProps {
  folders: AgentFolder[];
  defaultFolderId?: string | null;
  onFoldersChanged: () => void;
  onClose: () => void;
  onImported: () => void;
}

export const AgentImportModal: React.FC<AgentImportModalProps> = ({
  folders,
  defaultFolderId = null,
  onFoldersChanged,
  onClose,
  onImported,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [source, setSource] = useState<AgentSource>(() => readSavedSource());
  const [sourceDir, setSourceDir] = useState(() => readSavedSourceDir(readSavedSource()));
  const [targetFolderId, setTargetFolderId] = useState<string>(defaultFolderId ?? '');
  const [extraFolders, setExtraFolders] = useState<AgentFolder[]>([]);
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<AgentImportCandidate[] | null>(null);
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [forceReimport, setForceReimport] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const needsDefaultDirRef = React.useRef(!sourceDir.trim());
  const initialSourceRef = React.useRef(source);

  const mergedFolders = useMemo(() => {
    const map = new Map<string, AgentFolder>();
    for (const f of folders) map.set(f.id, f);
    for (const f of extraFolders) map.set(f.id, f);
    return Array.from(map.values());
  }, [extraFolders, folders]);

  const folderOptions = useMemo(() => flattenFolderOptions(mergedFolders), [mergedFolders]);

  useEffect(() => {
    if (!needsDefaultDirRef.current) return;
    let active = true;
    invoke<string>('agent_import_default_source', { source: initialSourceRef.current })
      .then((dir) => {
        if (active && dir) {
          setSourceDir((prev) => (prev.trim() ? prev : dir));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleChangeSource = (nextSource: AgentSource) => {
    setSource(nextSource);
    setCandidates(null);
    setWarning(null);
    setSelected(new Set());
    try {
      window.localStorage.setItem(LAST_SOURCE_STORAGE_KEY, nextSource);
    } catch {
      // 忽略 localStorage 寫入失敗
    }
    const saved = readSavedSourceDir(nextSource);
    if (saved.trim()) {
      setSourceDir(saved);
      return;
    }
    setSourceDir('');
    invoke<string>('agent_import_default_source', { source: nextSource })
      .then((dir) => {
        if (dir) setSourceDir((prev) => (prev.trim() ? prev : dir));
      })
      .catch(() => {});
  };

  const visibleCandidates = useMemo(() => {
    if (!candidates) return [];
    return includeSubagents ? candidates : candidates.filter((c) => !c.isSubagent);
  }, [candidates, includeSubagents]);

  const handlePickFolder = async () => {
    try {
      const picked = await invoke<string | null>('select_folder', {
        title: t('agentHistory.pickFolderTitle'),
        defaultPath: sourceDir || undefined,
        absolute: true,
      });
      if (picked) {
        setSourceDir(picked);
        saveSourceDir(source, picked);
      }
    } catch (err) {
      toast.error(t('agentHistory.scanFailed', { error: String(err) }));
    }
  };

  const handleScan = async () => {
    const trimmed = sourceDir.trim();
    if (!trimmed) return;
    setScanning(true);
    setWarning(null);
    saveSourceDir(source, trimmed);
    try {
      const res = await invoke<AgentImportScan>('agent_import_scan', {
        source,
        sourceDir: trimmed,
      });
      setCandidates(res.candidates);
      setWarning(res.warning ?? null);
      setSelected(new Set(defaultImportSelection(res.candidates, includeSubagents)));
    } catch (err) {
      toast.error(t('agentHistory.scanFailed', { error: String(err) }));
    } finally {
      setScanning(false);
    }
  };

  const toggleItem = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAll = () => {
    setSelected(new Set(visibleCandidates.map((c) => c.sourceId)));
  };

  const handleDeselectAll = () => {
    setSelected(new Set());
  };

  const handleImport = async () => {
    const ids = Array.from(selected);
    if (ids.length === 0 || importing) return;
    setImporting(true);
    const hasUnchangedSelected =
      candidates?.some((c) => selected.has(c.sourceId) && c.alreadyImported && !c.needsUpdate) ??
      false;
    try {
      const res = await invoke<AgentImportResult>('agent_import_run', {
        source,
        sourceDir: sourceDir.trim(),
        sourceIds: ids,
        folderId: targetFolderId || null,
        force: forceReimport || hasUnchangedSelected,
      });
      toast.success(
        t('agentHistory.importSummary', {
          imported: res.imported,
          updated: res.updated,
          unchanged: res.unchanged,
          failed: res.failed.length,
        }),
      );
      if (res.failed.length > 0) {
        toast.error(
          t('agentHistory.importFailedDetail', {
            details: res.failed.slice(0, 3).join('；'),
          }),
        );
      }
      onImported();
      onClose();
    } catch (err) {
      toast.error(t('agentHistory.importError', { error: String(err) }));
    } finally {
      setImporting(false);
    }
  };

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div
      className="modal-overlay agent-history-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('agentHistory.importModalTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !importing) onClose();
      }}
    >
      <div className="modal-card agent-history-modal">
        <div className="agent-history-modal-header">
          <h3>{t('agentHistory.importModalTitle')}</h3>
          <button
            type="button"
            className="btn-icon"
            aria-label={t('common.close')}
            disabled={importing}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="agent-history-modal-body">
          <label className="agent-history-field-label" htmlFor="agent-import-source-type">
            {t('agentHistory.sourceTypeLabel')}
          </label>
          <select
            id="agent-import-source-type"
            className="agent-history-input"
            value={source}
            disabled={scanning || importing}
            onChange={(e) => handleChangeSource(e.target.value as AgentSource)}
          >
            {AGENT_SOURCES.map((s) => (
              <option key={s} value={s}>
                {t(agentSourceLabelKey(s))}
              </option>
            ))}
          </select>

          <label className="agent-history-field-label" htmlFor="agent-import-source-dir">
            {t('agentHistory.sourceDirLabel')}
          </label>
          <div className="agent-history-source-row">
            <input
              id="agent-import-source-dir"
              type="text"
              className="agent-history-input"
              value={sourceDir}
              onChange={(e) => setSourceDir(e.target.value)}
              disabled={scanning || importing}
            />
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handlePickFolder}
              disabled={scanning || importing}
            >
              <FolderOpen size={14} />
              <span>{t('agentHistory.pickFolderBtn')}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleScan}
              disabled={!sourceDir.trim() || scanning || importing}
            >
              <RefreshCw size={14} />
              <span>{scanning ? t('agentHistory.scanning') : t('agentHistory.scanBtn')}</span>
            </button>
          </div>

          <label className="agent-history-field-label" htmlFor="agent-import-target-folder">
            {t('agentHistory.importTargetFolderLabel')}
          </label>
          <div className="agent-history-source-row">
            <select
              id="agent-import-target-folder"
              className="agent-history-input"
              value={targetFolderId}
              disabled={importing}
              onChange={(e) => setTargetFolderId(e.target.value)}
            >
              <option value="">{t('agentHistory.unclassifiedOption')}</option>
              {folderOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.pathLabel}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={importing}
              onClick={() => setShowCreateFolder(true)}
            >
              <FolderPlus size={14} />
              <span>{t('agentHistory.newFolderBtn')}</span>
            </button>
          </div>

          {warning && <div className="agent-history-warning">{warning}</div>}

          {candidates !== null && (
            <>
              <div className="agent-history-scan-toolbar">
                <div className="agent-history-scan-toggles">
                  <label className="agent-history-checkbox-label">
                    <input
                      type="checkbox"
                      checked={includeSubagents}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setIncludeSubagents(next);
                        setSelected(new Set(defaultImportSelection(candidates, next)));
                      }}
                    />
                    <span>{t('agentHistory.showSubagents')}</span>
                  </label>
                  <label className="agent-history-checkbox-label">
                    <input
                      type="checkbox"
                      checked={forceReimport}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setForceReimport(next);
                        if (next) {
                          setSelected(new Set(visibleCandidates.map((c) => c.sourceId)));
                        } else {
                          setSelected(new Set(defaultImportSelection(candidates, includeSubagents)));
                        }
                      }}
                    />
                    <span>{t('agentHistory.forceReimport')}</span>
                  </label>
                </div>
                <div className="agent-history-scan-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleSelectAll}
                    disabled={importing || visibleCandidates.length === 0}
                  >
                    {t('agentHistory.selectAll')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={handleDeselectAll}
                    disabled={importing || selected.size === 0}
                  >
                    {t('agentHistory.deselectAll')}
                  </button>
                </div>
              </div>

              {visibleCandidates.length === 0 ? (
                <div className="agent-history-empty-inline">{t('agentHistory.noCandidates')}</div>
              ) : (
                <div className="agent-history-candidate-list">
                  {visibleCandidates.map((c) => {
                    const checked = selected.has(c.sourceId);
                    return (
                      <label key={c.sourceId} className="agent-history-candidate-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleItem(c.sourceId)}
                          disabled={importing}
                        />
                        <div className="agent-history-candidate-info">
                          <div className="agent-history-candidate-top">
                            <span className="agent-history-candidate-title">{c.title}</span>
                            <div className="agent-history-badges">
                              {!c.alreadyImported && (
                                <span className="agent-history-badge badge-new">
                                  {t('agentHistory.statusNew')}
                                </span>
                              )}
                              {c.alreadyImported && c.needsUpdate && (
                                <span className="agent-history-badge badge-updated">
                                  {t('agentHistory.statusUpdated')}
                                </span>
                              )}
                              {c.alreadyImported && !c.needsUpdate && (
                                <span className="agent-history-badge">
                                  {t('agentHistory.statusImported')}
                                </span>
                              )}
                              {c.isSubagent && (
                                <span className="agent-history-badge badge-subagent">
                                  {t('agentHistory.statusSubagent')}
                                </span>
                              )}
                              {c.sourceKind === 'fts' && (
                                <span className="agent-history-badge badge-fts">
                                  {t('agentHistory.sourceFts')}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="agent-history-candidate-meta">
                            {c.lastActivityAt > 0 && (
                              <span>{formatRelativeTime(c.lastActivityAt)}</span>
                            )}
                            <span>{formatBytes(c.size)}</span>
                            {c.workspacePaths.length > 0 && (
                              <span title={c.workspacePaths.join('\n')}>
                                {pathBasename(c.workspacePaths[0])}
                              </span>
                            )}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        <div className="agent-history-modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={importing}
          >
            {t('agentHistory.cancelBtn')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleImport}
            disabled={selected.size === 0 || importing}
          >
            {importing
              ? t('agentHistory.importing')
              : t('agentHistory.importSelected', { count: selected.size })}
          </button>
        </div>
      </div>

      {showCreateFolder && (
        <AgentFolderModal
          folders={mergedFolders}
          defaultParentId={targetFolderId || null}
          onClose={() => setShowCreateFolder(false)}
          onSaved={(created) => {
            setExtraFolders((prev) => [...prev, created]);
            setTargetFolderId(created.id);
            onFoldersChanged();
          }}
        />
      )}
    </div>
  );
};
