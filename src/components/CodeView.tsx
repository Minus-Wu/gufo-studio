import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode,
  Folder,
  FolderOpen,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  CodeCommandResult,
  CodeEditPreview,
  CodeFileEntry,
  CodeGitInfo,
  CodeListFilesResult,
  CodeReadFileResult,
  CodeSearchResult,
  CodeWriteResult,
  PendingCodeToChat,
} from '../types';
import {
  buildFileTree,
  CodeTreeNode,
  detectWorkspacePresets,
  formatCommandErrorForChat,
  formatGitReviewForChat,
} from '../utils/codeTree';
import { isImeComposing } from '../utils/keyboard';
import { useT } from '../utils/useI18n';
import { CodeCommandRunner } from './code/CodeCommandRunner';
import { CodeDiffView } from './code/CodeDiffView';
import { CodeFileViewer } from './code/CodeFileViewer';
import { useToast } from './ToastProvider';
import { WorkspaceScope } from './workspace/workspaceTabs';

interface CodeViewProps extends WorkspaceScope {
  onSendToChat: (payload: Omit<PendingCodeToChat, 'id'>) => void;
}

type SidebarTab = 'files' | 'search' | 'git';

/** 程式開發工作台：檔案樹瀏覽、檢視/編輯/Diff、全專案搜尋、Git 狀態與指令執行。 */
export const CodeView: React.FC<CodeViewProps> = ({
  projectId = null,
  incognito = false,
  onSendToChat,
}) => {
  const { t } = useT();
  const toast = useToast();
  const projects = useWorkspaceStore((s) => s.projects);
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const project = projects.find((p) => p.id === projectId);

  // 無痕模式或「一般」時僅保留於記憶體，絕不寫入專案資料庫
  const [localWorkspacePath, setLocalWorkspacePath] = useState('');
  const workspacePath =
    !incognito && project ? project.workspacePath || '' : localWorkspacePath;

  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files');
  const [files, setFiles] = useState<CodeFileEntry[]>([]);
  const [filesTruncated, setFilesTruncated] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<CodeSearchResult | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  const [gitInfo, setGitInfo] = useState<CodeGitInfo | null>(null);
  const [isLoadingGit, setIsLoadingGit] = useState(false);
  const [showingGitDiff, setShowingGitDiff] = useState(false);

  const [openFile, setOpenFile] = useState<CodeReadFileResult | null>(null);
  const [fileDraft, setFileDraft] = useState('');
  const [isSavingFile, setIsSavingFile] = useState(false);
  const [diffPreview, setDiffPreview] = useState<CodeEditPreview | null>(null);

  const [isRunningCmd, setIsRunningCmd] = useState(false);
  const [lastCmdResult, setLastCmdResult] = useState<CodeCommandResult | null>(null);

  const isDirty = openFile !== null && fileDraft !== openFile.content;

  const loadWorkspaceFiles = useCallback(
    async (root: string, query?: string) => {
      if (!root.trim()) return;
      setIsLoadingFiles(true);
      try {
        const res = await invoke<CodeListFilesResult>('code_list_files', {
          workspaceRoot: root,
          subdir: null,
          maxDepth: 6,
          maxEntries: 500,
          query: query?.trim() || null,
        });
        setFiles(res.entries);
        setFilesTruncated(res.truncated);
      } catch (err: unknown) {
        toast.error(String(err));
      } finally {
        setIsLoadingFiles(false);
      }
    },
    [toast],
  );

  const loadGitInfo = useCallback(async (root: string, includeDiff = false, diffPath?: string) => {
    if (!root.trim()) return;
    setIsLoadingGit(true);
    try {
      const info = await invoke<CodeGitInfo>('code_git_info', {
        workspaceRoot: root,
        includeDiff,
        diffPath: diffPath || null,
      });
      setGitInfo(info);
    } catch {
      setGitInfo(null);
    } finally {
      setIsLoadingGit(false);
    }
  }, []);

  useEffect(() => {
    if (!workspacePath.trim()) return;
    let cancelled = false;
    invoke<CodeListFilesResult>('code_list_files', {
      workspaceRoot: workspacePath,
      subdir: null,
      maxDepth: 6,
      maxEntries: 500,
      query: null,
    })
      .then((res) => {
        if (cancelled) return;
        setFiles(res.entries);
        setFilesTruncated(res.truncated);
      })
      .catch((err: unknown) => {
        if (!cancelled) toast.error(String(err));
      });
    invoke<CodeGitInfo>('code_git_info', {
      workspaceRoot: workspacePath,
      includeDiff: false,
      diffPath: null,
    })
      .then((info) => {
        if (!cancelled) setGitInfo(info);
      })
      .catch(() => {
        if (!cancelled) setGitInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [toast, workspacePath]);

  const handlePickFolder = async () => {
    try {
      const picked = await invoke<string | null>('select_folder', {
        title: t('code.pickFolderTitle'),
        defaultPath: workspacePath || null,
        absolute: true,
      });
      if (!picked) return;
      if (picked !== workspacePath) {
        setFiles([]);
        setGitInfo(null);
        setOpenFile(null);
        setDiffPreview(null);
        setSearchResult(null);
        setShowingGitDiff(false);
      }
      if (!incognito && project) {
        await updateProject(project.id, {
          name: project.name,
          instructions: project.instructions,
          incognitoDefault: project.incognitoDefault,
          workspacePath: picked,
        });
        toast.success(t('code.boundToProject', { name: project.name }));
      } else {
        setLocalWorkspacePath(picked);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleOpenFile = async (relPath: string) => {
    if (!workspacePath.trim()) return;
    try {
      const res = await invoke<CodeReadFileResult>('code_read_file', {
        workspaceRoot: workspacePath,
        path: relPath,
        startLine: 1,
        endLine: 500,
      });
      setShowingGitDiff(false);
      setDiffPreview(null);
      setOpenFile(res);
      setFileDraft(res.content);
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleSaveFile = async () => {
    if (!openFile || !workspacePath.trim() || !isDirty) return;
    setIsSavingFile(true);
    try {
      await invoke<CodeWriteResult>('code_write_file', {
        workspaceRoot: workspacePath,
        path: openFile.path,
        content: fileDraft,
      });
      setOpenFile({ ...openFile, content: fileDraft, totalLines: fileDraft.split('\n').length });
      setDiffPreview(null);
      toast.success(t('code.savedFile', { path: openFile.path }));
      void loadGitInfo(workspacePath, false);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsSavingFile(false);
    }
  };

  const handleRequestDiff = async () => {
    if (!openFile || !workspacePath.trim()) return;
    try {
      const preview = await invoke<CodeEditPreview>('code_preview_write', {
        workspaceRoot: workspacePath,
        path: openFile.path,
        content: fileDraft,
      });
      setDiffPreview(preview);
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleSearch = async () => {
    if (!workspacePath.trim() || !searchQuery.trim()) return;
    setIsSearching(true);
    try {
      const res = await invoke<CodeSearchResult>('code_search', {
        workspaceRoot: workspacePath,
        query: searchQuery.trim(),
        subdir: null,
        caseSensitive: false,
        fileExt: null,
        maxResults: 100,
      });
      setSearchResult(res);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsSearching(false);
    }
  };

  const handleOpenGitDiff = async (diffPath?: string) => {
    if (!workspacePath.trim()) return;
    setShowingGitDiff(true);
    await loadGitInfo(workspacePath, true, diffPath);
  };

  const handleRunCommand = async (command: string, timeoutSecs: number) => {
    if (!workspacePath.trim()) return;
    setIsRunningCmd(true);
    try {
      const res = await invoke<CodeCommandResult>('code_run_command', {
        workspaceRoot: workspacePath,
        command,
        timeoutSecs,
      });
      setLastCmdResult(res);
      void loadGitInfo(workspacePath, false);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsRunningCmd(false);
    }
  };

  const handleSendOpenFileToChat = () => {
    if (!openFile) return;
    const text = isDirty ? fileDraft : openFile.content;
    onSendToChat({
      attachments: [
        {
          id: `code-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: openFile.path,
          mimeType: 'text/plain',
          size: text.length,
          content: text,
          truncated: openFile.truncated,
        },
      ],
    });
  };

  const gitStatusMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of gitInfo?.entries ?? []) {
      map.set(entry.path, entry.status);
    }
    return map;
  }, [gitInfo]);

  const filteredEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase();
    if (!q) return files;
    return files.filter((e) => !e.isDir && e.path.toLowerCase().includes(q));
  }, [fileFilter, files]);

  const treeNodes = useMemo(() => buildFileTree(filteredEntries), [filteredEntries]);
  const presets = useMemo(() => detectWorkspacePresets(files), [files]);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderTree = (nodes: CodeTreeNode[], level = 0): React.ReactNode =>
    nodes.map(({ entry, children }) => {
      const isExpanded = fileFilter.trim().length > 0 || expandedDirs.has(entry.path);
      const gitStatus = gitStatusMap.get(entry.path);
      if (entry.isDir) {
        return (
          <div key={entry.path}>
            <button
              type="button"
              className="code-tree-row"
              style={{ paddingLeft: 10 + level * 14 }}
              onClick={() => toggleDir(entry.path)}
            >
              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Folder size={13} color="var(--text-amber)" />
              <span className="code-tree-name">{entry.name}</span>
            </button>
            {isExpanded && children.length > 0 && renderTree(children, level + 1)}
          </div>
        );
      }
      const active = openFile?.path === entry.path && !showingGitDiff;
      return (
        <button
          key={entry.path}
          type="button"
          className={`code-tree-row ${active ? 'active' : ''}`}
          style={{ paddingLeft: 24 + level * 14 }}
          title={entry.path}
          onClick={() => void handleOpenFile(entry.path)}
        >
          <FileCode size={13} color="var(--text-sky)" />
          <span className="code-tree-name">{entry.name}</span>
          {gitStatus && <span className={`code-git-badge status-${gitStatus.replace('?', 'u')}`}>{gitStatus}</span>}
        </button>
      );
    });

  if (!workspacePath.trim()) {
    return (
      <div className="code-empty-workspace">
        <div className="code-empty-card">
          <Code2 size={32} color="var(--text-cyan)" />
          <h2>{t('code.emptyTitle')}</h2>
          <p>
            {incognito
              ? t('code.emptyDescIncognito')
              : project
              ? t('code.emptyDescProject', { name: project.name })
              : t('code.emptyDescGeneral')}
          </p>
          <button type="button" className="btn btn-primary" onClick={() => void handlePickFolder()}>
            <FolderOpen size={15} />
            <span>{t('code.selectFolder')}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="code-workbench">
      <header className="code-topbar">
        <div className="code-topbar-left">
          <FolderOpen size={15} color="var(--text-cyan)" />
          <span className="code-root-path selectable" title={workspacePath}>
            {workspacePath}
          </span>
          {gitInfo?.isGitRepo && (
            <button
              type="button"
              className="code-branch-pill"
              onClick={() => {
                setSidebarTab('git');
                void handleOpenGitDiff();
              }}
            >
              <GitBranch size={12} />
              <span>{gitInfo.branch}</span>
              {gitInfo.entries.length > 0 && (
                <span className="code-branch-count">{gitInfo.entries.length}</span>
              )}
            </button>
          )}
        </div>
        <div className="code-topbar-right">
          <button
            type="button"
            className="btn-secondary-sm"
            onClick={() => {
              void loadWorkspaceFiles(workspacePath);
              void loadGitInfo(workspacePath, showingGitDiff);
            }}
          >
            <RefreshCw size={12} />
            <span>{t('common.refresh')}</span>
          </button>
          <button type="button" className="btn-secondary-sm" onClick={() => void handlePickFolder()}>
            <FolderOpen size={12} />
            <span>{t('code.changeFolder')}</span>
          </button>
        </div>
      </header>

      <div className="code-main-split">
        <aside className="code-sidebar">
          <div className="code-sidebar-tabs" role="tablist" aria-label={t('code.sidebarAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'files'}
              className={`code-sidebar-tab ${sidebarTab === 'files' ? 'active' : ''}`}
              onClick={() => setSidebarTab('files')}
            >
              {t('code.tabFiles')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'search'}
              className={`code-sidebar-tab ${sidebarTab === 'search' ? 'active' : ''}`}
              onClick={() => setSidebarTab('search')}
            >
              {t('code.tabSearch')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'git'}
              className={`code-sidebar-tab ${sidebarTab === 'git' ? 'active' : ''}`}
              onClick={() => {
                setSidebarTab('git');
                void loadGitInfo(workspacePath, false);
              }}
            >
              Git{gitInfo?.entries.length ? ` (${gitInfo.entries.length})` : ''}
            </button>
          </div>

          {sidebarTab === 'files' && (
            <div className="code-sidebar-pane">
              <div className="code-sidebar-filter">
                <input
                  type="text"
                  className="form-input"
                  value={fileFilter}
                  placeholder={t('code.filterPlaceholder')}
                  onChange={(e) => setFileFilter(e.target.value)}
                />
              </div>
              <div className="code-tree-list">
                {isLoadingFiles ? (
                  <div className="code-sidebar-hint">
                    <Loader2 size={14} className="spin-icon" /> {t('common.loading')}
                  </div>
                ) : treeNodes.length === 0 ? (
                  <div className="code-sidebar-hint">{t('code.emptyFiles')}</div>
                ) : (
                  renderTree(treeNodes)
                )}
                {filesTruncated && (
                  <div className="code-sidebar-hint">{t('code.filesTruncated')}</div>
                )}
              </div>
            </div>
          )}

          {sidebarTab === 'search' && (
            <div className="code-sidebar-pane">
              <div className="code-sidebar-filter" style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  className="form-input"
                  value={searchQuery}
                  placeholder={t('code.searchPlaceholder')}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSearch();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ padding: '0 10px', flexShrink: 0 }}
                  disabled={isSearching || !searchQuery.trim()}
                  onClick={() => void handleSearch()}
                  aria-label={t('code.tabSearch')}
                >
                  {isSearching ? <Loader2 size={13} className="spin-icon" /> : <Search size={13} />}
                </button>
              </div>
              <div className="code-tree-list">
                {searchResult ? (
                  searchResult.matches.length === 0 ? (
                    <div className="code-sidebar-hint">{t('code.noMatches')}</div>
                  ) : (
                    searchResult.matches.map((m, idx) => (
                      <button
                        key={`${m.path}:${m.line}:${idx}`}
                        type="button"
                        className="code-search-hit"
                        onClick={() => void handleOpenFile(m.path)}
                      >
                        <div className="code-search-hit-path">
                          {m.path}:{m.line}
                        </div>
                        <div className="code-search-hit-preview">{m.preview.trim()}</div>
                      </button>
                    ))
                  )
                ) : (
                  <div className="code-sidebar-hint">{t('code.searchHint')}</div>
                )}
              </div>
            </div>
          )}

          {sidebarTab === 'git' && (
            <div className="code-sidebar-pane">
              <div className="code-git-actions">
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={!gitInfo?.isGitRepo}
                  onClick={() => void handleOpenGitDiff()}
                >
                  {t('code.viewAllDiff')}
                </button>
                <button
                  type="button"
                  className="btn-secondary-sm"
                  disabled={!gitInfo?.isGitRepo}
                  onClick={() => {
                    if (!gitInfo) return;
                    onSendToChat({ prompt: formatGitReviewForChat(gitInfo) });
                  }}
                >
                  <MessageSquarePlus size={12} />
                  <span>{t('code.aiReview')}</span>
                </button>
              </div>
              <div className="code-tree-list">
                {isLoadingGit ? (
                  <div className="code-sidebar-hint">
                    <Loader2 size={14} className="spin-icon" /> {t('common.loading')}
                  </div>
                ) : !gitInfo?.isGitRepo ? (
                  <div className="code-sidebar-hint">{t('code.notGitRepo')}</div>
                ) : gitInfo.entries.length === 0 ? (
                  <div className="code-sidebar-hint">{t('code.cleanWorkingTree')}</div>
                ) : (
                  gitInfo.entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="code-tree-row"
                      onClick={() => void handleOpenGitDiff(entry.path)}
                    >
                      <span className={`code-git-badge status-${entry.status.replace('?', 'u')}`}>
                        {entry.status}
                      </span>
                      <span className="code-tree-name">{entry.path}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}
        </aside>

        <div className="code-content-col">
          <div className="code-editor-slot">
            {showingGitDiff ? (
              <div className="code-viewer-panel">
                <div className="code-viewer-toolbar">
                  <div className="code-viewer-title">
                    <GitBranch size={14} color="var(--text-cyan)" />
                    <span className="code-viewer-path">
                      Git Diff · {gitInfo?.branch || ''}
                    </span>
                    {gitInfo?.diffTruncated && (
                      <span className="code-line-meta">{t('code.truncatedHint')}</span>
                    )}
                  </div>
                  <div className="code-viewer-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => {
                        if (!gitInfo) return;
                        onSendToChat({ prompt: formatGitReviewForChat(gitInfo) });
                      }}
                    >
                      <MessageSquarePlus size={12} />
                      <span>{t('code.aiReview')}</span>
                    </button>
                    {openFile && (
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        onClick={() => setShowingGitDiff(false)}
                      >
                        {t('code.backToFile')}
                      </button>
                    )}
                  </div>
                </div>
                <div className="code-viewer-body">
                  <CodeDiffView
                    diff={gitInfo?.diff || ''}
                    emptyText={t('code.noGitDiff')}
                    maxHeight="100%"
                  />
                </div>
              </div>
            ) : openFile ? (
              <CodeFileViewer
                key={openFile.path}
                path={openFile.path}
                content={openFile.content}
                draft={fileDraft}
                isDirty={isDirty}
                isSaving={isSavingFile}
                totalLines={openFile.totalLines}
                truncated={openFile.truncated}
                diffPreview={diffPreview}
                onDraftChange={setFileDraft}
                onSave={() => void handleSaveFile()}
                onDiscard={() => {
                  setFileDraft(openFile.content);
                  setDiffPreview(null);
                }}
                onRequestDiff={() => void handleRequestDiff()}
                onCloseDiff={() => setDiffPreview(null)}
                onSendToChat={handleSendOpenFileToChat}
              />
            ) : (
              <div className="code-placeholder">{t('code.selectFileHint')}</div>
            )}
          </div>

          <CodeCommandRunner
            presets={presets}
            isRunning={isRunningCmd}
            lastResult={lastCmdResult}
            onRun={(cmd, timeout) => void handleRunCommand(cmd, timeout)}
            onAskAiToFix={(cmd, res) =>
              onSendToChat({ prompt: formatCommandErrorForChat(cmd, res) })
            }
          />
        </div>
      </div>
    </div>
  );
};
