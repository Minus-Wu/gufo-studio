import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Code2,
  Database,
  Download,
  FileCode,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  History,
  Link2,
  Loader2,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { INITIAL_STATUS } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  ChatReasoningEffort,
  CodeCheckerOption,
  CodeCheckpointRestorePreview,
  CodeCheckpointRestoreResult,
  CodeCheckpointSummary,
  CodeCommandResult,
  CodeDiagnostic,
  CodeDiagnosticsReport,
  CodeEditPreview,
  CodeFileEntry,
  CodeGitInfo,
  CodeIndexStatus,
  CodeIndexSyncResult,
  CodeListFilesResult,
  CodeReadFileResult,
  CodeSearchResult,
  CodeTaskExitEvent,
  CodeTaskLine,
  CodeTaskOutputEvent,
  CodeTaskOutputPage,
  CodeTaskSummary,
  CodeWriteResult,
  GitBranchListResult,
  GitRemoteSyncResult,
  KnowledgeBaseSummary,
  MessageImage,
  PendingCodeToChat,
  ProjectRepo,
  RagConfig,
  RagSearchResponse,
  ServerStatus,
  WebSearchConfig,
} from '../types';
import {
  buildFileTree,
  CodeTreeNode,
  detectWorkspacePresets,
  formatCommandErrorForChat,
  formatDiagnosticsForChat,
  formatGitReviewForChat,
} from '../utils/codeTree';
import { isImeComposing } from '../utils/keyboard';
import { useT } from '../utils/useI18n';
import { CodeAgentChat, CodeAgentInjection } from './code/CodeAgentChat';
import { CodeCheckpointsPane } from './code/CodeCheckpointsPane';
import { CodeCommandRunner, RunnerPaneTab } from './code/CodeCommandRunner';
import { CodeDiffView } from './code/CodeDiffView';
import { CodeFileViewer } from './code/CodeFileViewer';
import { CodeRestorePreviewPane } from './code/CodeRestorePreviewPane';
import { AddRepoTab, RepoManagerModal } from './code/RepoManagerModal';
import { useConfirm, useToast } from './ToastProvider';
import { WorkspaceScope } from './workspace/workspaceTabs';

interface CodeViewProps extends WorkspaceScope {
  isSplitView?: boolean;
  onToggleSplitView?: () => void;
  onSendToChat?: (payload: Omit<PendingCodeToChat, 'id'>) => void;
  pendingImageToCode?: { id: number; image: MessageImage } | null;
  onConsumedImageToCode?: () => void;
  status?: ServerStatus;
  modelFamily?: string;
  contextWindow?: number;
  defaultThink?: 'off' | 'on' | 'auto';
  defaultReasoningEffort?: ChatReasoningEffort;
  defaultTemperature?: number;
  projectInstructions?: string;
  kbList?: KnowledgeBaseSummary[];
  ragConfig?: RagConfig;
  webSearchConfig?: WebSearchConfig;
  onStartServer?: () => void;
}

type SidebarTab = 'files' | 'search' | 'git' | 'checkpoints';
type WorkbenchTab = SidebarTab | 'terminal';
type SearchMode = 'keyword' | 'semantic';

