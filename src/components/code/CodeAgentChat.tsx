import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronUp,
  FileCode,
  FileDiff,
  FolderGit2,
  GitBranch,
  Globe,
  History,
  ImagePlus,
  Layers,
  Loader2,
  Paperclip,
  Pencil,
  Play,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import {
  ChatMessage,
  ChatReasoningEffort,
  ChatSessionDetail,
  ChatSessionSummary,
  CodeFileEntry,
  CodeGitInfo,
  CodeReadFileResult,
  KnowledgeBaseSummary,
  MessageImage,
  ProjectRepo,
  RagConfig,
  ServerStatus,
  WebSearchConfig,
} from '../../types';
import { deriveSessionTitle } from '../../utils/chatHelpers';
import {
  collectConversationImages,
  ConversationImageEntry,
  makeChatImageId,
} from '../../utils/chatImages';
import {
  convertDataUrlToPngBase64,
  createJpegThumbnailBase64,
} from '../../utils/imageEncoding';
import { isImageModelFamily } from '../../utils/imageModels';
import {
  GenerationSettings,
  SteeringTurnInput,
  ToolApprovalDecision,
} from '../../utils/chatGeneration';
import {
  dequeuePrompt,
  enqueuePrompt,
  formatQueuedSummary,
  QueuedCodePrompt,
  removeQueuedPrompt,
} from '../../utils/promptQueue';
import {
  AttachedCodeFile,
  buildCodeAgentSystemPrompt,
  CODE_STARTER_PROMPTS,
  CodeAgentMode,
  estimateCodeContextOverview,
  filterMentionFiles,
  findActiveAtMention,
  SessionToolPermissions,
} from '../../utils/codeAgentContext';
import { collectModifiedFilesFromMessages } from '../../utils/codeToolTrace';
import { useEnvironmentWork } from '../../utils/environmentWork';
import { isSharedAcrossProjects, projectKey } from '../../utils/projectMembers';
import { isImeComposing } from '../../utils/keyboard';
import { buildOpenAiToolsList } from '../../utils/toolCalling';
import { useT } from '../../utils/useI18n';
import { useStableCallback } from '../../utils/useStableCallback';
import { dropCompactionsFrom } from '../../utils/compactionMarker';
import { useGenerationSafeguards } from '../../utils/useGenerationSafeguards';
import { ChatMessageItem } from '../ChatMessageItem';
import { ChatImageDrawer } from '../chat/ChatImageDrawer';
import { ChatSidebar } from '../chat/ChatSidebar';
import { ToolApprovalModal } from '../chat/ToolApprovalModal';
import { useChatGeneration } from '../chat/useChatGeneration';
import { useChoice, useConfirm, useToast } from '../ToastProvider';
import { MoveToProjectModal } from '../workspace/MoveToProjectModal';
import { ProjectMembersModal } from '../workspace/ProjectMembersModal';

const INCOGNITO_CODE_SESSION_ID = 'incognito-code';
const MAX_UPLOAD_IMAGE_BYTES = 16 * 1024 * 1024;

export interface CodeAgentInjection {
  id: number;
  prompt?: string;
  images?: MessageImage[];
}

export interface CodeAgentChatProps {
  projectId: string | null;
  incognito: boolean;
  workspacePath: string;
  activeRepo: ProjectRepo | null;
  repos: ProjectRepo[];
  files: CodeFileEntry[];
  gitInfo: CodeGitInfo | null;
  checkpointsCount: number;
  /** 外部請求開啟特定程式對話工作階段（例如從外部對話接續）。 */
  requestedSessionId?: string | null;
  onConsumedRequestedSession?: () => void;
  /** 來自右側 IDE 面板的「帶入對話／修復錯誤／Code Review」內容。 */
  pendingInjection?: CodeAgentInjection | null;
  onConsumedInjection?: () => void;
  /** 控制左側工作階段歷史側欄。 */
  sidebarOpen: boolean;
  onToggleSidebar: (open: boolean) => void;
  /** 開啟右側次要 IDE 工作區至指定檔案與行號。 */
  onOpenFileInWorkbench: (path: string, line?: number) => void;
  /** 開啟右側次要 IDE 工作區指定頁籤。 */
  onOpenWorkbenchTab: (tab: 'files' | 'search' | 'git' | 'checkpoints' | 'terminal') => void;
  /** LLM / 檢索設定 */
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

function createMsgId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function nowMs(): number {
  return Date.now();
}

function stripTransientFields(msg: ChatMessage): ChatMessage {
  if (!msg.statusNote && !msg.stopReason) return msg;
  const copy = { ...msg };
  delete copy.statusNote;
  delete copy.stopReason;
  return copy;
}

/** 程式開發專屬的主對話介面（OpenCode 風格）：獨立歷史、Build/Plan 模式、@檔案、工作階段權限與內嵌 Diff。 */
export const CodeAgentChat: React.FC<CodeAgentChatProps> = ({
  projectId,
  incognito,
  workspacePath,
  activeRepo,
  repos,
  files,
  gitInfo,
  checkpointsCount,
  requestedSessionId,
  onConsumedRequestedSession,
  pendingInjection,
  onConsumedInjection,
  sidebarOpen,
  onToggleSidebar,
  onOpenFileInWorkbench,
  onOpenWorkbenchTab,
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
  const choose = useChoice();

  const mcpConfig = useStudioStore((s) => s.mcpConfig);
  const mcpTools = useStudioStore((s) => s.mcpTools);
  const imageState = useStudioStore((s) => s.engines.image.state);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const apiKey = useStudioStore((s) => s.config.api_key);
  const safeguards = useGenerationSafeguards();
  const projects = useWorkspaceStore((s) => s.projects);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const hasProjects = projects.length > 0;
  const isServerRunning = status.state === 'running';
  const effectiveFamily = status.model_family || modelFamily || '';
  const isImageServing = isImageModelFamily(effectiveFamily);
  const imageToolAvailable =
    !isImageServing && (imageState === 'running' || sidecarOnDemandWake);

  // 工作階段狀態
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeTitle, setActiveTitle] = useState<string>(() => t('codeAgent.newSessionTitle'));
  const [searchQuery, setSearchQuery] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [movingSession, setMovingSession] = useState<ChatSessionSummary | null>(null);
  const [copyingSession, setCopyingSession] = useState<ChatSessionSummary | null>(null);
  const [managingProjectsSession, setManagingProjectsSession] =
    useState<ChatSessionSummary | null>(null);

  // OpenCode 開發模式與工作階段層級自動允許權限
  const [agentMode, setAgentMode] = useState<CodeAgentMode>('build');
  const [sessionPerms, setSessionPerms] = useState<SessionToolPermissions>({
    write: false,
    exec: false,
  });

  // 對話輔助控制
  const [thinkMode, setThinkMode] = useState<boolean>(defaultThink !== 'off');
  const [reasoningEffort, setReasoningEffort] =
    useState<ChatReasoningEffort>(defaultReasoningEffort);
  const [temperature, setTemperature] = useState<number>(defaultTemperature);
  const [ragEnabled, setRagEnabled] = useState(false);
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);

