import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import {
  BookOpen,
  BookmarkPlus,
  Brain,
  Check,
  Code2,
  Columns2,
  Download,
  FileCode,
  FileText,
  FolderGit2,
  Globe,
  Image as ImageIcon,
  Layers,
  Loader2,
  Mic,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RotateCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import {
  ChatAttachment,
  ChatMessage,
  ChatReasoningEffort,
  ChatSessionDetail,
  ChatSessionSummary,
  KnowledgeBaseSummary,
  MessageImage,
  ModelFamily,
  PendingCodeToChat,
  ProjectRepo,
  PromptTemplate,
  RagConfig,
  ServerReasoningEffort,
  ServerStatus,
  WebSearchConfig,
} from '../types';
import { useStudioStore } from '../store/useStudioStore';
import { readChatDraft, useWorkspaceStore } from '../store/useWorkspaceStore';
import { buildOpenAiToolsList } from '../utils/toolCalling';
import { isImageModelFamily } from '../utils/imageModels';
import { convertAudioBlobToWav, stripMarkdownForTts } from '../utils/audioHelpers';
import { formatWebProviderLabel } from '../utils/webSearchHelpers';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { useT } from '../utils/useI18n';
import { useEnvironmentWork } from '../utils/environmentWork';
import { useStableCallback } from '../utils/useStableCallback';
import { dropCompactionsFrom } from '../utils/compactionMarker';
import { useGenerationSafeguards } from '../utils/useGenerationSafeguards';
import {
  deriveSessionTitle,
  estimateContextUsage,
  formatFileSize,
  isSupportedTextAttachment,
  joinSystemPrompts,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_CHARS,
  WELCOME_MESSAGE_CONTENT,
} from '../utils/chatHelpers';
import { collectConversationImages, makeChatImageId } from '../utils/chatImages';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatImageDrawer } from './chat/ChatImageDrawer';
import { ChatSidebar } from './chat/ChatSidebar';
import { SystemPromptModal } from './chat/SystemPromptModal';
import { ToolApprovalModal } from './chat/ToolApprovalModal';
import { useChatGeneration } from './chat/useChatGeneration';
import { copyText } from './CopyButton';
import { MoveToProjectModal } from './workspace/MoveToProjectModal';
import { ProjectMembersModal } from './workspace/ProjectMembersModal';
import { isSharedAcrossProjects, projectKey } from '../utils/projectMembers';
import { WorkspaceScope } from './workspace/workspaceTabs';
import { isImeComposing } from '../utils/keyboard';
import { useChoice, useConfirm, useToast } from './ToastProvider';

/** 無痕對話沒有資料庫紀錄，以固定的 ID 代表。 */
const INCOGNITO_SESSION_ID = 'incognito';

/** 切換 `projectId` 或 `incognito` 時必須以 `key` 重新掛載，元件內不處理途中變更。 */
interface ChatViewProps extends WorkspaceScope {
  /** 加在每個對話的系統提示詞之前。 */
  projectInstructions?: string;
  /** 專案綁定的程式碼工作區目錄（完整路徑）。 */
  workspacePath?: string;
  /** 專案底下的多 Git Repo 清單。 */
  workspaceRepos?: ProjectRepo[];
  /** 目前活躍的 Repo ID。 */
  activeRepoId?: string | null;
  status: ServerStatus;
  /** 目前設定的模型家族 */
  modelFamily?: ModelFamily;
  /** 主伺服器設定的 Context 窗口大小 */
  contextWindow?: number;
  /** 對話預設思考模式 (來自伺服器設定的 --think) */
  defaultThink?: 'off' | 'on' | 'auto';
  /** 對話預設推理深度 (來自伺服器設定的 --reasoning-effort) */
  defaultReasoningEffort?: ServerReasoningEffort;
  /** 對話預設採樣溫度 (來自伺服器設定的 --temperature) */
  defaultTemperature?: number;
  kbList: KnowledgeBaseSummary[];
  ragConfig: RagConfig;
  ragEnabled: boolean;
  onToggleRag: (enabled: boolean) => void;
  selectedKbIds: string[];
  onToggleKbId: (id: string) => void;
  onOpenRagTab: () => void;
  webSearchConfig: WebSearchConfig;
  webSearchEnabled: boolean;
  onToggleWebSearch: (enabled: boolean) => void;
  onOpenWebSearchSettings: () => void;
  onOpenImageTab?: () => void;
  onOpenCodeTab?: () => void;
  isSplitView?: boolean;
  onToggleSplitView?: () => void;
  defaultTtsVoice?: string;
  pendingAudioTranscript?: { id: number; text: string } | null;
  onConsumedAudioTranscript?: () => void;
  pendingCodeToChat?: PendingCodeToChat | null;
  onConsumedCodeToChat?: () => void;
}

function createWelcomeMessage(): ChatMessage {
  return {
    id: 'welcome',
    role: 'assistant',
    content: WELCOME_MESSAGE_CONTENT,
    timestamp: Date.now(),
    excludeFromContext: true,
  };
}

function stripTransientFields(msg: ChatMessage): ChatMessage {
  const { statusNote: _statusNote, stopReason: _stopReason, ...rest } = msg;
  return rest;
}