/** 程式開發工作台：OpenCode 風格專屬程式對話為主畫面，傳統 IDE 功能收合於右側次要抽屜。 */
export const CodeView: React.FC<CodeViewProps> = ({
  projectId = null,
  incognito = false,
  onSendToChat,
  pendingImageToCode,
  onConsumedImageToCode,
  status = INITIAL_STATUS,
  modelFamily = '',
  contextWindow = 0,
  defaultThink = 'on',
  defaultReasoningEffort = 'auto',
  defaultTemperature = 0.7,
  projectInstructions = '',
  kbList = [],
  ragConfig,
  webSearchConfig,
  onStartServer,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const projects = useWorkspaceStore((s) => s.projects);
  const projectRepos = useWorkspaceStore((s) => s.projectRepos);
  const activeRepoIdByProject = useWorkspaceStore((s) => s.activeRepoIdByProject);
  const setActiveRepoId = useWorkspaceStore((s) => s.setActiveRepoId);
  const loadProjectRepos = useWorkspaceStore((s) => s.loadProjectRepos);
  const openRequest = useWorkspaceStore((s) => s.openRequest);
  const setOpenRequest = useWorkspaceStore((s) => s.setOpenRequest);
  const updateProject = useWorkspaceStore((s) => s.updateProject);
  const codeWorkspaceRevision = useWorkspaceStore((s) => s.codeWorkspaceRevision);
  const project = projects.find((p) => p.id === projectId);

  // 無痕模式僅保留於記憶體，絕不寫入 project_repos 或專案資料庫
  const [localWorkspacePath, setLocalWorkspacePath] = useState('');
  const activeRepo = !incognito
    ? projectRepos.find((r) => r.id === activeRepoIdByProject[projectId ?? '']) ??
      projectRepos[0] ??
      null
    : null;
  const workspacePath = !incognito
    ? activeRepo?.localPath || project?.workspacePath || ''
    : localWorkspacePath;

  const [repoModal, setRepoModal] = useState<{
    mode: 'add' | 'edit';
    initialAddTab?: AddRepoTab;
    repo?: ProjectRepo | null;
  } | null>(null);
  const [gitSyncBusy, setGitSyncBusy] = useState<'fetch' | 'pull' | 'checkout' | null>(null);
  const [redirectSuggestion, setRedirectSuggestion] = useState<{
    repoId: string;
    oldUrl: string;
    newUrl: string;
    suggestedName: string;
  } | null>(null);
  const [branchPanelOpen, setBranchPanelOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchListResult | null>(null);
  const [newBranchName, setNewBranchName] = useState('');

  // 左側為程式對話工作階段歷史，右側為可收合的次要 IDE 抽屜（預設收合，讓對話佔滿主畫面）
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files');
  const [requestedSessionId, setRequestedSessionId] = useState<string | null>(null);
  const [pendingInjection, setPendingInjection] = useState<CodeAgentInjection | null>(null);
  const [searchMode, setSearchMode] = useState<SearchMode>('keyword');

  const injectIntoCodeChat = useCallback((prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    setPendingInjection({ id: Date.now() + Math.random(), prompt: trimmed });
  }, []);

  useEffect(() => {
    if (!pendingImageToCode) return;
    const { id, image } = pendingImageToCode;
    const timer = window.setTimeout(() => {
      setPendingInjection({ id, images: [image] });
      onConsumedImageToCode?.();
      if (!workspacePath) {
        toast.info(t('code.imagePendingNoWorkspace'));
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [onConsumedImageToCode, pendingImageToCode, t, toast, workspacePath]);
  const [files, setFiles] = useState<CodeFileEntry[]>([]);
  const [filesTruncated, setFilesTruncated] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResult, setSearchResult] = useState<CodeSearchResult | null>(null);
  const [semanticResult, setSemanticResult] = useState<RagSearchResponse | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  const [indexStatus, setIndexStatus] = useState<CodeIndexStatus | null>(null);
  const [isSyncingIndex, setIsSyncingIndex] = useState(false);

  const [gitInfo, setGitInfo] = useState<CodeGitInfo | null>(null);
  const [isLoadingGit, setIsLoadingGit] = useState(false);
  const [showingGitDiff, setShowingGitDiff] = useState(false);

  const [checkpoints, setCheckpoints] = useState<CodeCheckpointSummary[]>([]);
  const [isLoadingCheckpoints, setIsLoadingCheckpoints] = useState(false);
  const [isCheckpointBusy, setIsCheckpointBusy] = useState(false);
  const [restorePreviewState, setRestorePreviewState] = useState<{
    checkpoint: CodeCheckpointSummary;
    filePath?: string;
    previews: CodeCheckpointRestorePreview[];
  } | null>(null);

  const [openFile, setOpenFile] = useState<CodeReadFileResult | null>(null);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const [fileDraft, setFileDraft] = useState('');
  const [isSavingFile, setIsSavingFile] = useState(false);
  const [diffPreview, setDiffPreview] = useState<CodeEditPreview | null>(null);

  const [runnerTab, setRunnerTab] = useState<RunnerPaneTab>('terminal');
  const [isRunningCmd, setIsRunningCmd] = useState(false);
  const [lastCmdResult, setLastCmdResult] = useState<CodeCommandResult | null>(null);

  const [tasks, setTasks] = useState<CodeTaskSummary[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [taskLines, setTaskLines] = useState<CodeTaskLine[]>([]);
  const [taskTruncated, setTaskTruncated] = useState(false);
  const activeTaskIdRef = useRef<string | null>(null);

  const [checkers, setCheckers] = useState<CodeCheckerOption[]>([]);
  const [isRunningDiag, setIsRunningDiag] = useState(false);
  const [diagReport, setDiagReport] = useState<CodeDiagnosticsReport | null>(null);
  const [diagnostics, setDiagnostics] = useState<CodeDiagnostic[]>([]);

  const isDirty = openFile !== null && fileDraft !== openFile.content;

  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
  }, [activeTaskId]);

  const resetWorkspaceViewState = useCallback(() => {
    setFiles([]);
    setGitInfo(null);
    setOpenFile(null);
    setDiffPreview(null);
    setSearchResult(null);
    setSemanticResult(null);
    setIndexStatus(null);
    setCheckpoints([]);
    setRestorePreviewState(null);
    setShowingGitDiff(false);
    setHighlightLine(null);
    setCheckers([]);
    setDiagReport(null);
    setDiagnostics([]);
    setTasks([]);
    setActiveTaskId(null);
    setTaskLines([]);
    setTaskTruncated(false);
    setRedirectSuggestion(null);
    setBranchPanelOpen(false);
    setBranches(null);
    setNewBranchName('');
  }, [
    setActiveTaskId,
    setBranchPanelOpen,
    setBranches,
    setCheckers,
    setCheckpoints,
    setDiagReport,
    setDiagnostics,
    setDiffPreview,
    setFiles,
    setGitInfo,
    setHighlightLine,
    setIndexStatus,
    setNewBranchName,
    setOpenFile,
    setRedirectSuggestion,
    setRestorePreviewState,
    setSearchResult,
    setSemanticResult,
    setShowingGitDiff,
    setTaskLines,
    setTaskTruncated,
    setTasks,
  ]);

  // 處理從專案總覽點選 Repo、外部對話接續或「新增儲存庫」帶入的 openRequest
  useEffect(() => {
    if (incognito || openRequest?.tab !== 'code') return;
    const req = openRequest;
    const timer = window.setTimeout(() => {
      setOpenRequest(null);
      if (req.sessionId) {
        setRequestedSessionId(req.sessionId);
      }
      if (req.repoId) {
        resetWorkspaceViewState();
        setActiveRepoId(projectId, req.repoId);
      } else if (!req.sessionId) {
        setRepoModal({ mode: 'add', initialAddTab: 'clone' });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [incognito, openRequest, projectId, resetWorkspaceViewState, setActiveRepoId, setOpenRequest]);

  // 進入非無痕程式頁時確保最新儲存庫清單已載入（相容單獨掛載元件之測試）
  useEffect(() => {
    if (incognito) return;
    void loadProjectRepos(projectId).catch(() => {});
  }, [incognito, loadProjectRepos, projectId]);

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

  const loadIndexStatus = useCallback(async (root: string) => {
    if (!root.trim()) return;
    try {
      const st = await invoke<CodeIndexStatus>('code_get_index_status', { workspaceRoot: root });
      setIndexStatus(st);
    } catch {
      setIndexStatus(null);
    }
  }, []);

  const loadCheckpoints = useCallback(async (root: string) => {
    if (!root.trim()) return;
    setIsLoadingCheckpoints(true);
    try {
      const list = await invoke<CodeCheckpointSummary[]>('code_list_checkpoints', {
        workspaceRoot: root,
      });
      setCheckpoints(list ?? []);
    } catch {
      setCheckpoints([]);
    } finally {
      setIsLoadingCheckpoints(false);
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
    invoke<CodeIndexStatus>('code_get_index_status', { workspaceRoot: workspacePath })
      .then((st) => {
        if (!cancelled) setIndexStatus(st);
      })
      .catch(() => {
        if (!cancelled) setIndexStatus(null);
      });
    invoke<CodeCheckpointSummary[]>('code_list_checkpoints', { workspaceRoot: workspacePath })
      .then((list) => {
        if (!cancelled) setCheckpoints(list ?? []);
      })
      .catch(() => {
        if (!cancelled) setCheckpoints([]);
      });
    invoke<CodeCheckerOption[]>('code_detect_checkers', { workspaceRoot: workspacePath })
      .then((list) => {
        if (!cancelled) setCheckers(list ?? []);
      })
      .catch(() => {
        if (!cancelled) setCheckers([]);
      });
    invoke<CodeTaskSummary[]>('code_task_list', { workspaceRoot: workspacePath })
      .then((list) => {
        if (!cancelled) setTasks(list ?? []);
      })
      .catch(() => {
        if (!cancelled) setTasks([]);
      });
    return () => {
      cancelled = true;
    };
  }, [toast, workspacePath]);

  // 訂閱背景串流終端事件（jsdom 測試環境未 mock event API 時安全略過）
  useEffect(() => {
    let disposed = false;
    const unsubs: Array<() => void> = [];
    const register = () => {
      try {
        Promise.resolve(
          listen<CodeTaskOutputEvent>('code-task-output', (event) => {
            if (disposed || !event?.payload) return;
            const p = event.payload;
            if (activeTaskIdRef.current === p.taskId) {
              setTaskLines((prev) => {
                if (prev.some((l) => l.seq === p.seq)) return prev;
                const next = [...prev, { seq: p.seq, stream: p.stream, text: p.text }];
                return next.length > 2000 ? next.slice(next.length - 2000) : next;
              });
            }
          }),
        )
          .then((unsub) => {
            if (disposed) unsub();
            else unsubs.push(unsub);
          })
          .catch(() => {});

        Promise.resolve(
          listen<CodeTaskExitEvent>('code-task-exit', (event) => {
            if (disposed || !event?.payload) return;
            const p = event.payload;
            setTasks((prev) =>
              prev.map((item) =>
                item.taskId === p.taskId
                  ? {
                      ...item,
                      running: false,
                      exitCode: p.exitCode,
                      stoppedByUser: p.stoppedByUser,
                      elapsedMs: p.elapsedMs,
                    }
                  : item,
              ),
            );
          }),
        )
          .then((unsub) => {
            if (disposed) unsub();
            else unsubs.push(unsub);
          })
          .catch(() => {});
      } catch {
        // 非 Tauri 環境安全略過
      }
    };
    register();
    return () => {
      disposed = true;
      for (const fn of unsubs) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  // 當 AI 工具在對話中修改檔案或執行指令後，自動同步工作區狀態
  const openFilePath = openFile?.path;
  useEffect(() => {
    if (codeWorkspaceRevision === 0 || !workspacePath.trim()) return;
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
      .catch(() => {});
    invoke<CodeGitInfo>('code_git_info', {
      workspaceRoot: workspacePath,
      includeDiff: false,
      diffPath: null,
    })
      .then((info) => {
        if (!cancelled) setGitInfo(info);
      })
      .catch(() => {});
    invoke<CodeCheckpointSummary[]>('code_list_checkpoints', { workspaceRoot: workspacePath })
      .then((list) => {
        if (!cancelled) setCheckpoints(list ?? []);
      })
      .catch(() => {});
    if (openFilePath && !isDirty) {
      invoke<CodeReadFileResult>('code_read_file', {
        workspaceRoot: workspacePath,
        path: openFilePath,
        startLine: 1,
        endLine: 500,
      })
        .then((res) => {
          if (cancelled) return;
          setOpenFile(res);
          setFileDraft(res.content);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [codeWorkspaceRevision, isDirty, openFilePath, workspacePath]);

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
        setSemanticResult(null);
        setIndexStatus(null);
        setCheckpoints([]);
        setRestorePreviewState(null);
        setShowingGitDiff(false);
        setHighlightLine(null);
        setCheckers([]);
        setDiagReport(null);
        setDiagnostics([]);
        setTasks([]);
        setActiveTaskId(null);
        setTaskLines([]);
        setTaskTruncated(false);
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

  const handleOpenFile = async (relPath: string, targetLine?: number | null) => {
    if (!workspacePath.trim()) return;
    try {
      const startLine = targetLine && targetLine > 250 ? Math.max(1, targetLine - 150) : 1;
      const endLine = startLine + 499;
      const res = await invoke<CodeReadFileResult>('code_read_file', {
        workspaceRoot: workspacePath,
        path: relPath,
        startLine,
        endLine,
      });
      setShowingGitDiff(false);
      setRestorePreviewState(null);
      setDiffPreview(null);
      setOpenFile(res);
      setFileDraft(res.content);
      setHighlightLine(targetLine ?? null);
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
      if (searchMode === 'semantic') {
        const res = await invoke<RagSearchResponse>('code_search_index', {
          workspaceRoot: workspacePath,
          query: searchQuery.trim(),
          topK: 10,
        });
        setSemanticResult(res);
      } else {
        const res = await invoke<CodeSearchResult>('code_search', {
          workspaceRoot: workspacePath,
          query: searchQuery.trim(),
          subdir: null,
          caseSensitive: false,
          fileExt: null,
          maxResults: 100,
        });
        setSearchResult(res);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsSearching(false);
    }
  };

  const handleSyncIndex = async (enableWatch?: boolean) => {
    if (incognito || !workspacePath.trim()) return;
    setIsSyncingIndex(true);
    try {
      const res = await invoke<CodeIndexSyncResult>('code_sync_index', {
        workspaceRoot: workspacePath,
        enableWatch: enableWatch ?? null,
      });
      setIndexStatus(res.status);
      toast.success(
        t('code.indexSyncedToast', {
          imported: res.importResult.imported_docs,
          unchanged: res.importResult.unchanged_docs ?? 0,
        }),
      );
      if (res.importResult.embedding_warning) {
        toast.warning(res.importResult.embedding_warning);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsSyncingIndex(false);
    }
  };

  const handleClearIndex = async () => {
    if (incognito || !workspacePath.trim()) return;
    const ok = await confirm({
      title: t('code.indexClearTitle'),
      message: t('code.indexClearConfirm'),
      confirmText: t('common.confirm'),
      danger: true,
    });
    if (!ok) return;
    setIsSyncingIndex(true);
    try {
      await invoke('code_clear_index', { workspaceRoot: workspacePath });
      setSemanticResult(null);
      await loadIndexStatus(workspacePath);
      toast.success(t('code.indexClearedToast'));
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsSyncingIndex(false);
    }
  };

  const handleCreateManualCheckpoint = async () => {
    if (incognito || !workspacePath.trim()) return;
    const paths = gitInfo?.entries.length
      ? gitInfo.entries.map((e) => e.path)
      : openFile
      ? [openFile.path]
      : [];
    if (paths.length === 0) return;
    setIsCheckpointBusy(true);
    try {
      const created = await invoke<CodeCheckpointSummary>('code_create_checkpoint', {
        workspaceRoot: workspacePath,
        label: t('code.cpManualLabel', { count: paths.length }),
        source: 'manual',
        paths,
      });
      toast.success(t('code.cpCreatedToast', { count: created.fileCount }));
      await loadCheckpoints(workspacePath);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsCheckpointBusy(false);
    }
  };

  const handlePreviewRestore = async (checkpoint: CodeCheckpointSummary, filePath?: string) => {
    if (!workspacePath.trim()) return;
    setIsCheckpointBusy(true);
    try {
      const previews = await invoke<CodeCheckpointRestorePreview[]>(
        'code_preview_restore_checkpoint',
        {
          workspaceRoot: workspacePath,
          checkpointId: checkpoint.id,
          path: filePath ?? null,
        },
      );
      setShowingGitDiff(false);
      setDiffPreview(null);
      setRestorePreviewState({ checkpoint, filePath, previews });
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsCheckpointBusy(false);
    }
  };

  const handleRestoreCheckpoint = async (
    checkpoint: CodeCheckpointSummary,
    filePath?: string,
  ) => {
    if (incognito || !workspacePath.trim()) return;
    const ok = await confirm({
      title: t('code.cpRestoreTitle'),
      message: filePath
        ? t('code.cpRestoreFileConfirm', { path: filePath, label: checkpoint.label })
        : t('code.cpRestoreAllConfirm', { label: checkpoint.label, count: checkpoint.fileCount }),
      confirmText: t('code.cpConfirmRestore'),
      danger: true,
    });
    if (!ok) return;
    setIsCheckpointBusy(true);
    try {
      const res = await invoke<CodeCheckpointRestoreResult>('code_restore_checkpoint', {
        workspaceRoot: workspacePath,
        checkpointId: checkpoint.id,
        path: filePath ?? null,
        createBackup: true,
      });
      toast.success(
        t('code.cpRestoredToast', {
          restored: res.restoredFiles,
          deleted: res.deletedFiles,
        }),
      );
      setRestorePreviewState(null);
      await Promise.all([
        loadWorkspaceFiles(workspacePath),
        loadGitInfo(workspacePath, false),
        loadCheckpoints(workspacePath),
      ]);
      if (openFile && (!filePath || filePath === openFile.path)) {
        await handleOpenFile(openFile.path);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsCheckpointBusy(false);
    }
  };

  const handleDeleteCheckpoint = async (checkpoint: CodeCheckpointSummary) => {
    if (!workspacePath.trim()) return;
    setIsCheckpointBusy(true);
    try {
      await invoke('code_delete_checkpoint', {
        workspaceRoot: workspacePath,
        checkpointId: checkpoint.id,
      });
      if (restorePreviewState?.checkpoint.id === checkpoint.id) {
        setRestorePreviewState(null);
      }
      await loadCheckpoints(workspacePath);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsCheckpointBusy(false);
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
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      if (combined) {
        invoke<CodeDiagnostic[]>('code_parse_diagnostics', {
          workspaceRoot: workspacePath,
          output: combined,
        })
          .then((parsed) => {
            if (Array.isArray(parsed) && parsed.length > 0) {
              setDiagnostics(parsed);
            }
          })
          .catch(() => {});
      }
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsRunningCmd(false);
    }
  };

  const handleSelectTask = async (taskId: string | null) => {
    setActiveTaskId(taskId);
    if (!taskId) {
      setTaskLines([]);
      setTaskTruncated(false);
      return;
    }
    try {
      const page = await invoke<CodeTaskOutputPage>('code_task_read_output', {
        taskId,
        sinceSeq: 0,
      });
      setTaskLines(page.lines ?? []);
      setTaskTruncated(Boolean(page.truncated));
      setTasks((prev) =>
        prev.map((item) =>
          item.taskId === taskId
            ? {
                ...item,
                running: page.running,
                exitCode: page.exitCode,
                stoppedByUser: page.stoppedByUser,
              }
            : item,
        ),
      );
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleStartTask = async (command: string) => {
    if (!workspacePath.trim() || !command.trim()) return;
    try {
      const summary = await invoke<CodeTaskSummary>('code_task_start', {
        workspaceRoot: workspacePath,
        command: command.trim(),
        label: null,
      });
      setTasks((prev) => [...prev.filter((item) => item.taskId !== summary.taskId), summary]);
      setActiveTaskId(summary.taskId);
      setTaskLines([]);
      setTaskTruncated(false);
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleSendTaskInput = async (taskId: string, input: string) => {
    try {
      await invoke('code_task_send_input', { taskId, input });
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleStopTask = async (taskId: string) => {
    try {
      const stopped = await invoke<CodeTaskSummary>('code_task_stop', { taskId });
      setTasks((prev) => prev.map((item) => (item.taskId === taskId ? stopped : item)));
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleRemoveTask = async (taskId: string) => {
    try {
      await invoke('code_task_remove', { taskId });
      setTasks((prev) => prev.filter((item) => item.taskId !== taskId));
      if (activeTaskId === taskId) {
        setActiveTaskId(null);
        setTaskLines([]);
        setTaskTruncated(false);
      }
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleRunDiagnostics = async (checker?: CodeCheckerOption) => {
    if (!workspacePath.trim()) return;
    setRunnerTab('problems');
    setIsRunningDiag(true);
    try {
      const report = await invoke<CodeDiagnosticsReport>('code_run_diagnostics', {
        workspaceRoot: workspacePath,
        checker: checker?.id ?? null,
        command: checker?.command ?? null,
        timeoutSecs: 60,
      });
      setDiagReport(report);
      setDiagnostics(report.diagnostics ?? []);
      void loadGitInfo(workspacePath, false);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsRunningDiag(false);
    }
  };

  const handleJumpToDiagnostic = (diag: CodeDiagnostic) => {
    void handleOpenFile(diag.file, diag.line);
  };

  const handleAskAiFixDiagnostics = () => {
    if (diagReport) {
      injectIntoCodeChat(formatDiagnosticsForChat(diagReport));
      return;
    }
    if (diagnostics.length > 0) {
      const synthetic: CodeDiagnosticsReport = {
        checker: 'parsed',
        command: lastCmdResult?.command ?? '',
        exitCode: lastCmdResult?.exitCode ?? 1,
        timedOut: Boolean(lastCmdResult?.timedOut),
        elapsedMs: lastCmdResult?.elapsedMs ?? 0,
        errorCount: diagnostics.filter((d) => d.severity === 'error').length,
        warningCount: diagnostics.filter((d) => d.severity === 'warning').length,
        diagnostics,
        rawOutputPreview: lastCmdResult ? `${lastCmdResult.stdout}\n${lastCmdResult.stderr}` : '',
      };
      injectIntoCodeChat(formatDiagnosticsForChat(synthetic));
    }
  };

  const handleAskAiForTask = (task: CodeTaskSummary, lines: CodeTaskLine[]) => {
    const body = lines
      .slice(-120)
      .map((l) => (l.stream === 'stdin' ? `> ${l.text}` : l.text))
      .join('\n');
    const prompt = [
      `我在背景終端執行了 \`${task.command}\`（exit code: ${task.stoppedByUser ? 'STOPPED' : task.exitCode ?? 'null'}，耗時 ${task.elapsedMs}ms），最近輸出如下：`,
      body ? `\`\`\`text\n${body.slice(0, 6000)}\n\`\`\`` : '（無輸出）',
      '請協助分析原因並建議修正方式。',
    ].join('\n\n');
    injectIntoCodeChat(prompt);
  };

  const handleSelectRepo = (nextRepoId: string) => {
    if (!nextRepoId || nextRepoId === activeRepo?.id) return;
    resetWorkspaceViewState();
    setActiveRepoId(projectId, nextRepoId);
  };

  const handleLoadBranches = async () => {
    if (!activeRepo) return;
    try {
      const list = await invoke<GitBranchListResult>('code_git_branches', {
        repoId: activeRepo.id,
      });
      setBranches(list);
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleGitFetchOrPull = async (action: 'fetch' | 'pull') => {
    if (!activeRepo) return;
    setGitSyncBusy(action);
    try {
      const res = await invoke<GitRemoteSyncResult>(
        action === 'fetch' ? 'code_git_fetch' : 'code_git_pull',
        { repoId: activeRepo.id },
      );
      if (res.suggestedRemoteUrl) {
        setRedirectSuggestion({
          repoId: activeRepo.id,
          oldUrl: activeRepo.remoteUrl,
          newUrl: res.suggestedRemoteUrl,
          suggestedName: res.suggestedDisplayName || activeRepo.displayName,
        });
      }
      toast.success(
        action === 'fetch' ? t('code.gitFetchSuccess') : t('code.gitPullSuccess'),
      );
      void loadGitInfo(workspacePath, showingGitDiff);
      void loadWorkspaceFiles(workspacePath);
      void loadProjectRepos(projectId).catch(() => {});
      if (branchPanelOpen) void handleLoadBranches();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setGitSyncBusy(null);
    }
  };

  const handleApplyRedirect = async (renameDisplayName: boolean) => {
    if (!redirectSuggestion) return;
    try {
      const updated = await invoke<ProjectRepo>('code_update_repo', {
        repoId: redirectSuggestion.repoId,
        displayName: renameDisplayName ? redirectSuggestion.suggestedName : null,
        remoteName: null,
        remoteUrl: redirectSuggestion.newUrl,
        applyGitRemote: true,
      });
      setRedirectSuggestion(null);
      await loadProjectRepos(projectId).catch(() => {});
      toast.success(t('code.repoUpdatedToast', { name: updated.displayName }));
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleCheckoutBranch = async (branchName: string, createNew: boolean) => {
    if (!activeRepo || !branchName.trim()) return;
    setGitSyncBusy('checkout');
    try {
      const res = await invoke<GitRemoteSyncResult>('code_git_checkout', {
        repoId: activeRepo.id,
        branch: branchName.trim(),
        createNew,
      });
      setNewBranchName('');
      toast.success(t('code.gitCheckoutSuccess', { branch: res.branch }));
      await Promise.all([
        loadWorkspaceFiles(workspacePath),
        loadGitInfo(workspacePath, false),
        handleLoadBranches(),
        loadProjectRepos(projectId).catch(() => {}),
      ]);
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setGitSyncBusy(null);
    }
  };

  const handleSendOpenFileToChat = () => {
    if (!openFile) return;
    const text = isDirty ? fileDraft : openFile.content;
    const ext = openFile.path.split('.').pop() || '';
    injectIntoCodeChat(`請參考檔案 \`${openFile.path}\`：\n\`\`\`${ext}\n${text}\n\`\`\``);
    void onSendToChat;
  };

  const openWorkbenchTab = (tab: WorkbenchTab) => {
    setWorkbenchOpen(true);
    if (tab === 'terminal') {
      setRunnerTab('terminal');
    } else {
      setSidebarTab(tab);
      if (tab === 'git') {
        void loadGitInfo(workspacePath, false);
      } else if (tab === 'checkpoints') {
        void loadCheckpoints(workspacePath);
      } else if (tab === 'search' && searchMode === 'semantic') {
        void loadIndexStatus(workspacePath);
      }
    }
  };

  const toggleWorkbenchTab = (tab: WorkbenchTab) => {
    if (tab !== 'terminal' && workbenchOpen && sidebarTab === tab) {
      setWorkbenchOpen(false);
      return;
    }
    openWorkbenchTab(tab);
  };

  const handleOpenFileFromAgent = useCallback(
    (path: string, line?: number) => {
      setWorkbenchOpen(true);
      setSidebarTab('files');
      void handleOpenFile(path, line);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspacePath],
  );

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
  const openFileDiagnostics = useMemo(() => {
    if (!openFile) return [];
    const target = openFile.path.replace(/\\/g, '/').toLowerCase();
    return diagnostics.filter((d) => d.file.replace(/\\/g, '/').toLowerCase() === target);
  }, [diagnostics, openFile]);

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
          {incognito ? (
            <button type="button" className="btn btn-primary" onClick={() => void handlePickFolder()}>
              <FolderOpen size={15} />
              <span>{t('code.selectFolder')}</span>
            </button>
          ) : (
            <div className="code-empty-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setRepoModal({ mode: 'add', initialAddTab: 'clone' })}
              >
                <FolderGit2 size={15} />
                <span>{t('code.repoTabClone')}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setRepoModal({ mode: 'add', initialAddTab: 'init' })}
              >
                <Plus size={15} />
                <span>{t('code.repoTabInit')}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setRepoModal({ mode: 'add', initialAddTab: 'link' })}
              >
                <Link2 size={15} />
                <span>{t('code.repoTabLink')}</span>
              </button>
            </div>
          )}
        </div>
        {repoModal && (
          <RepoManagerModal
            mode={repoModal.mode}
            initialAddTab={repoModal.initialAddTab}
            projectId={projectId}
            projects={projects}
            repo={repoModal.repo}
            onClose={() => setRepoModal(null)}
            onSaved={(savedRepo) => {
              resetWorkspaceViewState();
              setActiveRepoId(projectId, savedRepo.id);
              void loadProjectRepos(projectId).catch(() => {});
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="code-workbench">
      <header className="code-topbar">
        <div className="code-topbar-left">
          <button
            type="button"
            className="btn-secondary-sm"
            aria-label={sidebarOpen ? t('code.collapseSidebar') : t('code.expandSidebar')}
            title={sidebarOpen ? t('code.collapseSidebar') : t('code.expandSidebar')}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            {sidebarOpen ? <PanelLeftClose size={13} /> : <PanelLeftOpen size={13} />}
          </button>
          {!incognito && projectRepos.length > 0 && activeRepo ? (
            <>
              <FolderGit2 size={15} color="var(--text-cyan)" />
              <select
                className="form-input code-repo-select"
                aria-label={t('code.repoSelectAria')}
                title={activeRepo.localPath}
                value={activeRepo.id}
                onChange={(e) => handleSelectRepo(e.target.value)}
              >
                {projectRepos.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.displayName} (
                    {repo.storageMode === 'managed'
                      ? t('code.repoModeManaged')
                      : t('code.repoModeLinked')}
                    )
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-secondary-sm"
                title={t('code.repoAddTitle')}
                onClick={() => setRepoModal({ mode: 'add', initialAddTab: 'clone' })}
              >
                <Plus size={12} />
                <span>{t('code.repoAdd')}</span>
              </button>
              <button
                type="button"
                className="btn-secondary-sm"
                title={t('code.repoEditTitle')}
                onClick={() => setRepoModal({ mode: 'edit', repo: activeRepo })}
              >
                <Settings2 size={12} />
                <span>{t('code.repoManage')}</span>
              </button>
            </>
          ) : (
            <>
              <FolderOpen size={15} color="var(--text-cyan)" />
              <span className="code-root-path selectable" title={workspacePath}>
                {workspacePath}
              </span>
            </>
          )}
          {gitInfo?.isGitRepo && (
            <button
              type="button"
              className="code-branch-pill"
              onClick={() => {
                setWorkbenchOpen(true);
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
          <div className="code-workbench-toggles" role="group" aria-label={t('code.workbenchToggleAria')}>
            <button
              type="button"
              className={`btn-secondary-sm ${workbenchOpen && sidebarTab === 'files' ? 'active' : ''}`}
              aria-pressed={workbenchOpen && sidebarTab === 'files'}
              onClick={() => toggleWorkbenchTab('files')}
            >
              <FileCode size={12} />
              <span>{t('code.tabFiles')}</span>
            </button>
            <button
              type="button"
              className={`btn-secondary-sm ${workbenchOpen && sidebarTab === 'search' ? 'active' : ''}`}
              aria-pressed={workbenchOpen && sidebarTab === 'search'}
              onClick={() => toggleWorkbenchTab('search')}
            >
              <Search size={12} />
              <span>{t('code.tabSearch')}</span>
            </button>
            <button
              type="button"
              className={`btn-secondary-sm ${workbenchOpen && sidebarTab === 'git' ? 'active' : ''}`}
              aria-pressed={workbenchOpen && sidebarTab === 'git'}
              onClick={() => toggleWorkbenchTab('git')}
            >
              <GitBranch size={12} />
              <span>
                Git{gitInfo?.entries.length ? ` (${gitInfo.entries.length})` : ''}
              </span>
            </button>
            <button
              type="button"
              className={`btn-secondary-sm ${workbenchOpen && sidebarTab === 'checkpoints' ? 'active' : ''}`}
              aria-pressed={workbenchOpen && sidebarTab === 'checkpoints'}
              onClick={() => toggleWorkbenchTab('checkpoints')}
            >
              <History size={12} />
              <span>{t('code.tabCheckpoints')}</span>
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => toggleWorkbenchTab('terminal')}
            >
              <Terminal size={12} />
              <span>{t('code.workbenchTerminal')}</span>
            </button>
          </div>
          <button
            type="button"
            className="btn-secondary-sm"
            title={t('common.refresh')}
            aria-label={t('common.refresh')}
            onClick={() => {
              void loadWorkspaceFiles(workspacePath);
              void loadGitInfo(workspacePath, showingGitDiff);
              void loadIndexStatus(workspacePath);
              void loadCheckpoints(workspacePath);
              if (!incognito) void loadProjectRepos(projectId).catch(() => {});
            }}
          >
            <RefreshCw size={12} />
          </button>
          {(incognito || projectRepos.length === 0) && (
            <button type="button" className="btn-secondary-sm" onClick={() => void handlePickFolder()}>
              <FolderOpen size={12} />
              <span>{t('code.changeFolder')}</span>
            </button>
          )}
        </div>
      </header>

      {redirectSuggestion && (
        <div className="code-redirect-banner" role="alert">
          <AlertTriangle size={14} color="var(--text-amber)" />
          <span className="code-redirect-text">
            {t('code.repoRedirectBanner', { url: redirectSuggestion.newUrl })}
          </span>
          <div className="code-redirect-actions">
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => void handleApplyRedirect(true)}
            >
              {t('code.repoRedirectApplyBoth', { name: redirectSuggestion.suggestedName })}
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => void handleApplyRedirect(false)}
            >
              {t('code.repoRedirectApplyUrlOnly')}
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => setRedirectSuggestion(null)}
            >
              {t('code.repoRedirectDismiss')}
            </button>
          </div>
        </div>
      )}

      <div className={`code-main-split ${workbenchOpen ? 'is-drawer-open' : ''}`}>
        <div className="code-agent-primary">
          <CodeAgentChat
            projectId={projectId}
            incognito={incognito}
            workspacePath={workspacePath}
            activeRepo={activeRepo}
            repos={incognito ? [] : projectRepos}
            files={files}
            gitInfo={gitInfo}
            checkpointsCount={checkpoints.length}
            requestedSessionId={requestedSessionId}
            onConsumedRequestedSession={() => setRequestedSessionId(null)}
            pendingInjection={pendingInjection}
            onConsumedInjection={() => setPendingInjection(null)}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={setSidebarOpen}
            onOpenFileInWorkbench={handleOpenFileFromAgent}
            onOpenWorkbenchTab={openWorkbenchTab}
            status={status}
            modelFamily={modelFamily}
            contextWindow={contextWindow}
            defaultThink={defaultThink}
            defaultReasoningEffort={defaultReasoningEffort}
            defaultTemperature={defaultTemperature}
            projectInstructions={projectInstructions}
            kbList={kbList}
            ragConfig={ragConfig}
            webSearchConfig={webSearchConfig}
            onStartServer={onStartServer}
          />
        </div>

        {workbenchOpen && (
          <div className="code-secondary-drawer" role="region" aria-label={t('code.workbenchDrawerAria')}>
            <aside className="code-sidebar">
              <div className="code-drawer-header">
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
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'checkpoints'}
              className={`code-sidebar-tab ${sidebarTab === 'checkpoints' ? 'active' : ''}`}
              onClick={() => {
                setSidebarTab('checkpoints');
                void loadCheckpoints(workspacePath);
              }}
            >
              {t('code.tabCheckpoints')}
            </button>
          </div>
          <button
            type="button"
            className="code-drawer-close-btn"
            aria-label={t('code.workbenchClose')}
            title={t('code.workbenchClose')}
            onClick={() => setWorkbenchOpen(false)}
          >
            <X size={13} />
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
              <div className="code-search-mode-bar" role="group" aria-label={t('code.searchModeAria')}>
                <button
                  type="button"
                  className={`code-search-mode-btn ${searchMode === 'keyword' ? 'active' : ''}`}
                  onClick={() => setSearchMode('keyword')}
                >
                  {t('code.searchModeKeyword')}
                </button>
                <button
                  type="button"
                  className={`code-search-mode-btn ${searchMode === 'semantic' ? 'active' : ''}`}
                  onClick={() => {
                    setSearchMode('semantic');
                    void loadIndexStatus(workspacePath);
                  }}
                >
                  {t('code.searchModeSemantic')}
                </button>
              </div>

              {searchMode === 'semantic' && (
                <div className="code-index-card">
                  <div className="code-index-head">
                    <Database size={12} color="var(--text-cyan)" />
                    <span>
                      {indexStatus?.indexed
                        ? t('code.indexReady', {
                            docs: indexStatus.docCount,
                            chunks: indexStatus.chunkCount,
                          })
                        : t('code.indexEmpty')}
                    </span>
                  </div>
                  {indexStatus?.indexed && (
                    <div className="code-index-meta">
                      {t('code.indexEmbedded', {
                        embedded: indexStatus.embeddedChunkCount,
                        total: indexStatus.chunkCount,
                      })}
                      {!indexStatus.embeddingEnabled && ` · ${t('code.indexBm25Only')}`}
                    </div>
                  )}
                  <div className="code-index-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      disabled={incognito || isSyncingIndex}
                      onClick={() => void handleSyncIndex()}
                    >
                      {isSyncingIndex ? (
                        <Loader2 size={11} className="spin-icon" />
                      ) : (
                        <RefreshCw size={11} />
                      )}
                      <span>
                        {indexStatus?.indexed ? t('code.indexSync') : t('code.indexBuild')}
                      </span>
                    </button>
                    {indexStatus?.indexed && (
                      <>
                        <button
                          type="button"
                          className={`btn-secondary-sm ${indexStatus.watchEnabled ? 'active' : ''}`}
                          disabled={incognito || isSyncingIndex}
                          onClick={() => void handleSyncIndex(!indexStatus.watchEnabled)}
                        >
                          {indexStatus.watchEnabled ? t('code.indexWatchOn') : t('code.indexWatchOff')}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm danger"
                          disabled={incognito || isSyncingIndex}
                          aria-label={t('code.indexClearTitle')}
                          onClick={() => void handleClearIndex()}
                        >
                          <Trash2 size={11} />
                        </button>
                      </>
                    )}
                  </div>
                  {incognito && (
                    <div className="code-index-meta">{t('code.indexIncognitoDisabled')}</div>
                  )}
                </div>
              )}

              <div className="code-sidebar-filter" style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  className="form-input"
                  value={searchQuery}
                  placeholder={
                    searchMode === 'semantic'
                      ? t('code.semanticSearchPlaceholder')
                      : t('code.searchPlaceholder')
                  }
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
                {searchMode === 'semantic' ? (
                  semanticResult ? (
                    <>
                      {semanticResult.warning && (
                        <div className="code-sidebar-hint">{semanticResult.warning}</div>
                      )}
                      {semanticResult.hits.length === 0 ? (
                        <div className="code-sidebar-hint">{t('code.noMatches')}</div>
                      ) : (
                        semanticResult.hits.map((hit) => {
                          const normalizedPath = hit.doc_name.replace(/\\/g, '/');
                          return (
                            <button
                              key={hit.chunk_id}
                              type="button"
                              className="code-search-hit"
                              onClick={() => void handleOpenFile(normalizedPath)}
                            >
                              <div className="code-search-hit-head">
                                <span className="code-search-hit-path">{normalizedPath}</span>
                                <span className="code-semantic-score">
                                  {(hit.score * 100).toFixed(0)}%
                                </span>
                              </div>
                              <div className="code-search-hit-preview">
                                {hit.content.split('\n')[0]?.slice(0, 120)}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </>
                  ) : (
                    <div className="code-sidebar-hint">{t('code.semanticSearchHint')}</div>
                  )
                ) : searchResult ? (
                  searchResult.matches.length === 0 ? (
                    <div className="code-sidebar-hint">{t('code.noMatches')}</div>
                  ) : (
                    searchResult.matches.map((m, idx) => (
                      <button
                        key={`${m.path}:${m.line}:${idx}`}
                        type="button"
                        className="code-search-hit"
                        onClick={() => void handleOpenFile(m.path, m.line)}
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
              {activeRepo && (
                <div className="code-git-remote-card">
                  <div className="code-git-remote-url selectable" title={activeRepo.remoteUrl}>
                    {activeRepo.remoteUrl || t('code.repoLocalOnly')}
                  </div>
                  <div className="code-git-sync-row">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      disabled={gitSyncBusy !== null || !activeRepo.remoteUrl}
                      onClick={() => void handleGitFetchOrPull('fetch')}
                    >
                      {gitSyncBusy === 'fetch' ? (
                        <Loader2 size={11} className="spin-icon" />
                      ) : (
                        <RefreshCw size={11} />
                      )}
                      <span>Fetch</span>
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      disabled={gitSyncBusy !== null || !activeRepo.remoteUrl}
                      onClick={() => void handleGitFetchOrPull('pull')}
                    >
                      {gitSyncBusy === 'pull' ? (
                        <Loader2 size={11} className="spin-icon" />
                      ) : (
                        <Download size={11} />
                      )}
                      <span>Pull</span>
                    </button>
                    <button
                      type="button"
                      className={`btn-secondary-sm ${branchPanelOpen ? 'active' : ''}`}
                      onClick={() => {
                        const next = !branchPanelOpen;
                        setBranchPanelOpen(next);
                        if (next) void handleLoadBranches();
                      }}
                    >
                      <GitBranch size={11} />
                      <span>{t('code.gitBranchesBtn')}</span>
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      title={t('code.repoEditTitle')}
                      onClick={() => setRepoModal({ mode: 'edit', repo: activeRepo })}
                    >
                      <Settings2 size={11} />
                    </button>
                  </div>
                  {branchPanelOpen && (
                    <div className="code-branch-panel">
                      <div className="code-branch-create-row">
                        <input
                          type="text"
                          className="form-input"
                          style={{ flex: 1, minWidth: 0, fontSize: 11.5, padding: '4px 6px' }}
                          value={newBranchName}
                          placeholder={t('code.gitNewBranchPlaceholder')}
                          onChange={(e) => setNewBranchName(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === 'Enter' && newBranchName.trim()) {
                              e.preventDefault();
                              void handleCheckoutBranch(newBranchName, true);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={gitSyncBusy !== null || !newBranchName.trim()}
                          onClick={() => void handleCheckoutBranch(newBranchName, true)}
                        >
                          {t('code.gitCreateBranch')}
                        </button>
                      </div>
                      <div className="code-branch-list">
                        {(branches?.local ?? []).map((b) => (
                          <button
                            key={b}
                            type="button"
                            className={`code-branch-item ${b === branches?.current ? 'active' : ''}`}
                            disabled={gitSyncBusy !== null}
                            onClick={() => void handleCheckoutBranch(b, false)}
                          >
                            <GitBranch size={11} />
                            <span>{b}</span>
                          </button>
                        ))}
                        {(branches?.remote ?? []).map((b) => (
                          <button
                            key={b}
                            type="button"
                            className="code-branch-item remote"
                            disabled={gitSyncBusy !== null}
                            onClick={() => void handleCheckoutBranch(b, false)}
                          >
                            <Link2 size={11} />
                            <span>{b}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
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
                    injectIntoCodeChat(formatGitReviewForChat(gitInfo));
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
          {sidebarTab === 'checkpoints' && (
            <CodeCheckpointsPane
              checkpoints={checkpoints}
              isLoading={isLoadingCheckpoints}
              isBusy={isCheckpointBusy}
              incognito={incognito}
              canCreateManual={Boolean((gitInfo?.entries.length ?? 0) > 0 || openFile)}
              onCreateManual={() => void handleCreateManualCheckpoint()}
              onPreviewRestore={(cp, filePath) => void handlePreviewRestore(cp, filePath)}
              onRestore={(cp, filePath) => void handleRestoreCheckpoint(cp, filePath)}
              onDelete={(cp) => void handleDeleteCheckpoint(cp)}
            />
          )}
        </aside>

        <div className="code-content-col">
          <div className="code-editor-slot">
            {restorePreviewState ? (
              <CodeRestorePreviewPane
                checkpoint={restorePreviewState.checkpoint}
                filePath={restorePreviewState.filePath}
                previews={restorePreviewState.previews}
                isBusy={isCheckpointBusy}
                incognito={incognito}
                onConfirmRestore={() =>
                  void handleRestoreCheckpoint(
                    restorePreviewState.checkpoint,
                    restorePreviewState.filePath,
                  )
                }
                onClose={() => setRestorePreviewState(null)}
              />
            ) : showingGitDiff ? (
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
                        injectIntoCodeChat(formatGitReviewForChat(gitInfo));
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
                highlightLine={highlightLine}
                fileDiagnostics={openFileDiagnostics}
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
            activeTab={runnerTab}
            onTabChange={setRunnerTab}
            tasks={tasks}
            activeTaskId={activeTaskId}
            taskLines={taskLines}
            taskTruncated={taskTruncated}
            onSelectTask={(id) => void handleSelectTask(id)}
            onStartTask={(cmd) => void handleStartTask(cmd)}
            onSendTaskInput={(id, input) => void handleSendTaskInput(id, input)}
            onStopTask={(id) => void handleStopTask(id)}
            onRemoveTask={(id) => void handleRemoveTask(id)}
            onAskAiForTask={handleAskAiForTask}
            checkers={checkers}
            isRunningDiagnostics={isRunningDiag}
            diagnosticsReport={diagReport}
            diagnostics={diagnostics}
            onRunDiagnostics={(checker) => void handleRunDiagnostics(checker)}
            onJumpToDiagnostic={handleJumpToDiagnostic}
            onAskAiFixDiagnostics={handleAskAiFixDiagnostics}
            onRun={(cmd, timeout) => void handleRunCommand(cmd, timeout)}
            onAskAiToFix={(cmd, res) =>
              injectIntoCodeChat(formatCommandErrorForChat(cmd, res))
            }
          />
        </div>
          </div>
        )}
      </div>

      {repoModal && (
        <RepoManagerModal
          mode={repoModal.mode}
          initialAddTab={repoModal.initialAddTab}
          projectId={projectId}
          projects={projects}
          repo={repoModal.repo}
          onClose={() => setRepoModal(null)}
          onSaved={(savedRepo) => {
            if (repoModal.mode === 'add') {
              resetWorkspaceViewState();
              setActiveRepoId(projectId, savedRepo.id);
            }
            void loadProjectRepos(projectId).catch(() => {});
          }}
          onRemoved={(removedId) => {
            if (activeRepo?.id === removedId) {
              resetWorkspaceViewState();
              setActiveRepoId(projectId, null);
            }
            void loadProjectRepos(projectId).catch(() => {});
          }}
          onMoved={() => {
            resetWorkspaceViewState();
            void loadProjectRepos(projectId).catch(() => {});
          }}
        />
      )}
    </div>
  );
};