  // 輸入區與 @檔案 提及狀態
  const [input, setInput] = useState('');
  const [images, setImages] = useState<MessageImage[]>([]);
  const [attachedPaths, setAttachedPaths] = useState<string[]>([]);
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedCodePrompt[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const queuedPromptsRef = useRef<QueuedCodePrompt[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const [mentionState, setMentionState] = useState<{
    start: number;
    end: number;
    query: string;
    activeIndex: number;
  } | null>(null);

  // 訊息展開與圖片側邊欄狀態
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [expandedWebIds, setExpandedWebIds] = useState<Record<string, boolean>>({});
  const [expandedRagIds, setExpandedRagIds] = useState<Record<string, boolean>>({});
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [savedGalleryImageIds, setSavedGalleryImageIds] = useState<Set<string>>(() => new Set());
  const [savingGalleryImageIds, setSavingGalleryImageIds] = useState<Set<string>>(() => new Set());
  const savingGalleryImageIdsRef = useRef<Set<string>>(new Set());
  const [pendingGalleryImage, setPendingGalleryImage] = useState<ConversationImageEntry | null>(
    null,
  );
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const contextPopoverRef = useRef<HTMLDivElement | null>(null);

  // 自動載入專案規範檔（AGENTS.md / CLAUDE.md）
  const [loadedGuideline, setLoadedGuideline] = useState<{
    root: string;
    path: string;
    content: string;
  } | null>(null);
  const guideline = useMemo(
    () =>
      loadedGuideline && loadedGuideline.root === workspacePath.trim()
        ? { path: loadedGuideline.path, content: loadedGuideline.content }
        : null,
    [loadedGuideline, workspacePath],
  );
  const loadedGuidelineRootRef = useRef<string>('');

  const activeSessionIdRef = useRef<string | null>(null);
  const activeTitleRef = useRef<string>(activeTitle);
  const searchQueryRef = useRef('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesInnerRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);
  useEffect(() => {
    activeTitleRef.current = activeTitle;
  }, [activeTitle]);
  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const setQueueBoth = useCallback((next: QueuedCodePrompt[]) => {
    queuedPromptsRef.current = next;
    setQueuedPrompts(next);
  }, []);

  const clearQueue = useCallback(() => {
    setQueueBoth([]);
    setQueuePaused(false);
  }, [setQueueBoth]);

  // 偵測並讀取工作區根目錄的 AGENTS.md 或 CLAUDE.md
  useEffect(() => {
    const root = workspacePath.trim();
    if (!root || loadedGuidelineRootRef.current === root) return;
    loadedGuidelineRootRef.current = root;
    const candidates = ['AGENTS.md', 'CLAUDE.md'];
    const availablePaths = new Set(files.filter((f) => !f.isDir).map((f) => f.path));
    const found = candidates.find((name) => availablePaths.has(name));
    if (!found && files.length > 0) {
      return;
    }
    let cancelled = false;
    const tryLoad = async () => {
      for (const name of found ? [found] : candidates) {
        try {
          const res = await invoke<CodeReadFileResult>('code_read_file', {
            workspaceRoot: root,
            path: name,
            startLine: 1,
            endLine: 200,
          });
          if (!cancelled) {
            setLoadedGuideline({ root, path: res.path, content: res.content });
          }
          return;
        } catch {
          // 繼續嘗試下一個候選規範檔
        }
      }
      if (!cancelled) setLoadedGuideline(null);
    };
    void tryLoad();
    return () => {
      cancelled = true;
    };
  }, [files, workspacePath]);

  const mentionCandidates = useMemo(
    () => (mentionState ? filterMentionFiles(files, mentionState.query, 10) : []),
    [files, mentionState],
  );

  const toolsRegistry = useMemo(
    () =>
      buildOpenAiToolsList({
        mcpConfig,
        kbList,
        selectedKbIds: kbList.map((k) => k.id),
        mcpTools,
        imageToolAvailable,
        includeImageGen: true,
        forceCodeTools: true,
        workspacePath,
        workspaceRepos: repos,
        codeAgentMode: agentMode,
        sessionAutoApprove: sessionPerms,
      }),
    [agentMode, imageToolAvailable, kbList, mcpConfig, mcpTools, repos, sessionPerms, workspacePath],
  );

  const modifiedFiles = useMemo(() => collectModifiedFilesFromMessages(messages), [messages]);

  const refreshSessions = useCallback(async () => {
    if (incognito) {
      setSessions([]);
      return;
    }
    try {
      const list = await invoke<ChatSessionSummary[]>('chat_list_sessions', {
        projectId,
        query: searchQueryRef.current.trim() || null,
        sessionKind: 'code',
      });
      setSessions(list);
    } catch (err: unknown) {
      console.error('載入程式對話清單失敗:', err);
    }
  }, [incognito, projectId]);

  useEffect(() => {
    if (incognito) return;
    const timer = window.setTimeout(() => {
      void refreshSessions();
    }, searchQuery.trim() ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [contentRevision, incognito, projectId, refreshSessions, searchQuery]);

  // 切換工作區或專案時重置暫時選擇
  const showSession = useCallback(
    (detail: ChatSessionDetail) => {
      activeSessionIdRef.current = detail.id;
      activeTitleRef.current = detail.title;
      setActiveSessionId(detail.id);
      setActiveTitle(detail.title);
      setMessages(detail.messages.length > 0 ? detail.messages : []);
      setImages([]);
      setAttachedPaths([]);
      setSelectedImageId(null);
      setSavedGalleryImageIds(new Set());
      setPendingGalleryImage(null);
      clearQueue();
      setMentionState(null);
      setSessionPerms({ write: false, exec: false });
      stickToBottomRef.current = true;
    },
    [clearQueue],
  );

  // 處理外部要求開啟的程式對話（如從「外部對話紀錄」接續開發）
  useEffect(() => {
    if (!requestedSessionId || incognito) return;
    let cancelled = false;
    invoke<ChatSessionDetail>('chat_get_session', { sessionId: requestedSessionId })
      .then((detail) => {
        if (cancelled) return;
        showSession(detail);
        onConsumedRequestedSession?.();
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          toast.error(t('codeAgent.loadSessionFailed', { error: String(err) }));
          onConsumedRequestedSession?.();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [incognito, onConsumedRequestedSession, requestedSessionId, showSession, t, toast]);

  // 接收右側 IDE 工作區或圖片工作台帶入的內容（文字提示與圖片附件）
  useEffect(() => {
    if (!pendingInjection) return;
    const promptText = pendingInjection.prompt?.trim() ?? '';
    const pendingImages = pendingInjection.images ?? [];
    const timer = window.setTimeout(() => {
      if (promptText) {
        setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${promptText}` : promptText));
      }
      if (pendingImages.length > 0) {
        setImages((prev) => [...prev, ...pendingImages]);
      }
      onConsumedInjection?.();
      textareaRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [onConsumedInjection, pendingInjection]);

  // 點擊外部或按下 Escape 關閉 Context 概況浮層
  useEffect(() => {
    if (!contextPopoverOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (
        contextPopoverRef.current &&
        e.target instanceof Node &&
        !contextPopoverRef.current.contains(e.target)
      ) {
        setContextPopoverOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setContextPopoverOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [contextPopoverOpen]);

  const persistMessages = useCallback(
    async (sessionId: string, list: ChatMessage[], titleOverride?: string) => {
      if (incognito || sessionId === INCOGNITO_CODE_SESSION_ID) return;
      const clean = list.filter((m) => m.id !== 'welcome').map(stripTransientFields);
      await invoke<ChatSessionSummary>('chat_save_messages', {
        sessionId,
        messages: clean,
        titleOverride: titleOverride || null,
        modelName: status.served_model_name || null,
      });
      await refreshSessions();
    },
    [incognito, refreshSessions, status.served_model_name],
  );

  const attachedFilesRef = useRef<AttachedCodeFile[]>([]);
  const modeOverrideRef = useRef<CodeAgentMode | null>(null);

  const getSystemPrompt = useCallback(() => {
    return buildCodeAgentSystemPrompt({
      mode: modeOverrideRef.current ?? agentMode,
      workspacePath,
      activeRepo,
      repos,
      files,
      gitInfo,
      guideline,
      attachedFiles: attachedFilesRef.current,
      isWindows: /win/i.test(navigator.platform || navigator.userAgent),
      hasImageGenTool: toolsRegistry.hasBuiltinImageGen,
    });
  }, [activeRepo, agentMode, files, gitInfo, guideline, repos, toolsRegistry.hasBuiltinImageGen, workspacePath]);

  const generationSettings = useMemo<GenerationSettings>(
    () => ({
      endpoint: status.endpoint,
      apiKey,
      model: status.served_model_name || 'local-model',
      modelFamily: status.model_family || modelFamily,
      temperature,
      thinkMode,
      reasoningEffort,
      tools: toolsRegistry.tools.length > 0 ? toolsRegistry : null,
      maxToolRounds: Math.min(200, Math.max(mcpConfig.max_tool_rounds || 5, 80)),
      autoContinueOnIncomplete: true,
      kbList,
      selectedKbIds: kbList.map((k) => k.id),
      ragEnabled: ragEnabled && kbList.length > 0,
      ragPromptTemplate: ragConfig?.system_prompt_template,
      webSearchEnabled,
      webPromptTemplate: webSearchConfig?.prompt_template,
      sidecarOnDemandWake,
      projectId,
      projectInstructions,
      workspacePath,
      workspaceRepos: repos,
      activeRepoId: activeRepo?.id ?? null,
      disableDefaultWorkspaceHint: true,
      sessionAutoApprove: sessionPerms,
      incognito,
      ...safeguards,
    }),
    // safeguards 的內容都是純量設定，逐一列出避免每次輸入都重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      activeRepo?.id,
      apiKey,
      safeguards.autoCompact?.contextWindow,
      safeguards.autoCompact?.thresholdPercent,
      safeguards.loopGuard,
      safeguards.maxThinkingTokens,
      safeguards.reasoningBudget,
      incognito,
      kbList,
      mcpConfig.max_tool_rounds,
      modelFamily,
      projectId,
      projectInstructions,
      ragConfig?.system_prompt_template,
      ragEnabled,
      reasoningEffort,
      repos,
      sessionPerms,
      sidecarOnDemandWake,
      status.endpoint,
      status.model_family,
      status.served_model_name,
      temperature,
      thinkMode,
      toolsRegistry,
      webSearchConfig?.prompt_template,
      webSearchEnabled,
      workspacePath,
    ],
  );

  const handleSessionApproveRisk = useCallback(
    (risk: 'write' | 'exec') => {
      setSessionPerms((prev) => ({ ...prev, [risk]: true }));
      toast.info(
        risk === 'write'
          ? t('codeAgent.sessionAutoWriteEnabled')
          : t('codeAgent.sessionAutoExecEnabled'),
      );
    },
    [t, toast],
  );

  const loadAttachedCodeFiles = useCallback(
    async (paths: string[]): Promise<AttachedCodeFile[]> => {
      const loaded: AttachedCodeFile[] = [];
      for (const relPath of paths) {
        try {
          const res = await invoke<CodeReadFileResult>('code_read_file', {
            workspaceRoot: workspacePath,
            path: relPath,
            startLine: 1,
            endLine: 300,
          });
          loaded.push({
            path: res.path,
            content: res.content,
            totalLines: res.totalLines,
            truncated: res.truncated,
          });
        } catch {
          // 讀取失敗時仍允許 AI 自行呼叫工具處理
        }
      }
      return loaded;
    },
    [workspacePath],
  );

  const consumeSteeringMessage = useCallback(async (): Promise<SteeringTurnInput | null> => {
    const { item, rest } = dequeuePrompt(queuedPromptsRef.current);
    if (!item) return null;
    setQueueBoth(rest);

    let apiExtraPrefix: string | undefined;
    if (item.attachedPaths.length > 0) {
      const loaded = await loadAttachedCodeFiles(item.attachedPaths);
      if (loaded.length > 0) {
        apiExtraPrefix = loaded
          .map(
            (f) =>
              `--- ${f.path} (${f.totalLines} lines${f.truncated ? ', partial' : ''}) ---\n${f.content.slice(0, 6000)}`,
          )
          .join('\n\n');
      }
    }

    const displayContent =
      item.attachedPaths.length > 0
        ? [item.text, item.attachedPaths.map((p) => `@${p}`).join(' ')].filter(Boolean).join('\n\n')
        : item.text;

    return {
      userMsg: {
        id: createMsgId('user'),
        role: 'user',
        content: displayContent,
        images: item.images.length > 0 ? item.images : undefined,
        timestamp: nowMs(),
      },
      apiExtraPrefix,
    };
  }, [loadAttachedCodeFiles, setQueueBoth]);

  const {
    abortControllerRef,
    isGenerating,
    streamingMsgId,
    liveReasoningMs,
    pendingApproval,
    resolveToolApproval,
    withGenerationLock,
    runAssistantGeneration,
    stopGenerating,
    canSkipThinking,
    skipThinking,
    isCompacting,
    compactNow,
  } = useChatGeneration({
    settings: generationSettings,
    getSystemPrompt,
    setMessages,
    persistMessages,
    onSessionApproveRisk: handleSessionApproveRisk,
    consumeSteeringMessage,
  });

  useEnvironmentWork(isGenerating || queuedPrompts.length > 0);
  useEffect(() => {
    if (!incognito) {
      useWorkspaceStore.getState().setChatGenerating(isGenerating);
    }
    return () => {
      if (!incognito) {
        useWorkspaceStore.getState().setChatGenerating(false);
      }
    };
  }, [incognito, isGenerating]);

  const scrollToBottomIfSticking = useCallback(() => {
    const el = messagesContainerRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleMessagesScroll = useCallback(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  // 訊息更新時捲至底部（僅在使用者停留在底部時跟隨，避免搶走捲軸）
  useEffect(() => {
    scrollToBottomIfSticking();
  }, [messages, scrollToBottomIfSticking]);

  // 圖片載入、展開推理或工具卡片、或底部面板增減高度時同步貼底
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (!hasMessages || typeof ResizeObserver === 'undefined') return;
    const container = messagesContainerRef.current;
    const inner = messagesInnerRef.current;
    if (!container || !inner) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        container.scrollTop = container.scrollHeight;
      }
    });
    observer.observe(inner);
    observer.observe(container);
    return () => observer.disconnect();
  }, [hasMessages]);

  const ensureSession = async (suggestedTitle: string) => {
    if (activeSessionIdRef.current) {
      return {
        sessionId: activeSessionIdRef.current,
        isNew: false,
        title: activeTitleRef.current,
      };
    }
    if (incognito) {
      useWorkspaceStore.getState().markIncognitoContent();
      activeSessionIdRef.current = INCOGNITO_CODE_SESSION_ID;
      setActiveSessionId(INCOGNITO_CODE_SESSION_ID);
      return {
        sessionId: INCOGNITO_CODE_SESSION_ID,
        isNew: false,
        title: activeTitleRef.current,
      };
    }
    const created = await invoke<ChatSessionDetail>('chat_create_session', {
      projectId,
      title: suggestedTitle || t('codeAgent.newSessionTitle'),
      systemPrompt: null,
      modelName: status.served_model_name || null,
      sessionKind: 'code',
      repoId: activeRepo?.id ?? null,
    });
    activeSessionIdRef.current = created.id;
    activeTitleRef.current = created.title;
    setActiveSessionId(created.id);
    setActiveTitle(created.title);
    await refreshSessions();
    return { sessionId: created.id, isNew: true, title: created.title };
  };

  const handleNewSession = () => {
    if (abortControllerRef.current) return;
    activeSessionIdRef.current = null;
    const nextTitle = t('codeAgent.newSessionTitle');
    activeTitleRef.current = nextTitle;
    setActiveSessionId(null);
    setActiveTitle(nextTitle);
    setMessages([]);
    setInput('');
    setImages([]);
    setAttachedPaths([]);
    setSelectedImageId(null);
    clearQueue();
    setMentionState(null);
    setSessionPerms({ write: false, exec: false });
    stickToBottomRef.current = true;
  };

  const handleSelectSession = async (sessionId: string) => {
    if (abortControllerRef.current) return;
    try {
      const detail = await invoke<ChatSessionDetail>('chat_get_session', { sessionId });
      if (abortControllerRef.current) return;
      showSession(detail);
    } catch (err: unknown) {
      toast.error(t('codeAgent.loadSessionFailed', { error: String(err) }));
    }
  };

  const handleImageFile = useCallback(
    (file: File) => {
      if (!file.type.startsWith('image/')) return;
      if (file.size > MAX_UPLOAD_IMAGE_BYTES) {
        toast.warning(t('codeAgent.imageTooLarge', { name: file.name || 'image' }));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          setImages((prev) => [
            ...prev,
            { url: reader.result as string, name: file.name || 'pasted-image.png' },
          ]);
        }
      };
      reader.readAsDataURL(file);
    },
    [t, toast],
  );

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    let handled = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          handleImageFile(file);
          handled = true;
        }
      }
    }
    if (handled) e.preventDefault();
  };

  const handleComposerDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const filesList = e.dataTransfer?.files;
    if (!filesList || filesList.length === 0) return;
    let hasImage = false;
    for (let i = 0; i < filesList.length; i++) {
      const file = filesList[i];
      if (file.type.startsWith('image/')) {
        hasImage = true;
        handleImageFile(file);
      }
    }
    if (hasImage) e.preventDefault();
  };

  const enqueueCurrentInput = useCallback(() => {
    const rawText = input.trim();
    if (!rawText && images.length === 0) return;
    if (!isServerRunning) {
      toast.warning(t('codeAgent.serverNotRunning'));
      return;
    }
    const nextItem: QueuedCodePrompt = {
      id: createMsgId('queue'),
      text: rawText,
      attachedPaths: [...attachedPaths],
      images: [...images],
      createdAt: nowMs(),
    };
    const nextQueue = enqueuePrompt(queuedPromptsRef.current, nextItem);
    setQueueBoth(nextQueue);
    setQueuePaused(false);
    setInput('');
    setImages([]);
    setAttachedPaths([]);
    setMentionState(null);
    toast.info(t('codeAgent.queueAdded', { index: nextQueue.length }));
  }, [attachedPaths, images, input, isServerRunning, setQueueBoth, t, toast]);

  const handleStopWithPause = useCallback(() => {
    if (queuedPromptsRef.current.length > 0) {
      setQueuePaused(true);
    }
    stopGenerating();
  }, [stopGenerating]);

  const handleSend = useCallback(
    async (
      overridePrompt?: string,
      overrideMode?: CodeAgentMode,
      queuedItem?: QueuedCodePrompt,
    ) => {
      const rawText = (queuedItem?.text ?? overridePrompt ?? input).trim();
      const pendingImages = queuedItem ? queuedItem.images : overridePrompt ? [] : images;
      const pendingPaths = queuedItem ? queuedItem.attachedPaths : overridePrompt ? [] : attachedPaths;
      if (!rawText && pendingImages.length === 0) return;
      if (!isServerRunning) {
        toast.warning(t('codeAgent.serverNotRunning'));
        return;
      }

      // 執行中送出：不阻擋使用者，直接排入佇列（於目前工具階段結束後插入，或於本輪完成後依序執行）
      if (isGenerating || abortControllerRef.current) {
        if (!overridePrompt && !queuedItem) {
          enqueueCurrentInput();
        }
        return;
      }

      const modeToUse = overrideMode ?? agentMode;
      if (overrideMode && overrideMode !== agentMode) {
        setAgentMode(overrideMode);
      }

      // 讀取使用者附加的 @檔案 作為初始脈絡
      const loadedAttached = await loadAttachedCodeFiles(pendingPaths);
      attachedFilesRef.current = loadedAttached;
      modeOverrideRef.current = modeToUse;

      const displayContent =
        pendingPaths.length > 0
          ? [rawText, pendingPaths.map((p) => `@${p}`).join(' ')].filter(Boolean).join('\n\n')
          : rawText;

      const userMsg: ChatMessage = {
        id: createMsgId('user'),
        role: 'user',
        content: displayContent,
        images: pendingImages.length > 0 ? pendingImages : undefined,
        timestamp: nowMs(),
      };

      const historyWithUser = [...messagesRef.current.filter((m) => m.id !== 'welcome'), userMsg];
      const suggestedTitle = deriveSessionTitle(rawText || pendingImages[0]?.name || '圖片');
      const assistantMsgId = createMsgId('asst');

      if (!overridePrompt && !queuedItem) {
        setInput('');
        setImages([]);
        setAttachedPaths([]);
        setMentionState(null);
      }
      setQueuePaused(false);
      stickToBottomRef.current = true;

      await withGenerationLock(async (abortController) => {
        try {
          const { sessionId, isNew } = await ensureSession(suggestedTitle);
          const titleOverride = isNew ? suggestedTitle : undefined;
          await runAssistantGeneration({
            abortController,
            historyWithUser,
            targetUserMsg: userMsg,
            assistantMsgId,
            sessionId,
            titleOverride,
            saveHistoryFirst: !incognito,
          });
        } finally {
          modeOverrideRef.current = null;
        }
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      agentMode,
      attachedPaths,
      enqueueCurrentInput,
      images,
      incognito,
      input,
      isGenerating,
      isServerRunning,
      loadAttachedCodeFiles,
      t,
      toast,
    ],
  );

  // 回覆完成後，若佇列尚有未執行指令且未被手動暫停，自動依 FIFO 順序取出執行
  useEffect(() => {
    if (isGenerating || queuePaused || !isServerRunning || queuedPrompts.length === 0) return;
    const timer = window.setTimeout(() => {
      if (abortControllerRef.current) return;
      const { item, rest } = dequeuePrompt(queuedPromptsRef.current);
      if (!item) return;
      setQueueBoth(rest);
      void handleSend(undefined, undefined, item);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [abortControllerRef, handleSend, isGenerating, isServerRunning, queuePaused, queuedPrompts.length, setQueueBoth]);

  // 工作階段管理回呼
  const handleRenameSession = async (sessionId: string, newTitle: string) => {
    try {
      await invoke<ChatSessionSummary>('chat_update_session', {
        sessionId,
        title: newTitle,
      });
      if (activeSessionId === sessionId) {
        setActiveTitle(newTitle);
        activeTitleRef.current = newTitle;
      }
      await refreshSessions();
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleTogglePinSession = async (sessionId: string, pinned: boolean) => {
    try {
      await invoke<ChatSessionSummary>('chat_update_session', { sessionId, pinned });
      await refreshSessions();
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const takeSessionOut = async (sessionId: string, action: () => Promise<unknown>) => {
    await action();
    const remaining = sessions.filter((s) => s.id !== sessionId);
    setSessions(remaining);
    if (activeSessionId === sessionId) {
      if (remaining.length > 0) {
        const next = await invoke<ChatSessionDetail>('chat_get_session', {
          sessionId: remaining[0].id,
        });
        showSession(next);
      } else {
        handleNewSession();
      }
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    const target = sessions.find((s) => s.id === sessionId);
    if (isSharedAcrossProjects(target?.projectIds)) {
      const decision = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message: t('workspace.sharedDeleteMessage', {
          name: target?.title || '',
          count: target?.projectIds?.length ?? 2,
        }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!decision || decision === 'cancel' || abortControllerRef.current) return;
      try {
        if (decision === 'unlink') {
          await takeSessionOut(sessionId, () =>
            invoke('chat_remove_session_from_project', { sessionId, projectId }),
          );
          toast.success(t('workspace.unlinkedFromProject'));
        } else {
          await takeSessionOut(sessionId, () => invoke('chat_delete_session', { sessionId }));
        }
        useWorkspaceStore.getState().notifyContentChanged();
      } catch (err: unknown) {
        toast.error(String(err));
      }
      return;
    }

    const ok = await confirm({
      title: t('codeAgent.deleteSessionTitle'),
      message: t('codeAgent.deleteSessionConfirm', { title: target?.title || '' }),
      confirmText: t('chat.deleteSession'),
      danger: true,
    });
    if (!ok || abortControllerRef.current) return;
    try {
      await takeSessionOut(sessionId, () => invoke('chat_delete_session', { sessionId }));
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  const handleMoveSession = async (
    sessionId: string,
    targetProjectId: string | null,
    projectName: string,
  ) => {
    if (abortControllerRef.current) return;
    try {
      await takeSessionOut(sessionId, () =>
        invoke('chat_move_session', {
          sessionId,
          projectId: targetProjectId,
          fromProjectKey: projectKey(projectId),
        }),
      );
      toast.success(t('workspace.moved', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.moveFailed', { error: String(err) }));
    }
  };

  const handleSetSessionProjects = async (
    sessionId: string,
    nextProjectIds: (string | null)[],
  ) => {
    if (abortControllerRef.current) return;
    const stillInCurrent = nextProjectIds.some((id) => projectKey(id) === projectKey(projectId));
    try {
      if (stillInCurrent) {
        const updated = await invoke<(string | null)[]>('chat_set_session_projects', {
          sessionId,
          projectIds: nextProjectIds,
        });
        setSessions((prev) =>
          prev.map((s) => (s.id === sessionId ? { ...s, projectIds: updated } : s)),
        );
      } else {
        await takeSessionOut(sessionId, () =>
          invoke('chat_set_session_projects', { sessionId, projectIds: nextProjectIds }),
        );
      }
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.projectsUpdated', { count: nextProjectIds.length }));
    } catch (err: unknown) {
      toast.error(t('workspace.projectsUpdateFailed', { error: String(err) }));
    }
  };

  const handleCopySession = async (
    sessionId: string,
    targetProjectId: string | null,
    projectName: string,
  ) => {
    try {
      await invoke('chat_copy_session', { sessionId, projectId: targetProjectId });
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.copied', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.copyFailed', { error: String(err) }));
    }
  };

  const handleExportSession = async (sessionId: string, format: 'markdown' | 'json') => {
    try {
      const savedPath = await invoke<string | null>('chat_export_session', {
        sessionId,
        format,
      });
      if (savedPath) toast.success(`已匯出：${savedPath}`);
    } catch (err: unknown) {
      toast.error(String(err));
    }
  };

  // @檔案 補全選取
  const pickMentionFile = useCallback(
    (entry: CodeFileEntry) => {
      setAttachedPaths((prev) => (prev.includes(entry.path) ? prev : [...prev, entry.path]));
      if (mentionState) {
        setInput((prev) => `${prev.slice(0, mentionState.start)}${prev.slice(mentionState.end)}`);
      }
      setMentionState(null);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    },
    [mentionState],
  );

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setInput(val);
    const active = findActiveAtMention(val, e.target.selectionStart ?? val.length);
    setMentionState(active ? { ...active, activeIndex: 0 } : null);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      setAgentMode((m) => (m === 'build' ? 'plan' : 'build'));
      return;
    }
    if (mentionState && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionState((prev) =>
          prev
            ? { ...prev, activeIndex: (prev.activeIndex + 1) % mentionCandidates.length }
            : null,
        );
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionState((prev) =>
          prev
            ? {
                ...prev,
                activeIndex:
                  (prev.activeIndex - 1 + mentionCandidates.length) % mentionCandidates.length,
              }
            : null,
        );
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMentionFile(mentionCandidates[mentionState.activeIndex] ?? mentionCandidates[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionState(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  // 給 ChatMessageItem 的穩定回呼（維持 React.memo 效果）
  const onCopyMsg = useStableCallback((id: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedMsgId(id);
    window.setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1600);
  });
  const onToggleWebCitations = useStableCallback((id: string) => {
    setExpandedWebIds((prev) => ({ ...prev, [id]: !prev[id] }));
  });
  const onToggleRagCitations = useStableCallback((id: string) => {
    setExpandedRagIds((prev) => ({ ...prev, [id]: !prev[id] }));
  });
  const onEditSaveMsg = useStableCallback((id: string, newContent: string, resubmit: boolean) => {
    if (abortControllerRef.current) return;
    const idx = messages.findIndex((m) => m.id === id);
    if (idx < 0) return;
    const unmarked = dropCompactionsFrom(messages, idx);
    const updatedMsg: ChatMessage = { ...unmarked[idx], content: newContent };
    if (!resubmit) {
      const next = unmarked.map((m) => (m.id === id ? updatedMsg : m));
      setMessages(next);
      if (activeSessionIdRef.current) {
        void persistMessages(activeSessionIdRef.current, next);
      }
      return;
    }
    if (!isServerRunning) return;
    stickToBottomRef.current = true;
    const truncated = [...unmarked.slice(0, idx), updatedMsg];
    const assistantMsgId = createMsgId('asst');
    void withGenerationLock(async (abortController) => {
      const { sessionId } = await ensureSession(deriveSessionTitle(newContent));
      await runAssistantGeneration({
        abortController,
        historyWithUser: truncated,
        targetUserMsg: updatedMsg,
        assistantMsgId,
        sessionId,
      });
    });
  });
  const onDeleteMsg = useStableCallback((id: string) => {
    if (abortControllerRef.current) return;
    const next = dropCompactionsFrom(
      messages,
      messages.findIndex((m) => m.id === id),
    ).filter((m) => m.id !== id);
    setMessages(next);
    if (activeSessionIdRef.current) {
      void persistMessages(activeSessionIdRef.current, next);
    }
  });
  const onRegenerateMsg = useStableCallback((id: string) => {
    if (abortControllerRef.current || !isServerRunning) return;
    const idx = messages.findIndex((m) => m.id === id);
    if (idx <= 0) return;
    const historyUpToUser = messages.slice(0, idx);
    const lastUser = [...historyUpToUser].reverse().find((m) => m.role === 'user');
    if (!lastUser) return;
    const assistantMsgId = createMsgId('asst');
    stickToBottomRef.current = true;
    void withGenerationLock(async (abortController) => {
      const { sessionId } = await ensureSession(deriveSessionTitle(lastUser.content));
      await runAssistantGeneration({
        abortController,
        historyWithUser: historyUpToUser,
        targetUserMsg: lastUser,
        assistantMsgId,
        sessionId,
      });
    });
  });
  const onCompactNow = useStableCallback((fallbackWindow: number) => {
    setContextPopoverOpen(false);
    const sessionId = activeSessionIdRef.current;
    if (sessionId) void compactNow({ messages, sessionId, fallbackWindow });
  });
  const onOpenWorkspaceFile = useStableCallback((path: string, line?: number) => {
    onOpenFileInWorkbench(path, line);
  });
  const onOpenImage = useStableCallback((messageId: string, imageIndex: number) => {
    setSelectedImageId(makeChatImageId(messageId, imageIndex));
  });

  const conversationImages = useMemo(() => collectConversationImages(messages), [messages]);
  const activeImageId =
    selectedImageId && conversationImages.some((img) => img.id === selectedImageId)
      ? selectedImageId
      : null;
  const activeImageEntry = activeImageId
    ? conversationImages.find((img) => img.id === activeImageId) ?? null
    : null;
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const resumableStopReason =
    !isGenerating &&
    isServerRunning &&
    lastMessage?.role === 'assistant' &&
    (lastMessage.stopReason === 'max_tool_rounds' || lastMessage.stopReason === 'length')
      ? lastMessage.stopReason
      : null;

  const saveImageEntryToGallery = useCallback(
    async (entry: ConversationImageEntry, targetProjectId: string | null, projectName?: string) => {
      if (savingGalleryImageIdsRef.current.has(entry.id)) return;
      savingGalleryImageIdsRef.current.add(entry.id);
      setSavingGalleryImageIds(new Set(savingGalleryImageIdsRef.current));
      try {
        const png = await convertDataUrlToPngBase64(entry.url);
        const thumbB64 = await createJpegThumbnailBase64(entry.url, 360, 0.82).catch(() => null);
        await invoke('image_gallery_save_item', {
          req: {
            base64Data: png.base64,
            thumbnailBase64: thumbB64,
            sourceRefThumb: null,
            metadata: {
              prompt: entry.sourcePath || entry.name,
              negativePrompt: '',
              modelName: t('codeAgent.galleryModelLabel'),
              mode: 'import',
              size: png.width && png.height ? `${png.width}x${png.height}` : 'auto',
              steps: 0,
              seed: null,
              guidanceScale: 0,
              strength: 1,
              background: 'auto',
              loras: [],
              createdAt: entry.timestamp || Date.now(),
            },
            elapsedMs: 0,
            projectId: targetProjectId,
            folderId: null,
            tags: [t('codeAgent.galleryTag')],
          },
        });
        setSavedGalleryImageIds((prev) => {
          const next = new Set(prev);
          next.add(entry.id);
          return next;
        });
        useWorkspaceStore.getState().notifyContentChanged();
        toast.success(
          projectName
            ? t('chatImages.addedToProjectSuccess', { name: projectName })
            : t('chatImages.addedToGallerySuccess'),
        );
      } catch (err: unknown) {
        toast.error(t('chatImages.addToGalleryFailed', { error: String(err) }));
      } finally {
        savingGalleryImageIdsRef.current.delete(entry.id);
        setSavingGalleryImageIds(new Set(savingGalleryImageIdsRef.current));
      }
    },
    [t, toast],
  );

  const handleRequestAddImageToGallery = useCallback(
    (entry: ConversationImageEntry) => {
      if (incognito) {
        setPendingGalleryImage(entry);
        return;
      }
      void saveImageEntryToGallery(entry, projectId);
    },
    [incognito, projectId, saveImageEntryToGallery],
  );

  const onAddImageToGallery = useStableCallback((messageId: string, imageIndex: number) => {
    const id = makeChatImageId(messageId, imageIndex);
    const entry = conversationImages.find((img) => img.id === id);
    if (entry) handleRequestAddImageToGallery(entry);
  });

  const systemPromptPreview = useMemo(
    () =>
      buildCodeAgentSystemPrompt({
        mode: agentMode,
        workspacePath,
        activeRepo,
        repos,
        files,
        gitInfo,
        guideline,
        isWindows: /win/i.test(navigator.platform || navigator.userAgent),
        hasImageGenTool: toolsRegistry.hasBuiltinImageGen,
      }),
    [activeRepo, agentMode, files, gitInfo, guideline, repos, toolsRegistry.hasBuiltinImageGen, workspacePath],
  );

  const toolDefinitionsJson = useMemo(
    () => (toolsRegistry.tools.length > 0 ? JSON.stringify(toolsRegistry.tools) : ''),
    [toolsRegistry.tools],
  );

  const contextOverview = useMemo(
    () =>
      estimateCodeContextOverview({
        messages,
        systemPrompt: systemPromptPreview,
        guidelineContent: guideline?.content,
        projectInstructions,
        toolDefinitionsJson,
        draftInput: input,
        draftImageCount: images.length,
        draftAttachedCount: attachedPaths.length,
        queuedPrompts,
        contextWindow: contextWindow || 32768,
      }),
    [
      attachedPaths.length,
      contextWindow,
      guideline?.content,
      images.length,
      input,
      messages,
      projectInstructions,
      queuedPrompts,
      systemPromptPreview,
      toolDefinitionsJson,
    ],
  );

  return (
    <div className="code-agent-shell">
      {sidebarOpen && !incognito && (
        <ChatSidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          searchQuery={searchQuery}
          isGenerating={isGenerating}
          inProject={projectId !== null}
          onSearchChange={setSearchQuery}
          onSelectSession={(id) => void handleSelectSession(id)}
          onNewChat={handleNewSession}
          onRenameSession={(id, title) => void handleRenameSession(id, title)}
          onTogglePinSession={(id, pinned) => void handleTogglePinSession(id, pinned)}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onMoveSession={hasProjects ? setMovingSession : undefined}
          onCopySession={hasProjects ? setCopyingSession : undefined}
          onManageProjectsSession={hasProjects ? setManagingProjectsSession : undefined}
          onExportSession={(id, fmt) => void handleExportSession(id, fmt)}
          onCollapse={() => onToggleSidebar(false)}
        />
      )}

      <div className="code-agent-main">
        {/* 模式與工作階段權限列 */}
        <div className="code-agent-toolbar">
          <div className="code-agent-mode-group" role="group" aria-label={t('codeAgent.modeAria')}>
            <button
              type="button"
              className={`code-agent-mode-btn ${agentMode === 'build' ? 'active is-build' : ''}`}
              aria-pressed={agentMode === 'build'}
              title={t('codeAgent.modeBuildHint')}
              onClick={() => setAgentMode('build')}
            >
              <Wrench size={12} />
              <span>{t('codeAgent.modeBuild')}</span>
            </button>
            <button
              type="button"
              className={`code-agent-mode-btn ${agentMode === 'plan' ? 'active is-plan' : ''}`}
              aria-pressed={agentMode === 'plan'}
              title={t('codeAgent.modePlanHint')}
              onClick={() => setAgentMode('plan')}
            >
              <Brain size={12} />
              <span>{t('codeAgent.modePlan')}</span>
            </button>
          </div>

          <div className="code-agent-status-pills">
            <span className="code-agent-tool-pill" title={t('codeAgent.toolsActiveHint')}>
              <Wrench size={11} />
              <span>
                {agentMode === 'plan'
                  ? t('codeAgent.readOnlyToolsCount', { count: toolsRegistry.tools.length })
                  : t('codeAgent.buildToolsCount', { count: toolsRegistry.tools.length })}
              </span>
            </span>
            {agentMode === 'build' && (
              <>
                <button
                  type="button"
                  className={`code-agent-perm-pill ${sessionPerms.write ? 'is-auto' : ''}`}
                  aria-pressed={sessionPerms.write}
                  title={t('codeAgent.permWriteHint')}
                  onClick={() =>
                    setSessionPerms((prev) => ({ ...prev, write: !prev.write }))
                  }
                >
                  <ShieldCheck size={11} />
                  <span>
                    {sessionPerms.write
                      ? t('codeAgent.permWriteAuto')
                      : t('codeAgent.permWriteAsk')}
                  </span>
                </button>
                <button
                  type="button"
                  className={`code-agent-perm-pill ${sessionPerms.exec ? 'is-auto' : ''}`}
                  aria-pressed={sessionPerms.exec}
                  title={t('codeAgent.permExecHint')}
                  onClick={() =>
                    setSessionPerms((prev) => ({ ...prev, exec: !prev.exec }))
                  }
                >
                  <Terminal size={11} />
                  <span>
                    {sessionPerms.exec
                      ? t('codeAgent.permExecAuto')
                      : t('codeAgent.permExecAsk')}
                  </span>
                </button>
              </>
            )}
            {guideline && (
              <span
                className="code-agent-context-pill"
                title={t('codeAgent.guidelineLoadedHint', { path: guideline.path })}
              >
                <Check size={11} />
                <span>{guideline.path}</span>
              </span>
            )}
            {conversationImages.length > 0 && (
              <button
                type="button"
                className={`code-agent-perm-pill ${activeImageId ? 'is-auto' : ''}`}
                aria-pressed={Boolean(activeImageId)}
                title={t('chatImages.openGalleryHint')}
                onClick={() => {
                  if (activeImageId) {
                    setSelectedImageId(null);
                  } else {
                    setSelectedImageId(conversationImages[conversationImages.length - 1].id);
                  }
                }}
              >
                <ImagePlus size={11} />
                <span>{t('chatImages.galleryButton', { count: conversationImages.length })}</span>
              </button>
            )}
          </div>
        </div>

        {/* 語言引擎未啟動橫幅 */}
        {!isServerRunning && (
          <div className="code-agent-server-banner" role="alert">
            <AlertTriangle size={14} color="var(--text-amber)" />
            <span>{t('codeAgent.serverNotRunning')}</span>
            {onStartServer && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={onStartServer}
              >
                <Play size={12} />
                <span>{t('codeAgent.startServer')}</span>
              </button>
            )}
          </div>
        )}

        {/* 主訊息串或空工作階段歡迎畫面 */}
        <div
          ref={messagesContainerRef}
          className="code-agent-messages"
          onScroll={handleMessagesScroll}
        >
          {messages.length === 0 ? (
            <div className="code-agent-welcome">
              <div className="code-agent-welcome-badge">
                <FolderGit2 size={18} color="var(--text-cyan)" />
                <span>{activeRepo?.displayName || workspacePath.split(/[\\/]/).pop()}</span>
                {gitInfo?.isGitRepo && gitInfo.branch && (
                  <span className="code-agent-welcome-branch">
                    <GitBranch size={11} />
                    {gitInfo.branch}
                  </span>
                )}
              </div>
              <h2>{t('codeAgent.welcomeTitle')}</h2>
              <p className="code-agent-welcome-sub">
                {t('codeAgent.welcomeSubtitle', {
                  files: files.filter((f) => !f.isDir).length,
                  tools: toolsRegistry.tools.length,
                })}
              </p>
              <div className="code-agent-starters">
                {CODE_STARTER_PROMPTS.map((starter) => (
                  <button
                    key={starter.id}
                    type="button"
                    className="code-agent-starter-card"
                    disabled={!isServerRunning || isGenerating}
                    onClick={() => void handleSend(starter.prompt, starter.recommendedMode)}
                  >
                    <div className="code-agent-starter-head">
                      <span>{t(starter.labelKey)}</span>
                      <span
                        className={`code-agent-starter-mode is-${starter.recommendedMode}`}
                      >
                        {starter.recommendedMode === 'plan'
                          ? t('codeAgent.modePlan')
                          : t('codeAgent.modeBuild')}
                      </span>
                    </div>
                    <p>{t(starter.descKey)}</p>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div ref={messagesInnerRef} className="chat-messages code-agent-messages-inner">
              {messages.map((msg, idx) => (
                <ChatMessageItem
                  key={msg.id}
                  msg={msg}
                  isCopied={copiedMsgId === msg.id}
                  isWebExpanded={Boolean(expandedWebIds[msg.id])}
                  isRagExpanded={Boolean(expandedRagIds[msg.id])}
                  isStreaming={isGenerating && streamingMsgId === msg.id}
                  liveReasoningMs={streamingMsgId === msg.id ? liveReasoningMs : undefined}
                  onSkipThinking={
                    streamingMsgId === msg.id && canSkipThinking ? skipThinking : undefined
                  }
                  canModify={!isGenerating}
                  canRegenerate={
                    !isGenerating && isServerRunning && msg.role === 'assistant' && idx > 0
                  }
                  canResubmitEdit={!isGenerating && isServerRunning}
                  speculativeLabel={status.speculative || 'draft'}
                  onCopy={onCopyMsg}
                  onToggleWebCitations={onToggleWebCitations}
                  onToggleRagCitations={onToggleRagCitations}
                  onEditSave={onEditSaveMsg}
                  onDelete={onDeleteMsg}
                  onRegenerate={onRegenerateMsg}
                  onOpenWorkspaceFile={onOpenWorkspaceFile}
                  onOpenImage={onOpenImage}
                  activeImageId={activeImageId}
                  onAddImageToGallery={onAddImageToGallery}
                  savedGalleryImageIds={savedGalleryImageIds}
                  savingGalleryImageIds={savingGalleryImageIds}
                />
              ))}
            </div>
          )}
        </div>

        {/* 因工具輪數上限或長度上限中斷時提供一鍵繼續 */}
        {resumableStopReason && (
          <div className="code-agent-continue-bar" role="status">
            <div className="code-agent-continue-text">
              <AlertTriangle size={13} color="var(--text-amber)" />
              <span>
                {resumableStopReason === 'max_tool_rounds'
                  ? t('codeAgent.continueBannerMaxRounds', {
                      rounds: generationSettings.maxToolRounds,
                    })
                  : t('codeAgent.continueBannerLength')}
              </span>
            </div>
            <button
              type="button"
              className="btn-secondary-sm code-agent-continue-btn"
              onClick={() => void handleSend(t('codeAgent.continuePrompt'))}
            >
              <Play size={11} />
              <span>{t('codeAgent.continueAction')}</span>
            </button>
          </div>
        )}

        {/* AI 本次對話修改檔案摘要條 */}
        {modifiedFiles.length > 0 && (
          <div className="code-agent-modified-bar">
            <div className="code-agent-modified-list">
              <FileDiff size={13} color="var(--text-green)" />
              <span className="code-agent-modified-label">
                {t('codeAgent.modifiedFilesCount', { count: modifiedFiles.length })}
              </span>
              {modifiedFiles.slice(0, 6).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="code-agent-modified-chip"
                  onClick={() => onOpenFileInWorkbench(f.path)}
                  title={f.path}
                >
                  <span>{f.path.split('/').pop()}</span>
                  <span className="code-stat-add">+{f.addedLines}</span>
                  <span className="code-stat-del">-{f.removedLines}</span>
                </button>
              ))}
            </div>
            <div className="code-agent-modified-actions">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onOpenWorkbenchTab('git')}
              >
                <GitBranch size={11} />
                <span>Git Diff</span>
              </button>
              {checkpointsCount > 0 && (
                <button
                  type="button"
                  className="btn-secondary-sm"
                  onClick={() => onOpenWorkbenchTab('checkpoints')}
                >
                  <History size={11} />
                  <span>{t('code.tabCheckpoints')}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 輸入區（含 @檔案 補全選單與圖片貼上／拖放） */}
        <div
          className="code-agent-composer-wrap"
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
          }}
          onDrop={handleComposerDrop}
        >
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              const selected = e.target.files;
              if (selected) {
                for (let i = 0; i < selected.length; i++) {
                  handleImageFile(selected[i]);
                }
              }
              e.target.value = '';
            }}
          />
          {mentionState && mentionCandidates.length > 0 && (
            <div
              className="code-agent-mention-popup"
              role="listbox"
              aria-label={t('codeAgent.mentionAria')}
            >
              {mentionCandidates.map((entry, idx) => (
                <button
                  key={entry.path}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionState.activeIndex}
                  className={`code-agent-mention-item ${
                    idx === mentionState.activeIndex ? 'active' : ''
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMentionFile(entry);
                  }}
                >
                  <FileCode size={13} color="var(--text-sky)" />
                  <span className="code-agent-mention-name">{entry.name}</span>
                  <span className="code-agent-mention-path">{entry.path}</span>
                </button>
              ))}
            </div>
          )}

          {images.length > 0 && (
            <div className="image-preview-strip" style={{ marginBottom: 6 }}>
              {images.map((img, idx) => (
                <div key={`${img.name || 'img'}-${idx}`} className="image-preview-card">
                  <img src={img.url} alt={img.name || `image-${idx + 1}`} />
                  <button
                    type="button"
                    className="image-remove-btn"
                    aria-label={t('codeAgent.removeImage', { name: img.name || `#${idx + 1}` })}
                    onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {attachedPaths.length > 0 && (
            <div className="code-agent-attached-row">
              {attachedPaths.map((p) => (
                <span key={p} className="code-agent-attached-chip">
                  <Paperclip size={11} />
                  <button
                    type="button"
                    className="code-agent-attached-link"
                    onClick={() => onOpenFileInWorkbench(p)}
                  >
                    {p}
                  </button>
                  <button
                    type="button"
                    className="code-agent-attached-remove"
                    aria-label={t('codeAgent.removeAttachment', { path: p })}
                    onClick={() => setAttachedPaths((prev) => prev.filter((item) => item !== p))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {queuedPrompts.length > 0 && (
            <div className="code-agent-queue-panel" role="region" aria-label={t('codeAgent.queueTitle', { count: queuedPrompts.length })}>
              <div className="code-agent-queue-header">
                <div className="code-agent-queue-title-wrap">
                  <span className="code-agent-queue-title">
                    <Loader2 size={11} className={isGenerating && !queuePaused ? 'spin-icon' : undefined} />
                    <span>{t('codeAgent.queueTitle', { count: queuedPrompts.length })}</span>
                  </span>
                  <span className="code-agent-queue-hint">
                    {queuePaused ? t('codeAgent.queuePausedHint') : t('codeAgent.queueHint')}
                  </span>
                </div>
                <div className="code-agent-queue-actions">
                  {queuePaused && !isGenerating && (
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => setQueuePaused(false)}
                    >
                      <Play size={11} />
                      <span>{t('codeAgent.queueResume')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={clearQueue}
                  >
                    <span>{t('codeAgent.queueClear')}</span>
                  </button>
                </div>
              </div>
              <div className="code-agent-queue-list">
                {queuedPrompts.map((item, idx) => (
                  <div key={item.id} className="code-agent-queue-item">
                    <span className="code-agent-queue-index">#{idx + 1}</span>
                    <span className="code-agent-queue-text" title={item.text}>
                      {formatQueuedSummary(item)}
                    </span>
                    {(item.attachedPaths.length > 0 || item.images.length > 0) && (
                      <span className="code-agent-queue-meta">
                        {[
                          item.attachedPaths.length > 0 ? `@${item.attachedPaths.length}` : '',
                          item.images.length > 0 ? `${item.images.length} img` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    )}
                    <button
                      type="button"
                      className="code-agent-queue-item-btn"
                      title={t('codeAgent.queueEdit')}
                      aria-label={t('codeAgent.queueEdit')}
                      onClick={() => {
                        setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${item.text}` : item.text));
                        if (item.attachedPaths.length > 0) {
                          setAttachedPaths((prev) => Array.from(new Set([...prev, ...item.attachedPaths])));
                        }
                        if (item.images.length > 0) {
                          setImages((prev) => [...prev, ...item.images]);
                        }
                        setQueueBoth(removeQueuedPrompt(queuedPromptsRef.current, item.id));
                        textareaRef.current?.focus();
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      className="code-agent-queue-item-btn"
                      title={t('codeAgent.queueRemove')}
                      aria-label={t('codeAgent.queueRemove')}
                      onClick={() => setQueueBoth(removeQueuedPrompt(queuedPromptsRef.current, item.id))}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="code-agent-controls-row">
            <button
              type="button"
              className="toggle-btn"
              onClick={() => imageInputRef.current?.click()}
              title={t('codeAgent.attachImage')}
              aria-label={t('codeAgent.attachImage')}
            >
              <ImagePlus size={12} />
            </button>
            <button
              type="button"
              className={`toggle-btn ${ragEnabled ? 'active-rag' : ''}`}
              disabled={kbList.length === 0}
              onClick={() => setRagEnabled((v) => !v)}
              title="RAG 知識庫"
            >
              <BookOpen size={12} />
              <span>RAG</span>
            </button>
            <button
              type="button"
              className={`toggle-btn ${webSearchEnabled ? 'active-web' : ''}`}
              onClick={() => setWebSearchEnabled((v) => !v)}
              title="網路搜尋"
            >
              <Globe size={12} />
              <span>{t('codeAgent.webToggle')}</span>
            </button>
            <select
              className="form-input code-agent-mini-select"
              aria-label={t('codeAgent.thinkingLabel')}
              value={thinkMode ? reasoningEffort : 'off'}
              onChange={(e) => {
                const v = e.target.value;
                if (v === 'off') {
                  setThinkMode(false);
                } else {
                  setThinkMode(true);
                  setReasoningEffort(v as ChatReasoningEffort);
                }
              }}
            >
              <option value="off">{t('codeAgent.thinkOff')}</option>
              <option value="auto">{t('codeAgent.thinkAuto')}</option>
              <option value="low">{t('codeAgent.thinkLow')}</option>
              <option value="medium">{t('codeAgent.thinkMedium')}</option>
              <option value="high">{t('codeAgent.thinkHigh')}</option>
            </select>
            <label className="code-agent-temp-label">
              <span>{t('codeAgent.tempLabel')}</span>
              <input
                type="number"
                className="form-input code-agent-temp-input"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n)) setTemperature(Math.max(0, Math.min(2, n)));
                }}
              />
            </label>
            {contextOverview.contextWindow > 0 && (() => {
              const fmtCompact = (n: number) =>
                n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString();
              const fmtWindow = (n: number) =>
                n >= 1000 ? `${Math.round(n / 1000)}k` : n.toLocaleString();
              const systemTotal =
                contextOverview.breakdown.systemAndWorkspace +
                contextOverview.breakdown.guideline +
                contextOverview.breakdown.toolsSchema;
              const historyTotal =
                contextOverview.breakdown.historyMessages +
                contextOverview.breakdown.toolOutputs;
              const draftTotal = contextOverview.breakdown.draftAndQueue;
              const pctOfWindow = (tokens: number) =>
                Math.min(100, Math.max(0, (tokens * 100) / contextOverview.contextWindow));
              const draftDetails = [
                attachedPaths.length > 0 ? `@${attachedPaths.length}` : '',
                images.length > 0 ? `${images.length} img` : '',
                contextOverview.queuedCount > 0 ? `Q:${contextOverview.queuedCount}` : '',
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <div className="code-agent-ctx-wrap" ref={contextPopoverRef}>
                  <button
                    type="button"
                    className={`code-agent-ctx-trigger ${contextOverview.level}`}
                    aria-expanded={contextPopoverOpen}
                    aria-haspopup="dialog"
                    aria-label={t('codeAgent.contextOverviewTitle')}
                    title={`${t('codeAgent.contextOverviewTitle')}: ${contextOverview.usedTokens.toLocaleString()} / ${contextOverview.contextWindow.toLocaleString()} (${contextOverview.ratioPct}%)`}
                    onClick={() => setContextPopoverOpen((open) => !open)}
                  >
                    <div className={`context-usage-wrap code-agent-ctx-meter ${contextOverview.level}`}>
                      <div className="context-usage-text">
                        <span>Context</span>
                        <span className="context-usage-numbers">
                          {contextOverview.isExactBase ? '' : '~'}
                          {fmtCompact(contextOverview.usedTokens)} / {fmtWindow(contextOverview.contextWindow)} ({contextOverview.ratioPct}%)
                        </span>
                      </div>
                      <div className="context-usage-track">
                        <div
                          className={`context-usage-fill ${contextOverview.level}`}
                          style={{ width: `${contextOverview.ratioPct}%` }}
                        />
                      </div>
                    </div>
                    {contextPopoverOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
                  </button>

                  {contextPopoverOpen && (
                    <div
                      className="code-agent-ctx-popover"
                      role="dialog"
                      aria-label={t('codeAgent.contextOverviewTitle')}
                    >
                      <div className="code-agent-ctx-pop-head">
                        <div className="code-agent-ctx-pop-title">
                          <span>{t('codeAgent.contextOverviewTitle')}</span>
                          <span
                            className={`code-agent-ctx-badge ${
                              contextOverview.isExactBase ? 'is-exact' : 'is-estimate'
                            }`}
                          >
                            {t(
                              contextOverview.isExactBase
                                ? 'codeAgent.contextSourceExact'
                                : 'codeAgent.contextSourceEstimate',
                            )}
                          </span>
                        </div>
                        <span className={`code-agent-ctx-pct ${contextOverview.level}`}>
                          {contextOverview.ratioPct}%
                        </span>
                      </div>

                      <div className="code-agent-ctx-seg-bar" aria-hidden="true">
                        <div
                          className="code-agent-ctx-seg seg-system"
                          style={{ width: `${pctOfWindow(systemTotal)}%` }}
                        />
                        <div
                          className="code-agent-ctx-seg seg-history"
                          style={{ width: `${pctOfWindow(historyTotal)}%` }}
                        />
                        <div
                          className="code-agent-ctx-seg seg-draft"
                          style={{ width: `${pctOfWindow(draftTotal)}%` }}
                        />
                      </div>

                      <div className="code-agent-ctx-summary">
                        <span>
                          {contextOverview.usedTokens.toLocaleString()} /{' '}
                          {contextOverview.contextWindow.toLocaleString()}
                        </span>
                        <span>
                          {t('codeAgent.contextRemaining', {
                            tokens: contextOverview.remainingTokens.toLocaleString(),
                          })}
                        </span>
                      </div>

                      <div className="code-agent-ctx-rows">
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-system" />
                            <span>{t('codeAgent.contextRowSystem')}</span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.systemAndWorkspace.toLocaleString()}
                          </span>
                        </div>
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-system" />
                            <span>
                              {t('codeAgent.contextRowGuideline')}
                              {guideline ? ` (${guideline.path})` : ''}
                            </span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.guideline.toLocaleString()}
                          </span>
                        </div>
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-system" />
                            <span>
                              {t('codeAgent.contextRowTools', {
                                count: toolsRegistry.tools.length,
                              })}
                            </span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.toolsSchema.toLocaleString()}
                          </span>
                        </div>
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-history" />
                            <span>
                              {contextOverview.imageCount > 0
                                ? t('codeAgent.contextRowHistoryWithImages', {
                                    turns: contextOverview.turnCount,
                                    images: contextOverview.imageCount,
                                  })
                                : t('codeAgent.contextRowHistory', {
                                    turns: contextOverview.turnCount,
                                  })}
                            </span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.historyMessages.toLocaleString()}
                          </span>
                        </div>
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-history" />
                            <span>
                              {t('codeAgent.contextRowToolOutputs', {
                                count: contextOverview.toolCallCount,
                              })}
                            </span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.toolOutputs.toLocaleString()}
                          </span>
                        </div>
                        <div className="code-agent-ctx-row">
                          <span className="code-agent-ctx-row-label">
                            <span className="code-agent-ctx-dot seg-draft" />
                            <span>
                              {t('codeAgent.contextRowDraft')}
                              {draftDetails ? ` (${draftDetails})` : ''}
                            </span>
                          </span>
                          <span className="code-agent-ctx-row-val">
                            {contextOverview.breakdown.draftAndQueue.toLocaleString()}
                          </span>
                        </div>
                      </div>

                      {contextOverview.lastPromptTokens !== undefined && (
                        <div className="code-agent-ctx-server">
                          <div>
                            {t('codeAgent.contextLastTurn', {
                              prompt: contextOverview.lastPromptTokens.toLocaleString(),
                              completion: (contextOverview.lastCompletionTokens ?? 0).toLocaleString(),
                            })}
                          </div>
                          {contextOverview.cacheHitTokens !== undefined &&
                            contextOverview.cacheHitPct !== undefined && (
                              <div>
                                {t('codeAgent.contextCacheHit', {
                                  hit: contextOverview.cacheHitTokens.toLocaleString(),
                                  pct: contextOverview.cacheHitPct,
                                })}
                              </div>
                            )}
                        </div>
                      )}

                      {contextOverview.level !== 'normal' && (
                        <div className={`code-agent-ctx-alert ${contextOverview.level}`}>
                          <AlertTriangle size={12} />
                          <span>
                            {t(
                              contextOverview.level === 'danger'
                                ? 'codeAgent.contextDangerHint'
                                : 'codeAgent.contextWarnHint',
                            )}
                          </span>
                        </div>
                      )}

                      <button
                        type="button"
                        className="btn btn-secondary code-agent-ctx-compact"
                        disabled={isGenerating || !isServerRunning || !activeSessionId}
                        title={t('chat.compactHint')}
                        onClick={() => onCompactNow(contextWindow)}
                      >
                        <Layers size={13} />
                        <span>{t(isCompacting ? 'chat.compacting' : 'chat.compactNow')}</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          <div className="code-agent-input-box">
            <textarea
              ref={textareaRef}
              className="code-agent-textarea"
              rows={3}
              value={input}
              placeholder={
                agentMode === 'plan'
                  ? t('codeAgent.inputPlaceholderPlan')
                  : t('codeAgent.inputPlaceholderBuild')
              }
              onChange={handleInputChange}
              onPaste={handlePaste}
              onKeyDown={handleInputKeyDown}
            />
            <div className="code-agent-send-col">
              <button
                type="button"
                className="btn btn-primary code-agent-send-btn"
                disabled={(!input.trim() && images.length === 0) || !isServerRunning}
                aria-label={isGenerating ? t('codeAgent.queueSend') : t('codeAgent.send')}
                title={isGenerating ? t('codeAgent.queueSend') : t('codeAgent.send')}
                onClick={() => void handleSend()}
              >
                <Send size={14} />
              </button>
              {isGenerating && (
                <button
                  type="button"
                  className="btn btn-danger code-agent-send-btn"
                  aria-label={t('codeAgent.stop')}
                  title={t('codeAgent.stop')}
                  onClick={handleStopWithPause}
                >
                  <Square size={14} />
                </button>
              )}
            </div>
          </div>
          <div className="code-agent-footer-hint">
            <span>{t('codeAgent.footerHint')}</span>
          </div>
        </div>
      </div>

      {activeImageId && (
        <ChatImageDrawer
          images={conversationImages}
          activeImageId={activeImageId}
          onSelectImage={setSelectedImageId}
          onClose={() => setSelectedImageId(null)}
          onAddToGallery={handleRequestAddImageToGallery}
          isAddedToGallery={
            activeImageEntry ? savedGalleryImageIds.has(activeImageEntry.id) : false
          }
          isAddingToGallery={
            activeImageEntry ? savingGalleryImageIds.has(activeImageEntry.id) : false
          }
        />
      )}

      {pendingGalleryImage && (
        <MoveToProjectModal
          itemName={pendingGalleryImage.name}
          currentProjectId={projectId}
          includeCurrent
          title={t('chatImages.addToGalleryModalTitle')}
          onMove={(targetId, name) => {
            const entry = pendingGalleryImage;
            setPendingGalleryImage(null);
            void saveImageEntryToGallery(entry, targetId, name);
          }}
          onClose={() => setPendingGalleryImage(null)}
        />
      )}

      {pendingApproval && (
        <ToolApprovalModal
          request={pendingApproval}
          onResolve={(ok) => resolveToolApproval(ok ? 'allow_once' : 'deny')}
          onResolveDecision={(decision: ToolApprovalDecision) => resolveToolApproval(decision)}
        />
      )}

      {movingSession && (
        <MoveToProjectModal
          itemName={movingSession.title}
          currentProjectId={projectId}
          onMove={(id, name) => void handleMoveSession(movingSession.id, id, name)}
          onClose={() => setMovingSession(null)}
        />
      )}

      {copyingSession && (
        <MoveToProjectModal
          mode="copy"
          itemName={copyingSession.title}
          currentProjectId={projectId}
          onMove={(id, name) => void handleCopySession(copyingSession.id, id, name)}
          onClose={() => setCopyingSession(null)}
        />
      )}

      {managingProjectsSession && (
        <ProjectMembersModal
          itemName={managingProjectsSession.title}
          currentProjectId={projectId}
          initialProjectIds={managingProjectsSession.projectIds}
          onConfirm={(ids) => void handleSetSessionProjects(managingProjectsSession.id, ids)}
          onClose={() => setManagingProjectsSession(null)}
        />
      )}
    </div>
  );
};