export const ChatView: React.FC<ChatViewProps> = ({
  projectId = null,
  projectInstructions = '',
  workspacePath = '',
  workspaceRepos = [],
  activeRepoId = null,
  incognito = false,
  status,
  modelFamily,
  contextWindow = 32768,
  defaultThink = 'off',
  defaultReasoningEffort = 'auto',
  defaultTemperature = 0,
  kbList,
  ragConfig,
  ragEnabled,
  onToggleRag,
  selectedKbIds,
  onToggleKbId,
  onOpenRagTab,
  webSearchConfig,
  webSearchEnabled,
  onToggleWebSearch,
  onOpenWebSearchSettings,
  onOpenImageTab,
  onOpenCodeTab,
  isSplitView = false,
  onToggleSplitView,
  defaultTtsVoice = '',
  pendingAudioTranscript,
  onConsumedAudioTranscript,
  pendingCodeToChat,
  onConsumedCodeToChat,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const choose = useChoice();
  const agentToolsEnabled = useStudioStore((s) => s.agentToolsEnabled);
  const setAgentToolsEnabled = useStudioStore((s) => s.setAgentToolsEnabled);
  const mcpConfig = useStudioStore((s) => s.mcpConfig);
  const mcpTools = useStudioStore((s) => s.mcpTools);
  const imageState = useStudioStore((s) => s.engines.image.state);
  const asrStatus = useStudioStore((s) => s.engines.asr);
  const ttsStatus = useStudioStore((s) => s.engines.tts);
  const openConfigPage = useStudioStore((s) => s.openConfigPage);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const openMcpToolsConfig = useStudioStore((s) => s.openMcpToolsConfig);
  const safeguards = useGenerationSafeguards();
  const hasProjects = useWorkspaceStore((s) => s.projects.length > 0);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const emptyTitle = incognito ? t('chat.incognitoTitle') : '新對話';

  const effectiveFamily = status.model_family || modelFamily || 'qwen3.8-flash-next';
  const isInkling = effectiveFamily === 'inkling-2-mini';
  const isQwen4 = effectiveFamily === 'qwen4-35b-a3b';
  const isNemoChonk = effectiveFamily === 'nemochonk-nano-95b-a7b';
  const isImageServing = isImageModelFamily(effectiveFamily);
  const imageToolAvailable =
    !isImageServing && (imageState === 'running' || sidecarOnDemandWake);

  const toolsRegistry = useMemo(
    () =>
      buildOpenAiToolsList({
        mcpConfig,
        kbList,
        selectedKbIds,
        mcpTools,
        imageToolAvailable,
        workspacePath,
        workspaceRepos,
      }),
    [mcpConfig, kbList, selectedKbIds, mcpTools, imageToolAvailable, workspacePath, workspaceRepos],
  );
  const speculativeLabel = resolveSpeculativeLabel(status.speculative, effectiveFamily, '草稿');

  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeTitle, setActiveTitle] = useState(emptyTitle);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [promptModalOpen, setPromptModalOpen] = useState(false);
  const [customTemplates, setCustomTemplates] = useState<PromptTemplate[]>([]);
  const [editingTopTitle, setEditingTopTitle] = useState(false);
  const [topTitleDraft, setTopTitleDraft] = useState('');
  const [movingSession, setMovingSession] = useState<ChatSessionSummary | null>(null);
  const [copyingSession, setCopyingSession] = useState<ChatSessionSummary | null>(null);
  const [managingProjectsSession, setManagingProjectsSession] = useState<ChatSessionSummary | null>(
    null
  );

  const [messages, setMessages] = useState<ChatMessage[]>(() => [createWelcomeMessage()]);
  const [savedIncognitoMsgCount, setSavedIncognitoMsgCount] = useState<number | null>(null);
  const [isSavingIncognito, setIsSavingIncognito] = useState(false);
  const [savingIncognitoModal, setSavingIncognitoModal] = useState(false);
  const [initialDraft] = useState(() => (incognito ? undefined : readChatDraft(projectId)));
  const [input, setInput] = useState(initialDraft?.input ?? '');
  const [images, setImages] = useState<MessageImage[]>(initialDraft?.images ?? []);
  const [attachments, setAttachments] = useState<ChatAttachment[]>(initialDraft?.attachments ?? []);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);

  const [thinkOverride, setThinkOverride] = useState<{
    key: string;
    value: boolean;
  } | null>(null);
  const [effortOverride, setEffortOverride] = useState<{
    key: string;
    value: ChatReasoningEffort;
  } | null>(null);
  const [tempOverride, setTempOverride] = useState<{
    propVal: number;
    value: number;
  } | null>(null);

  const thinkKey = `${defaultThink}:${defaultReasoningEffort}`;
  const thinkMode =
    thinkOverride && thinkOverride.key === thinkKey ? thinkOverride.value : defaultThink === 'on';
  const reasoningEffort: ChatReasoningEffort =
    effortOverride && effortOverride.key === thinkKey
      ? effortOverride.value
      : defaultThink === 'off'
      ? 'none'
      : defaultReasoningEffort || 'auto';
  const temperature =
    tempOverride && tempOverride.propVal === defaultTemperature
      ? tempOverride.value
      : defaultTemperature;

  const setThinkMode = (val: boolean) => setThinkOverride({ key: thinkKey, value: val });
  const setReasoningEffort = (val: ChatReasoningEffort) =>
    setEffortOverride({ key: thinkKey, value: val });
  const setTemperature = (val: number) =>
    setTempOverride({ propVal: defaultTemperature, value: val });

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedCitations, setExpandedCitations] = useState<Record<string, boolean>>({});
  const [expandedWebCitations, setExpandedWebCitations] = useState<Record<string, boolean>>({});

  // 語音輸入 (ASR) 與回覆朗讀 (TTS) 狀態
  const [isMicRecording, setIsMicRecording] = useState(false);
  const [micRecordingSec, setMicRecordingSec] = useState(0);
  const [isMicTranscribing, setIsMicTranscribing] = useState(false);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [ttsLoadingMsgId, setTtsLoadingMsgId] = useState<string | null>(null);

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const micRecorderRef = useRef<MediaRecorder | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micChunksRef = useRef<Blob[]>([]);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsObjectUrlRef = useRef<string | null>(null);

  const activeSessionIdRef = useRef(activeSessionId);
  const activeTitleRef = useRef(activeTitle);
  const systemPromptRef = useRef(systemPrompt);
  const searchQueryRef = useRef(searchQuery);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    activeTitleRef.current = activeTitle;
    systemPromptRef.current = systemPrompt;
    searchQueryRef.current = searchQuery;
  }, [activeSessionId, activeTitle, systemPrompt, searchQuery]);

  // 切換專案會重新掛載，尚未送出的提問先存起來，回到這個專案時還原
  const draftRef = useRef({ input, images, attachments });
  useEffect(() => {
    draftRef.current = { input, images, attachments };
  }, [input, images, attachments]);
  useEffect(() => {
    if (incognito) return;
    return () => useWorkspaceStore.getState().saveChatDraft(projectId, draftRef.current);
  }, [incognito, projectId]);

  /**
   * 切換畫面顯示的對話。以 flushSync 讓訊息與 activeSessionIdRef 在同一步驟更新，
   * 否則使用者若在兩者之間送出，會把這個對話的訊息寫進前一個對話。
   */
  const showSession = useCallback((detail: ChatSessionDetail) => {
    flushSync(() => {
      setActiveSessionId(detail.id);
      setActiveTitle(detail.title);
      setSystemPrompt(detail.systemPrompt || '');
      setMessages(detail.messages.length > 0 ? detail.messages : [createWelcomeMessage()]);
    });
  }, []);

  const fetchSessions = useCallback(
    () =>
      invoke<ChatSessionSummary[]>('chat_list_sessions', {
        projectId,
        query: searchQueryRef.current.trim() || null,
        sessionKind: 'chat',
      }),
    [projectId]
  );

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await fetchSessions());
    } catch (err: unknown) {
      console.error('更新對話列表失敗:', err);
    }
  }, [fetchSessions]);

  const persistMessagesToDb = useCallback(
    async (
      sessionId: string,
      nextMessages: ChatMessage[],
      titleOverride?: string
    ): Promise<void> => {
      if (incognito) return;
      try {
        const clean = nextMessages
          .filter((m) => m.id !== 'welcome')
          .map(stripTransientFields);
        const summary = await invoke<ChatSessionSummary>('chat_save_messages', {
          sessionId,
          messages: clean,
          titleOverride: titleOverride || null,
          modelName: status.served_model_name || null,
        });
        if (sessionId === activeSessionIdRef.current) {
          setActiveTitle(summary.title);
        }
        await refreshSessions();
      } catch (err: unknown) {
        toast.error(`儲存對話紀錄失敗：${err}`);
      }
    },
    [incognito, refreshSessions, status.served_model_name, toast]
  );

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
    settings: {
      endpoint: status.endpoint,
      apiKey: status.api_key,
      model: status.served_model_name || 'flash-next',
      modelFamily: effectiveFamily,
      temperature,
      thinkMode,
      reasoningEffort,
      tools: agentToolsEnabled && toolsRegistry.tools.length > 0 ? toolsRegistry : null,
      maxToolRounds: mcpConfig.max_tool_rounds,
      kbList,
      selectedKbIds,
      ragEnabled,
      ragPromptTemplate: ragConfig.system_prompt_template,
      webSearchEnabled,
      webPromptTemplate: webSearchConfig.prompt_template,
      sidecarOnDemandWake,
      projectId,
      projectInstructions,
      workspacePath,
      workspaceRepos,
      activeRepoId,
      incognito,
      ...safeguards,
    },
    getSystemPrompt: () => systemPromptRef.current,
    setMessages,
    persistMessages: persistMessagesToDb,
  });

  useEnvironmentWork(isGenerating);

  // 一般對話生成中不可切換專案，否則重新掛載會中斷生成
  useEffect(() => {
    if (incognito) return;
    const { setChatGenerating } = useWorkspaceStore.getState();
    setChatGenerating(isGenerating);
    return () => setChatGenerating(false);
  }, [incognito, isGenerating]);

  /** 掛載時已指定要開啟的對話，不可再自動開啟最近的對話。 */
  const [openedByRequest] = useState(
    () => !incognito && useWorkspaceStore.getState().openRequest?.tab === 'chat',
  );

  // 初次掛載載入 SQLite 對話列表與範本庫
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      incognito ? [] : fetchSessions(),
      invoke<PromptTemplate[]>('chat_list_prompt_templates'),
    ])
      .then(async ([loadedSessions, loadedTemplates]) => {
        if (cancelled) return;
        setSessions(loadedSessions);
        setCustomTemplates(loadedTemplates);
        if (loadedSessions.length > 0 && !openedByRequest) {
          const detail = await invoke<ChatSessionDetail>('chat_get_session', {
            sessionId: loadedSessions[0].id,
          });
          // 載入期間使用者可能已開始新對話，此時不可再覆蓋畫面
          if (cancelled || abortControllerRef.current || activeSessionIdRef.current) return;
          showSession(detail);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          console.error('載入對話資料庫失敗:', err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [abortControllerRef, fetchSessions, incognito, openedByRequest, showSession]);

  // 搜尋關鍵字 debounce 查詢 SQLite
  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      invoke<ChatSessionSummary[]>('chat_list_sessions', {
        projectId,
        query: searchQuery.trim() || null,
        sessionKind: 'chat',
      })
        .then((res) => {
          if (!cancelled) {
            setSessions(res);
          }
        })
        .catch((err: unknown) => {
          console.error('搜尋對話失敗:', err);
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contentRevision, incognito, projectId, searchQuery]);

  // 輸入框依內容自動增高
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  const handleMessagesScroll = () => {
    const el = messagesContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  // 只在使用者停留在底部時自動捲動，避免串流時搶走捲軸
  useEffect(() => {
    const el = messagesContainerRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  const ensureSession = useCallback(
    async (
      suggestedTitle?: string
    ): Promise<{ sessionId: string; isNew: boolean; title: string }> => {
      if (activeSessionIdRef.current) {
        return {
          sessionId: activeSessionIdRef.current,
          isNew: false,
          title: activeTitleRef.current,
        };
      }
      if (incognito) {
        useWorkspaceStore.getState().markIncognitoContent();
        return { sessionId: INCOGNITO_SESSION_ID, isNew: false, title: activeTitleRef.current };
      }
      const created = await invoke<ChatSessionDetail>('chat_create_session', {
        projectId,
        title: suggestedTitle || '新對話',
        systemPrompt: systemPromptRef.current || null,
        modelName: status.served_model_name || null,
        sessionKind: 'chat',
      });
      activeSessionIdRef.current = created.id;
      activeTitleRef.current = created.title;
      setActiveSessionId(created.id);
      setActiveTitle(created.title);
      await refreshSessions();
      return { sessionId: created.id, isNew: true, title: created.title };
    },
    [incognito, projectId, refreshSessions, status.served_model_name]
  );

  const handleSelectSession = async (sessionId: string) => {
    if (abortControllerRef.current) return;
    try {
      const detail = await invoke<ChatSessionDetail>('chat_get_session', { sessionId });
      // 載入期間若已開始生成，放棄切換，避免畫面與生成中的對話不一致
      if (abortControllerRef.current) return;
      showSession(detail);
      setEditingTopTitle(false);
      stickToBottomRef.current = true;
    } catch (err: unknown) {
      toast.error(`載入對話失敗：${err}`);
    }
  };

  const handleNewChat = () => {
    if (abortControllerRef.current) return;
    setActiveSessionId(null);
    activeSessionIdRef.current = null;
    setActiveTitle(emptyTitle);
    activeTitleRef.current = emptyTitle;
    setSystemPrompt('');
    systemPromptRef.current = '';
    setMessages([createWelcomeMessage()]);
    setAttachments([]);
    setImages([]);
    setInput('');
    setEditingTopTitle(false);
    setSavedIncognitoMsgCount(null);
  };

  const handleSaveIncognitoChat = async (
    targetProjectId: string | null,
    projectName: string,
  ) => {
    const clean = messages.filter((m) => m.id !== 'welcome').map(stripTransientFields);
    if (clean.length === 0 || isSavingIncognito) return;
    const firstUserMsg = clean.find((m) => m.role === 'user');
    const title = deriveSessionTitle(firstUserMsg?.content || '', firstUserMsg?.attachments);
    setIsSavingIncognito(true);
    try {
      const created = await invoke<ChatSessionDetail>('chat_create_session', {
        projectId: targetProjectId,
        title,
        systemPrompt: systemPromptRef.current || null,
        modelName: status.served_model_name || null,
        sessionKind: 'chat',
      });
      await invoke<ChatSessionSummary>('chat_save_messages', {
        sessionId: created.id,
        messages: clean,
        titleOverride: title,
        modelName: status.served_model_name || null,
      });
      useWorkspaceStore.getState().notifyContentChanged();
      setSavedIncognitoMsgCount(clean.length);
      toast.success(t('workspace.savedTo', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.saveToLibraryFailed', { error: String(err) }));
    } finally {
      setIsSavingIncognito(false);
    }
  };

  const realMessages = messages.filter((m) => m.id !== 'welcome');
  const isIncognitoSavedUpToDate = savedIncognitoMsgCount === realMessages.length;
  const incognitoFirstUser = realMessages.find((m) => m.role === 'user');
  const incognitoSaveTitle = deriveSessionTitle(
    incognitoFirstUser?.content || '',
    incognitoFirstUser?.attachments,
  );

  // 從專案總覽點選的對話
  const openRequest = useWorkspaceStore((s) => s.openRequest);
  const openFromOverview = useStableCallback((sessionId: string | null) => {
    if (sessionId) void handleSelectSession(sessionId);
    else handleNewChat();
  });
  useEffect(() => {
    if (incognito || openRequest?.tab !== 'chat') return;
    useWorkspaceStore.getState().setOpenRequest(null);
    openFromOverview(openRequest.sessionId);
  }, [incognito, openFromOverview, openRequest]);

  const handleRenameSession = async (sessionId: string, newTitle: string) => {
    try {
      const updated = await invoke<ChatSessionSummary>('chat_update_session', {
        sessionId,
        title: newTitle,
        systemPrompt: null,
        pinned: null,
      });
      if (sessionId === activeSessionIdRef.current) {
        setActiveTitle(updated.title);
      }
      await refreshSessions();
    } catch (err: unknown) {
      toast.error(`重新命名失敗：${err}`);
    }
  };

  const handleTogglePinSession = async (sessionId: string, pinned: boolean) => {
    try {
      await invoke<ChatSessionSummary>('chat_update_session', {
        sessionId,
        title: null,
        systemPrompt: null,
        pinned,
      });
      await refreshSessions();
    } catch (err: unknown) {
      toast.error(`更新釘選狀態失敗：${err}`);
    }
  };

  /**
   * 將對話移出目前列表（刪除或移到其他專案），若正在顯示它則改為顯示下一個對話。
   * 期間佔用生成鎖，避免此時送出的訊息寫進已移走的對話。
   */
  const takeSessionOut = async (sessionId: string, takeOut: () => Promise<unknown>) => {
    abortControllerRef.current = new AbortController();
    try {
      await takeOut();
      const remaining = await fetchSessions();
      setSessions(remaining);
      if (sessionId === activeSessionIdRef.current) {
        const next =
          remaining.length > 0
            ? await invoke<ChatSessionDetail>('chat_get_session', { sessionId: remaining[0].id })
            : null;
        abortControllerRef.current = null;
        if (next) {
          showSession(next);
        } else {
          handleNewChat();
        }
      }
    } finally {
      abortControllerRef.current = null;
    }
  };

  const handleMoveSession = async (
    sessionId: string,
    targetProjectId: string | null,
    projectName: string
  ) => {
    if (abortControllerRef.current) return;
    try {
      await takeSessionOut(sessionId, () =>
        invoke('chat_move_session', {
          sessionId,
          projectId: targetProjectId,
          fromProjectKey: projectKey(projectId),
        })
      );
      toast.success(t('workspace.moved', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.moveFailed', { error: String(err) }));
    }
  };

  const handleSetSessionProjects = async (
    sessionId: string,
    nextProjectIds: (string | null)[]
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
          prev.map((s) => (s.id === sessionId ? { ...s, projectIds: updated } : s))
        );
      } else {
        await takeSessionOut(sessionId, () =>
          invoke('chat_set_session_projects', {
            sessionId,
            projectIds: nextProjectIds,
          })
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
    projectName: string
  ) => {
    try {
      await invoke('chat_copy_session', { sessionId, projectId: targetProjectId });
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.copied', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.copyFailed', { error: String(err) }));
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    const target = sessions.find((s) => s.id === sessionId);
    const shared = isSharedAcrossProjects(target?.projectIds);
    if (shared) {
      const action = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message: t('workspace.sharedDeleteMessage', {
          name: target?.title || '此對話',
          count: target?.projectIds?.length ?? 2,
        }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!action || action === 'cancel' || abortControllerRef.current) return;
      try {
        if (action === 'unlink') {
          await takeSessionOut(sessionId, () =>
            invoke('chat_remove_session_from_project', { sessionId, projectId })
          );
          useWorkspaceStore.getState().notifyContentChanged();
          toast.success(t('workspace.unlinkedFromProject'));
        } else {
          await takeSessionOut(sessionId, () => invoke('chat_delete_session', { sessionId }));
          useWorkspaceStore.getState().notifyContentChanged();
        }
      } catch (err: unknown) {
        toast.error(
          action === 'unlink'
            ? t('workspace.unlinkFailed', { error: String(err) })
            : `刪除對話失敗：${err}`
        );
      }
      return;
    }

    const ok = await confirm({
      title: '刪除對話紀錄',
      message: `確定要永久刪除「${target?.title || '此對話'}」及其所有訊息嗎？`,
      confirmText: '刪除',
      danger: true,
    });
    if (!ok || abortControllerRef.current) return;

    try {
      await takeSessionOut(sessionId, () => invoke('chat_delete_session', { sessionId }));
    } catch (err: unknown) {
      toast.error(`刪除對話失敗：${err}`);
    }
  };

  const handleExportSession = async (sessionId: string, format: 'markdown' | 'json') => {
    try {
      const savedPath = await invoke<string | null>('chat_export_session', {
        sessionId,
        format,
      });
      if (savedPath) {
        toast.success(`已匯出對話至：${savedPath}`);
      }
    } catch (err: unknown) {
      toast.error(`匯出對話失敗：${err}`);
    }
  };

  const handleApplySystemPrompt = async (nextPrompt: string) => {
    setSystemPrompt(nextPrompt);
    systemPromptRef.current = nextPrompt;
    try {
      if (activeSessionIdRef.current) {
        await invoke('chat_update_session', {
          sessionId: activeSessionIdRef.current,
          title: null,
          systemPrompt: nextPrompt,
          pinned: null,
        });
        await refreshSessions();
      } else if (nextPrompt.trim() && !incognito) {
        await ensureSession('新對話');
      }
      toast.success(nextPrompt.trim() ? '已套用系統提示詞' : '已清除系統提示詞');
    } catch (err: unknown) {
      toast.error(`儲存系統提示詞失敗：${err}`);
    }
  };

  const handleSaveCustomTemplate = async (
    name: string,
    description: string,
    content: string
  ) => {
    try {
      await invoke<PromptTemplate>('chat_upsert_prompt_template', {
        id: null,
        name,
        description,
        content,
      });
      const updated = await invoke<PromptTemplate[]>('chat_list_prompt_templates');
      setCustomTemplates(updated);
      toast.success(`已儲存範本「${name}」`);
    } catch (err: unknown) {
      toast.error(`儲存範本失敗：${err}`);
    }
  };

  const handleDeleteCustomTemplate = async (id: string) => {
    try {
      await invoke('chat_delete_prompt_template', { id });
      setCustomTemplates((prev) => prev.filter((t) => t.id !== id));
    } catch (err: unknown) {
      toast.error(`刪除範本失敗：${err}`);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    if (await copyText(text)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    }
  };

  const handleClearHistory = async () => {
    if (
      await confirm({
        title: '清空目前對話訊息',
        message: incognito
          ? '確定要清空目前畫面中的所有訊息嗎？'
          : '確定要清空目前畫面中的所有訊息嗎？（將同時清空此會話已儲存的訊息）',
        confirmText: '清空',
        danger: true,
      })
    ) {
      const reset = [createWelcomeMessage()];
      setMessages(reset);
      if (activeSessionIdRef.current) {
        await persistMessagesToDb(activeSessionIdRef.current, reset);
      }
    }
  };

  const handleImageUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (e.target?.result) {
        setImages((prev) => [
          ...prev,
          { url: e.target!.result as string, name: file.name },
        ]);
      }
    };
    reader.readAsDataURL(file);
  };

  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        handleImageUpload(file);
        continue;
      }
      if (!isSupportedTextAttachment(file)) {
        toast.error(
          `暫不支援「${file.name}」格式；目前支援圖片與純文字、Markdown、程式碼、JSON/YAML/CSV 等文字檔案。`
        );
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        toast.error(
          `檔案「${file.name}」大小 (${formatFileSize(file.size)}) 超過單檔 512 KB 上限。`
        );
        continue;
      }
      try {
        const rawText = await file.text();
        const truncated = rawText.length > MAX_ATTACHMENT_CHARS;
        const content = truncated ? rawText.slice(0, MAX_ATTACHMENT_CHARS) : rawText;
        const att: ChatAttachment = {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name,
          mimeType: file.type || 'text/plain',
          size: file.size,
          content,
          truncated,
        };
        setAttachments((prev) => [...prev, att]);
      } catch (err: unknown) {
        toast.error(`讀取檔案「${file.name}」失敗：${err}`);
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.clipboardData && e.clipboardData.items) {
      for (let i = 0; i < e.clipboardData.items.length; i++) {
        const item = e.clipboardData.items[i];
        if (item.type.indexOf('image') !== -1) {
          const file = item.getAsFile();
          if (file) {
            handleImageUpload(file);
          }
        }
      }
    }
  };

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  // 從 AudioView 帶入辨識結果至對話輸入框
  const lastConsumedTranscriptIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingAudioTranscript || lastConsumedTranscriptIdRef.current === pendingAudioTranscript.id) {
      return;
    }
    lastConsumedTranscriptIdRef.current = pendingAudioTranscript.id;
    const text = pendingAudioTranscript.text.trim();
    if (!text) return;
    Promise.resolve().then(() => {
      setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
      onConsumedAudioTranscript?.();
      textareaRef.current?.focus();
    });
  }, [pendingAudioTranscript, onConsumedAudioTranscript]);

  // 從 CodeView 帶入檔案附件與／或提問詞至對話輸入框
  const lastConsumedCodeIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingCodeToChat || lastConsumedCodeIdRef.current === pendingCodeToChat.id) {
      return;
    }
    lastConsumedCodeIdRef.current = pendingCodeToChat.id;
    Promise.resolve().then(() => {
      if (pendingCodeToChat.attachments?.length) {
        setAttachments((prev) => [...prev, ...pendingCodeToChat.attachments!]);
      }
      if (pendingCodeToChat.prompt?.trim()) {
        const text = pendingCodeToChat.prompt.trim();
        setInput((prev) => (prev.trim() ? `${prev.trim()}\n\n${text}` : text));
      }
      onConsumedCodeToChat?.();
      textareaRef.current?.focus();
    });
  }, [pendingCodeToChat, onConsumedCodeToChat]);

  // 麥克風錄音秒數計時
  useEffect(() => {
    if (!isMicRecording) return;
    const started = Date.now();
    const timer = setInterval(() => {
      setMicRecordingSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isMicRecording]);

  const stopTtsPlayback = useCallback(() => {
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current.src = '';
      ttsAudioRef.current = null;
    }
    if (ttsObjectUrlRef.current) {
      URL.revokeObjectURL(ttsObjectUrlRef.current);
      ttsObjectUrlRef.current = null;
    }
    setSpeakingMsgId(null);
  }, []);

  // 畫面遮住時不可繼續朗讀對話內容
  useEffect(
    () =>
      useWorkspaceStore.subscribe((s) => {
        if (s.environmentCovered) stopTtsPlayback();
      }),
    [stopTtsPlayback],
  );

  // 元件卸載時釋放麥克風與音訊播放資源
  useEffect(() => {
    return () => {
      if (micRecorderRef.current && micRecorderRef.current.state !== 'inactive') {
        try {
          micRecorderRef.current.stop();
        } catch {
          // 忽略關閉例外
        }
      }
      if (micStreamRef.current) {
        for (const track of micStreamRef.current.getTracks()) {
          track.stop();
        }
        micStreamRef.current = null;
      }
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause();
        ttsAudioRef.current.src = '';
        ttsAudioRef.current = null;
      }
      if (ttsObjectUrlRef.current) {
        URL.revokeObjectURL(ttsObjectUrlRef.current);
        ttsObjectUrlRef.current = null;
      }
    };
  }, []);

  const handleToggleMicInput = async () => {
    if (isMicRecording) {
      const rec = micRecorderRef.current;
      if (rec && rec.state !== 'inactive') {
        rec.stop();
      }
      setIsMicRecording(false);
      setMicRecordingSec(0);
      return;
    }

    if (asrStatus.state !== 'running') {
      toast.info('語音辨識引擎 (ASR) 尚未啟動，請至「配置 → 語音引擎」開啟。');
      openConfigPage('audio_engine');
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast.error('目前 WebView 環境不支援麥克風錄音 API。');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;
      micChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      micRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          micChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const blob = new Blob(micChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        micChunksRef.current = [];
        for (const track of stream.getTracks()) {
          track.stop();
        }
        micStreamRef.current = null;
        if (blob.size === 0) return;

        setIsMicTranscribing(true);
        try {
          const prepared = await convertAudioBlobToWav(blob);
          const formData = new FormData();
          formData.append('file', prepared.blob, prepared.filename);
          formData.append('model', asrStatus.served_model_name || 'Qwen3-ASR-1.7B');
          formData.append('response_format', 'json');
          const headers: Record<string, string> = {};
          if (status.api_key) {
            headers['Authorization'] = `Bearer ${status.api_key}`;
          }
          const resp = await fetch(`${asrStatus.endpoint}/audio/transcriptions`, {
            method: 'POST',
            headers,
            body: formData,
          });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
          }
          const data = (await resp.json()) as { text?: unknown };
          const text = typeof data?.text === 'string' ? data.text.trim() : '';
          if (text) {
            setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
            textareaRef.current?.focus();
          } else {
            toast.info('未辨識出有效語音文字。');
          }
        } catch (err: unknown) {
          toast.error(`語音輸入辨識失敗：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setIsMicTranscribing(false);
        }
      };

      recorder.start();
      setMicRecordingSec(0);
      setIsMicRecording(true);
    } catch (err: unknown) {
      toast.error(`無法存取麥克風：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSpeakToggle = async (msgId: string, content: string) => {
    if (speakingMsgId === msgId) {
      stopTtsPlayback();
      return;
    }
    stopTtsPlayback();

    if (ttsStatus.state !== 'running') {
      toast.info('語音合成引擎 (TTS) 尚未啟動，請至「配置 → 語音引擎」開啟。');
      openConfigPage('audio_engine');
      return;
    }

    const cleanText = stripMarkdownForTts(content);
    if (!cleanText) {
      toast.info('此訊息沒有可朗讀的文字內容。');
      return;
    }

    setTtsLoadingMsgId(msgId);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }
      const body: Record<string, unknown> = {
        model: ttsStatus.served_model_name || 'Qwen3-TTS-1.7B',
        input: cleanText,
        response_format: 'wav',
      };
      if (defaultTtsVoice.trim()) {
        body.voice = defaultTtsVoice.trim();
      }

      const resp = await fetch(`${ttsStatus.endpoint}/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      }
      const blob = await resp.blob();
      if (blob.size === 0) {
        throw new Error('TTS 伺服器回傳空音訊');
      }
      if (useWorkspaceStore.getState().environmentCovered) return;
      const url = URL.createObjectURL(blob);
      ttsObjectUrlRef.current = url;
      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      audio.onended = () => stopTtsPlayback();
      audio.onerror = () => stopTtsPlayback();
      setSpeakingMsgId(msgId);
      await audio.play();
    } catch (err: unknown) {
      stopTtsPlayback();
      toast.error(`語音朗讀失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTtsLoadingMsgId((prev) => (prev === msgId ? null : prev));
    }
  };

  const handleSend = async () => {
    if (
      (!input.trim() && images.length === 0 && attachments.length === 0) ||
      isGenerating ||
      status.state !== 'running'
    ) {
      return;
    }

    const trimmedInput = input.trim();
    const userMessageId = `msg-${Date.now()}`;
    const userMessage: ChatMessage = {
      id: userMessageId,
      role: 'user',
      content: trimmedInput,
      images: images.length > 0 ? [...images] : undefined,
      attachments: attachments.length > 0 ? [...attachments] : undefined,
      timestamp: Date.now(),
    };

    const hadUserBefore = messages.some((m) => !m.excludeFromContext && m.role === 'user');
    const derivedTitle = deriveSessionTitle(trimmedInput, attachments);

    await withGenerationLock(async (abortController) => {
      const { sessionId, title } = await ensureSession(hadUserBefore ? undefined : derivedTitle);
      const titleOverride =
        !hadUserBefore && (title === '新對話' || !title.trim()) ? derivedTitle : undefined;

      stickToBottomRef.current = true;
      setInput('');
      setImages([]);
      setAttachments([]);

      await runAssistantGeneration({
        abortController,
        historyWithUser: [...messages, userMessage],
        targetUserMsg: userMessage,
        assistantMsgId: `asst-${Date.now()}`,
        sessionId,
        titleOverride,
        saveHistoryFirst: true,
      });
    });
  };

  const handleRegenerate = async (assistantId: string) => {
    if (isGenerating || status.state !== 'running') return;
    const idx = messages.findIndex((m) => m.id === assistantId);
    if (idx < 0) return;

    let userIdx = -1;
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && !messages[i].excludeFromContext) {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) {
      toast.error('找不到對應的上一個使用者提問，無法重新生成。');
      return;
    }

    const historyWithUser = messages.slice(0, idx);
    const targetUserMsg = messages[userIdx];

    await withGenerationLock(async (abortController) => {
      const { sessionId } = await ensureSession();
      stickToBottomRef.current = true;
      await runAssistantGeneration({
        abortController,
        historyWithUser,
        targetUserMsg,
        assistantMsgId: `asst-${Date.now()}`,
        sessionId,
      });
    });
  };

  const handleEditSave = async (msgId: string, newContent: string, resubmit: boolean) => {
    if (isGenerating) return;
    const idx = messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;

    const editedList = dropCompactionsFrom(
      messages.map((m) => (m.id === msgId ? { ...m, content: newContent } : m)),
      idx,
    );

    if (resubmit && editedList[idx].role === 'user' && status.state === 'running') {
      const historyWithUser = editedList.slice(0, idx + 1);
      const targetUserMsg = historyWithUser[idx];
      await withGenerationLock(async (abortController) => {
        const { sessionId } = await ensureSession();
        stickToBottomRef.current = true;
        await runAssistantGeneration({
          abortController,
          historyWithUser,
          targetUserMsg,
          assistantMsgId: `asst-${Date.now()}`,
          sessionId,
        });
      });
    } else {
      setMessages(editedList);
      if (activeSessionIdRef.current) {
        await persistMessagesToDb(activeSessionIdRef.current, editedList);
      }
    }
  };

  const handleDeleteMessage = async (msgId: string) => {
    if (isGenerating) return;
    const filtered = dropCompactionsFrom(
      messages,
      messages.findIndex((m) => m.id === msgId),
    ).filter((m) => m.id !== msgId);
    const nextList = filtered.length > 0 ? filtered : [createWelcomeMessage()];
    setMessages(nextList);
    if (activeSessionIdRef.current) {
      await persistMessagesToDb(activeSessionIdRef.current, nextList);
    }
  };

  const handleToggleWebCitations = (id: string) => {
    setExpandedWebCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleToggleRagCitations = (id: string) => {
    setExpandedCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  // 傳給 ChatMessageItem 的函式必須參考固定，否則 React.memo 無效
  const onCopyMessage = useStableCallback(handleCopy);
  const onSpeakToggle = useStableCallback(handleSpeakToggle);
  const onToggleWebCitations = useStableCallback(handleToggleWebCitations);
  const onToggleRagCitations = useStableCallback(handleToggleRagCitations);
  const onEditSave = useStableCallback(handleEditSave);
  const onDeleteMessage = useStableCallback(handleDeleteMessage);
  const onRegenerate = useStableCallback(handleRegenerate);
  const onOpenImage = useStableCallback((messageId: string, imageIndex: number) => {
    setSelectedImageId(makeChatImageId(messageId, imageIndex));
  });

  const conversationImages = useMemo(() => collectConversationImages(messages), [messages]);
  const activeImageId =
    selectedImageId && conversationImages.some((img) => img.id === selectedImageId)
      ? selectedImageId
      : null;

  const contextUsage = useMemo(
    () =>
      estimateContextUsage({
        messages,
        systemPrompt: joinSystemPrompts(projectInstructions, systemPrompt),
        draftInput: input,
        draftAttachments: attachments,
        draftImageCount: images.length,
        contextWindow,
      }),
    [attachments, contextWindow, images.length, input, messages, projectInstructions, systemPrompt]
  );

  const commitTopTitle = () => {
    const trimmed = topTitleDraft.trim();
    setEditingTopTitle(false);
    if (trimmed && trimmed !== activeTitle) {
      if (activeSessionId) {
        void handleRenameSession(activeSessionId, trimmed);
      } else {
        setActiveTitle(trimmed);
      }
    }
  };

  return (
    <div className="chat-workbench">
      {sidebarOpen && !incognito && (
        <ChatSidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          searchQuery={searchQuery}
          isGenerating={isGenerating}
          inProject={projectId !== null}
          onSearchChange={setSearchQuery}
          onSelectSession={(id) => void handleSelectSession(id)}
          onNewChat={handleNewChat}
          onRenameSession={(id, title) => void handleRenameSession(id, title)}
          onTogglePinSession={(id, pinned) => void handleTogglePinSession(id, pinned)}
          onDeleteSession={(id) => void handleDeleteSession(id)}
          onMoveSession={hasProjects ? setMovingSession : undefined}
          onCopySession={hasProjects && !incognito ? setCopyingSession : undefined}
          onManageProjectsSession={
            hasProjects && !incognito ? setManagingProjectsSession : undefined
          }
          onExportSession={(id, fmt) => void handleExportSession(id, fmt)}
          onCollapse={() => setSidebarOpen(false)}
        />
      )}

      <div
        className="chat-container"
        onDragEnter={(e) => {
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingFiles(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepthRef.current = 0;
          setIsDraggingFiles(false);
          if (e.dataTransfer?.files?.length) {
            void processFiles(e.dataTransfer.files);
          }
        }}
      >
        {isDraggingFiles && (
          <div className="chat-drop-overlay">
            <div className="chat-drop-card">
              <Paperclip size={26} color="var(--text-cyan)" />
              <div>放開滑鼠以附加圖片或文字／程式碼檔案至本次提問</div>
            </div>
          </div>
        )}

        {/* Chat 2.0 頂部工作列 */}
        <div className="chat-topbar">
          <div className="chat-topbar-left">
            {!sidebarOpen && !incognito && (
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => setSidebarOpen(true)}
                title="展開對話列表"
                aria-label="展開對話列表"
              >
                <PanelLeftOpen size={15} />
              </button>
            )}

            {editingTopTitle ? (
              <div className="chat-session-rename" style={{ maxWidth: 320 }}>
                <input
                  type="text"
                  className="chat-rename-input"
                  value={topTitleDraft}
                  autoFocus
                  onChange={(e) => setTopTitleDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitTopTitle();
                    } else if (e.key === 'Escape') {
                      setEditingTopTitle(false);
                    }
                  }}
                  onBlur={commitTopTitle}
                />
                <button
                  type="button"
                  className="chat-session-action-btn"
                  onClick={commitTopTitle}
                  title="確認標題"
                >
                  <Check size={13} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="chat-topbar-title"
                onClick={() => {
                  if (activeSessionId && !isGenerating) {
                    setTopTitleDraft(activeTitle);
                    setEditingTopTitle(true);
                  }
                }}
                title={
                  incognito
                    ? t('chat.incognitoTitleHint')
                    : activeSessionId
                    ? '點擊修改對話標題'
                    : '傳送首則訊息後將自動建立並儲存對話'
                }
              >
                {activeTitle}
              </button>
            )}
            {projectInstructions.trim() && (
              <span className="chat-project-chip" title={projectInstructions}>
                {t('workspace.instructionsApplied')}
              </span>
            )}
            {(workspacePath.trim() || workspaceRepos.length > 0) && (() => {
              const activeRepo =
                (activeRepoId ? workspaceRepos.find((r) => r.id === activeRepoId) : undefined) ??
                workspaceRepos[0];
              const label =
                activeRepo?.displayName ||
                workspacePath.split(/[\\/]/).filter(Boolean).pop() ||
                workspacePath;
              const extraCount = workspaceRepos.length > 1 ? workspaceRepos.length - 1 : 0;
              return (
                <button
                  type="button"
                  className="chat-workspace-chip"
                  title={activeRepo ? activeRepo.localPath : workspacePath}
                  onClick={() => onOpenCodeTab?.()}
                >
                  <FolderGit2 size={12} />
                  <span>
                    {label}
                    {extraCount > 0 ? ` (+${extraCount})` : ''}
                  </span>
                </button>
              );
            })()}
          </div>

          <div className="chat-topbar-right">
            {conversationImages.length > 0 && (
              <button
                type="button"
                className={`toggle-btn ${activeImageId ? 'active' : ''}`}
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
                <ImageIcon size={13} />
                <span>{t('chatImages.galleryButton', { count: conversationImages.length })}</span>
              </button>
            )}
            {onToggleSplitView && (
              <button
                type="button"
                className={`toggle-btn ${isSplitView ? 'active' : ''}`}
                onClick={onToggleSplitView}
                title={t('code.toggleSplitHint')}
              >
                <Columns2 size={13} />
                <span>{isSplitView ? t('code.splitExit') : t('code.splitCode')}</span>
              </button>
            )}
            <button
              type="button"
              className={`toggle-btn ${systemPrompt.trim() ? 'active' : ''}`}
              onClick={() => setPromptModalOpen(true)}
              title={
                systemPrompt.trim()
                  ? `已啟用系統提示詞：${systemPrompt.slice(0, 80)}`
                  : '設定 System Prompt 與提示詞範本'
              }
            >
              <FileText size={13} />
              <span>{systemPrompt.trim() ? 'System Prompt (已設定)' : 'System Prompt'}</span>
            </button>

            {activeSessionId && (
              <>
                <button
                  type="button"
                  className="toggle-btn"
                  onClick={() => void handleExportSession(activeSessionId, 'markdown')}
                  title="匯出為 Markdown (.md)"
                >
                  <Download size={13} />
                  <span>MD</span>
                </button>
                <button
                  type="button"
                  className="toggle-btn"
                  onClick={() => void handleExportSession(activeSessionId, 'json')}
                  title="匯出為 JSON (.json)"
                >
                  <Download size={13} />
                  <span>JSON</span>
                </button>
              </>
            )}

            {incognito && realMessages.length > 0 && (
              <button
                type="button"
                className="toggle-btn"
                disabled={isGenerating || isSavingIncognito || isIncognitoSavedUpToDate}
                onClick={() => {
                  if (hasProjects) setSavingIncognitoModal(true);
                  else void handleSaveIncognitoChat(null, t('workspace.general'));
                }}
                title={t('workspace.saveToLibraryHint')}
              >
                {isSavingIncognito ? (
                  <Loader2 size={13} className="spin" />
                ) : isIncognitoSavedUpToDate ? (
                  <Check size={13} />
                ) : (
                  <BookmarkPlus size={13} />
                )}
                <span>
                  {t(isIncognitoSavedUpToDate ? 'workspace.savedBadge' : 'workspace.saveToLibrary')}
                </span>
              </button>
            )}

            {(!sidebarOpen || incognito) && (
              <button
                type="button"
                className="toggle-btn"
                onClick={handleNewChat}
                disabled={isGenerating}
                title="開始全新對話"
              >
                <Plus size={13} />
                <span>新對話</span>
              </button>
            )}
          </div>
        </div>

        {/* 訊息流列表 */}
        <div className="chat-messages" ref={messagesContainerRef} onScroll={handleMessagesScroll}>
          {messages.map((msg) => (
            <ChatMessageItem
              key={msg.id}
              msg={msg}
              isCopied={copiedId === msg.id}
              isWebExpanded={Boolean(expandedWebCitations[msg.id])}
              isRagExpanded={Boolean(expandedCitations[msg.id])}
              isStreaming={streamingMsgId === msg.id}
              liveReasoningMs={streamingMsgId === msg.id ? liveReasoningMs : undefined}
              onSkipThinking={
                streamingMsgId === msg.id && canSkipThinking ? skipThinking : undefined
              }
              isSpeaking={speakingMsgId === msg.id}
              isTtsLoading={ttsLoadingMsgId === msg.id}
              canModify={!isGenerating && msg.id !== 'welcome'}
              canRegenerate={
                !isGenerating &&
                status.state === 'running' &&
                msg.role === 'assistant' &&
                msg.id !== 'welcome' &&
                !msg.excludeFromContext
              }
              canResubmitEdit={!isGenerating && status.state === 'running'}
              speculativeLabel={speculativeLabel}
              onCopy={onCopyMessage}
              onSpeakToggle={onSpeakToggle}
              onToggleWebCitations={onToggleWebCitations}
              onToggleRagCitations={onToggleRagCitations}
              onEditSave={onEditSave}
              onDelete={onDeleteMessage}
              onRegenerate={onRegenerate}
              onOpenImage={onOpenImage}
              activeImageId={activeImageId}
            />
          ))}
        </div>

        {/* 輸入區塊 */}
        <div className="chat-input-container">
          {status.state === 'running' && isImageServing && (
            <div
              className="chat-web-bar"
              style={{
                borderColor: 'rgba(245, 158, 11, 0.35)',
                backgroundColor: 'rgba(245, 158, 11, 0.08)',
              }}
            >
              <span className="chat-rag-label">
                <ImageIcon size={13} color="var(--text-amber)" />
                <span>
                  目前運行中的模型為影像引擎 <strong>{status.served_model_name}</strong>（非對話
                  LLM）。請切換至「圖片 (Image)」進行文生圖或參考圖編輯。
                </span>
              </span>
              {onOpenImageTab && (
                <button type="button" className="chat-rag-link" onClick={onOpenImageTab}>
                  前往圖片介面 →
                </button>
              )}
            </div>
          )}

          {/* RAG 知識庫選擇條 */}
          {ragEnabled && (
            <div className="chat-rag-bar">
              <span className="chat-rag-label">
                <BookOpen size={12} color="var(--text-sky)" />
                <span>掛載知識庫：</span>
              </span>
              {kbList.length === 0 ? (
                <button type="button" className="chat-rag-link" onClick={onOpenRagTab}>
                  尚無知識庫，點擊前往「知識庫 (RAG)」建立 →
                </button>
              ) : (
                <div className="chat-rag-pills">
                  {kbList.map((kb) => {
                    const active = selectedKbIds.includes(kb.id);
                    return (
                      <button
                        key={kb.id}
                        type="button"
                        className={`chat-rag-pill ${active ? 'active' : ''}`}
                        onClick={() => onToggleKbId(kb.id)}
                        title={`${kb.doc_count} 份文件 · ${kb.chunk_count} 個切片`}
                      >
                        <span>{kb.name}</span>
                        <span className="chat-rag-count">{kb.chunk_count}</span>
                      </button>
                    );
                  })}
                  <button type="button" className="chat-rag-link" onClick={onOpenRagTab}>
                    管理
                  </button>
                </div>
              )}
            </div>
          )}

          {/* WebSearch 狀態條 */}
          {webSearchEnabled && (
            <div className="chat-web-bar">
              <span className="chat-rag-label">
                <Globe size={12} color="var(--text-green)" />
                <span>
                  網路搜尋引擎：<strong>{formatWebProviderLabel(webSearchConfig.provider)}</strong>
                </span>
                <span className="chat-web-sub">
                  · 最多 {webSearchConfig.max_results} 筆
                  {webSearchConfig.fetch_page_content
                    ? ` · 擷取前 ${webSearchConfig.fetch_top_n} 筆正文`
                    : ' · 僅摘要'}
                </span>
              </span>
              <button type="button" className="chat-rag-link" onClick={onOpenWebSearchSettings}>
                引擎與測試設定
              </button>
            </div>
          )}

          {/* Agent 工具與 MCP 狀態條 */}
          {agentToolsEnabled && (
            <div className="chat-tools-bar">
              <span className="chat-rag-label">
                <Wrench size={12} color="var(--text-sky)" />
                <span>
                  Agent 工具已啟用：<strong>{toolsRegistry.tools.length}</strong> 個可用工具
                </span>
                <span className="chat-web-sub">
                  （最多 {mcpConfig.max_tool_rounds} 輪 · MCP 已載入 {mcpTools.length} 項
                  {toolsRegistry.hasBuiltinCodeTools ? ' · 含工作區程式工具' : ''}）
                </span>
              </span>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                {(workspacePath.trim() || workspaceRepos.length > 0) && onOpenCodeTab && (
                  <button type="button" className="chat-rag-link" onClick={onOpenCodeTab}>
                    <Code2 size={11} style={{ marginRight: 3, verticalAlign: '-1px' }} />
                    程式工作台
                  </button>
                )}
                <button type="button" className="chat-rag-link" onClick={openMcpToolsConfig}>
                  管理 MCP 與工具
                </button>
              </div>
            </div>
          )}

          {/* 文字／程式碼附件預覽條 */}
          {attachments.length > 0 && (
            <div className="attachment-strip">
              {attachments.map((att) => (
                <div key={att.id} className="attachment-chip" title={att.name}>
                  <FileCode size={13} color="var(--text-cyan)" />
                  <span>{att.name}</span>
                  <span className="attachment-size">
                    {formatFileSize(att.size)}
                    {att.truncated ? ' · 截斷' : ''}
                  </span>
                  <button
                    type="button"
                    className="attachment-remove-btn"
                    onClick={() => removeAttachment(att.id)}
                    aria-label={`移除附件 ${att.name}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 圖片預覽條 */}
          {images.length > 0 && (
            <div className="image-preview-strip">
              {images.map((img, index) => (
                <div key={index} className="image-preview-card">
                  <img src={img.url} alt="預覽" />
                  <button
                    type="button"
                    className="remove-btn"
                    onClick={() => removeImage(index)}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* 控制列 */}
          <div className="chat-input-controls">
            <div className="controls-left">
              <button
                type="button"
                className={`toggle-btn ${ragEnabled ? 'active-rag' : ''}`}
                onClick={() => onToggleRag(!ragEnabled)}
                title="開啟後，發問時會先檢索勾選的本地知識庫並附上出處"
              >
                <BookOpen size={13} />
                <span>
                  {ragEnabled ? `RAG (${selectedKbIds.length}/${kbList.length})` : 'RAG'}
                </span>
              </button>

              <button
                type="button"
                className={`toggle-btn ${webSearchEnabled ? 'active-web' : ''}`}
                onClick={() => onToggleWebSearch(!webSearchEnabled)}
                title="開啟後，發問前會先透過 WebSearch 引擎搜尋最新網頁資訊並附上引用"
              >
                <Globe size={13} />
                <span>網路搜尋</span>
              </button>

              <button
                type="button"
                className={`toggle-btn ${agentToolsEnabled ? 'active-tools' : ''}`}
                onClick={() => setAgentToolsEnabled(!agentToolsEnabled)}
                title="開啟後，由模型自主決定何時呼叫內建工具 (RAG / WebSearch / 時間 / 生圖) 或已連線的 MCP Server 工具"
              >
                <Wrench size={13} />
                <span>
                  {agentToolsEnabled ? `工具/MCP (${toolsRegistry.tools.length})` : '工具/MCP'}
                </span>
              </button>

              {isInkling || isQwen4 || isNemoChonk ? (
                <div
                  className={`toggle-btn ${reasoningEffort !== 'none' ? 'active' : ''}`}
                  title={
                    isQwen4
                      ? 'Qwen4 35B-A3B 推理深度（none 關閉思考；支援 low / high 預設 / xhigh）'
                      : isNemoChonk
                      ? 'NemoChonk-Nano-95B-A7B 推理深度（支援 low / high 預設 / max；關閉思考會對應至 low）'
                      : 'Inkling 2 Mini 推理深度（none 對應最低等級 0，仍可能輸出簡短思考；更換深度會影響前綴快取）'
                  }
                >
                  <Brain size={13} />
                  <span>深度：</span>
                  <select
                    className="chat-effort-select"
                    value={reasoningEffort}
                    onChange={(e) => setReasoningEffort(e.target.value as ChatReasoningEffort)}
                  >
                    {isQwen4 ? (
                      <>
                        <option value="auto">auto (預設)</option>
                        <option value="none">none (關)</option>
                        <option value="low">low</option>
                        <option value="high">high</option>
                        <option value="xhigh">xhigh</option>
                      </>
                    ) : isNemoChonk ? (
                      <>
                        <option value="auto">auto (預設)</option>
                        <option value="low">low</option>
                        <option value="high">high (預設)</option>
                        <option value="max">max</option>
                      </>
                    ) : (
                      <>
                        <option value="auto">auto (預設)</option>
                        <option value="none">none (0)</option>
                        <option value="minimal">minimal (0.1)</option>
                        <option value="low">low (0.2)</option>
                        <option value="medium">medium (0.7)</option>
                        <option value="high">high (0.9)</option>
                        <option value="xhigh">xhigh (0.99)</option>
                        <option value="max">max</option>
                      </>
                    )}
                  </select>
                </div>
              ) : (
                <button
                  type="button"
                  className={`toggle-btn ${thinkMode ? 'active' : ''}`}
                  onClick={() => setThinkMode(!thinkMode)}
                  title="切換思考鏈模式 (Thinking On / Off)"
                >
                  <Brain size={13} />
                  <span>{thinkMode ? '思考：開' : '思考：關'}</span>
                </button>
              )}

              <button
                type="button"
                className="toggle-btn"
                onClick={() =>
                  setTemperature(temperature < 0.35 ? 0.7 : temperature < 0.85 ? 1 : 0)
                }
                title="切換採樣溫度 (0 貪婪 / 0.7 平衡 / 1.0 Inkling 原生預設)"
              >
                <Sparkles size={13} />
                <span>溫度 {temperature}</span>
              </button>
            </div>

            <div className="controls-right">
              {/* Context Token 用量指示條 */}
              <div
                className={`context-usage-wrap ${contextUsage.level}`}
                title={
                  contextUsage.isExactBase
                    ? `Context ${contextUsage.usedTokens.toLocaleString()} / ${contextUsage.contextWindow.toLocaleString()} (結合伺服器實際統計)`
                    : `Context ~${contextUsage.usedTokens.toLocaleString()} / ${contextUsage.contextWindow.toLocaleString()} (前端即時估算)`
                }
              >
                <div className="context-usage-text">
                  <span>{isCompacting ? t('chat.compacting') : 'Context'}</span>
                  <span className="context-usage-numbers">
                    ~{contextUsage.usedTokens >= 1000 ? `${(contextUsage.usedTokens / 1000).toFixed(1)}k` : contextUsage.usedTokens}
                    {' / '}
                    {contextUsage.contextWindow >= 1000 ? `${Math.round(contextUsage.contextWindow / 1000)}k` : contextUsage.contextWindow}
                    {' '}({contextUsage.ratioPct}%)
                  </span>
                </div>
                <div className="context-usage-track">
                  <div
                    className={`context-usage-fill ${contextUsage.level}`}
                    style={{ width: `${contextUsage.ratioPct}%` }}
                  />
                </div>
              </div>

              <button
                type="button"
                className="btn-icon"
                style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)' }}
                onClick={() => {
                  const sessionId = activeSessionIdRef.current;
                  if (sessionId) {
                    void compactNow({ messages, sessionId, fallbackWindow: contextWindow });
                  }
                }}
                disabled={isGenerating || status.state !== 'running' || !activeSessionId}
                title={t('chat.compactHint')}
                aria-label={t('chat.compactNow')}
              >
                <Layers size={15} />
              </button>

              <button
                type="button"
                className="btn-icon"
                style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)' }}
                onClick={() => void handleClearHistory()}
                disabled={isGenerating}
                title="清空對話"
              >
                <Trash2 size={15} />
              </button>
            </div>
          </div>

          {/* 輸入框（附圖與檔案按鈕整合於輸入框左側） */}
          <div className="chat-input-box">
            <button
              type="button"
              className="chat-attach-icon-btn"
              onClick={() => fileInputRef.current?.click()}
              title="加入圖片或截圖"
              aria-label="加入圖片"
            >
              <ImageIcon size={16} />
            </button>
            <input
              type="file"
              ref={fileInputRef}
              style={{ display: 'none' }}
              accept="image/*"
              onChange={(e) => {
                if (e.target.files?.[0]) {
                  handleImageUpload(e.target.files[0]);
                  e.target.value = '';
                }
              }}
            />
            <button
              type="button"
              className="chat-attach-icon-btn"
              onClick={() => attachmentInputRef.current?.click()}
              title="附加文字、Markdown 或程式碼檔案"
              aria-label="加入檔案"
            >
              <Paperclip size={16} />
            </button>
            <input
              type="file"
              ref={attachmentInputRef}
              multiple
              style={{ display: 'none' }}
              onChange={(e) => {
                if (e.target.files?.length) {
                  void processFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />

            <textarea
              ref={textareaRef}
              className="chat-textarea"
              placeholder={
                status.state === 'running'
                  ? '輸入訊息... (Shift+Enter 換行，Ctrl+V 貼上圖片，或拖放程式碼／文字檔至此)'
                  : status.state === 'starting'
                  ? '語言引擎載入模型中，請稍候...'
                  : t('chat.engineStopped')
              }
              rows={1}
              value={input}
              disabled={status.state !== 'running' && !isGenerating}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (status.state === 'running') {
                    void handleSend();
                  }
                }
              }}
            />

            <button
              type="button"
              className={`btn chat-mic-btn ${
                isMicRecording ? 'btn-danger audio-recording-pulse' : 'btn-secondary'
              }`}
              disabled={isGenerating || isMicTranscribing}
              onClick={() => void handleToggleMicInput()}
              title={
                isMicTranscribing
                  ? '語音辨識中...'
                  : isMicRecording
                  ? `點擊停止錄音 (${micRecordingSec}s)`
                  : asrStatus.state === 'running'
                  ? '麥克風語音輸入 (Qwen3-ASR)'
                  : '語音辨識引擎尚未啟動（點擊前往設定）'
              }
            >
              {isMicTranscribing ? (
                <Loader2 size={15} className="spin-icon" />
              ) : isMicRecording ? (
                <>
                  <Square size={13} />
                  <span style={{ fontSize: 11 }}>{micRecordingSec}s</span>
                </>
              ) : (
                <Mic size={15} color={asrStatus.state === 'running' ? 'var(--text-sky)' : undefined} />
              )}
            </button>

            {isGenerating ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={stopGenerating}
                title="停止生成"
              >
                <RotateCw size={14} />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSend()}
                disabled={
                  status.state !== 'running' ||
                  (!input.trim() && images.length === 0 && attachments.length === 0)
                }
                title={
                  status.state === 'running'
                    ? '傳送訊息 (Enter)'
                    : status.state === 'starting'
                    ? '語言引擎載入模型中，暫時無法傳送'
                    : t('chat.engineStopped')
                }
              >
                <Send size={15} />
              </button>
            )}
          </div>
        </div>
      </div>

      {activeImageId && (
        <ChatImageDrawer
          images={conversationImages}
          activeImageId={activeImageId}
          onSelectImage={setSelectedImageId}
          onClose={() => setSelectedImageId(null)}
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

      {savingIncognitoModal && (
        <MoveToProjectModal
          itemName={incognitoSaveTitle}
          currentProjectId={projectId}
          includeCurrent
          title={t('workspace.saveToLibraryTitle')}
          onMove={(id, name) => void handleSaveIncognitoChat(id, name)}
          onClose={() => setSavingIncognitoModal(false)}
        />
      )}

      {promptModalOpen && (
        <SystemPromptModal
          currentPrompt={systemPrompt}
          customTemplates={customTemplates}
          onApply={(p) => void handleApplySystemPrompt(p)}
          onSaveCustomTemplate={handleSaveCustomTemplate}
          onDeleteCustomTemplate={handleDeleteCustomTemplate}
          onClose={() => setPromptModalOpen(false)}
        />
      )}

      {pendingApproval && (
        <ToolApprovalModal request={pendingApproval} onResolve={resolveToolApproval} />
      )}
    </div>
  );
};
