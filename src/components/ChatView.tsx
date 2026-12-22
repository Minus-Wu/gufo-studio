import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import {
  BookOpen,
  Brain,
  Check,
  Download,
  FileCode,
  FileText,
  Globe,
  Image as ImageIcon,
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
  AsrServerStatus,
  ChatAttachment,
  ChatMessage,
  ChatReasoningEffort,
  ChatSessionDetail,
  ChatSessionSummary,
  KnowledgeBaseSummary,
  McpToolCallResult,
  MessageImage,
  ModelFamily,
  PromptTemplate,
  RagConfig,
  RagSearchHit,
  RagSearchResponse,
  ServerReasoningEffort,
  ServerStatus,
  ToolCallTrace,
  TtsServerStatus,
  WebSearchConfig,
  WebSearchHit,
  WebSearchResponse,
} from '../types';
import { useStudioStore } from '../store/useStudioStore';
import { raceAbort } from '../utils/abort';
import {
  AggregatedToolCall,
  ToolCallAccumulator,
  ToolCallDelta,
  buildOpenAiToolsList,
  formatCurrentDateTimeToolResult,
  formatToolResultForModel,
  normalizeGenerateImageArgs,
  safeParseToolArgs,
} from '../utils/toolCalling';
import { isImageModelFamily, isTurboImageFamily } from '../utils/imageModels';
import {
  createJpegThumbnailBase64,
  ImageGallerySettings,
  ImageMetadataPayload,
} from '../utils/imageEncoding';
import { convertAudioBlobToWav, stripMarkdownForTts } from '../utils/audioHelpers';
import {
  buildWebSearchPromptBlock,
  formatWebProviderLabel,
} from '../utils/webSearchHelpers';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import { useT } from '../utils/useI18n';
import {
  buildRagPromptBlock,
  buildServerMetrics,
  deriveSessionTitle,
  estimateContextUsage,
  formatAttachmentsPromptBlock,
  formatFileSize,
  isSupportedTextAttachment,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_CHARS,
  round1,
  WELCOME_MESSAGE_CONTENT,
} from '../utils/chatHelpers';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatSidebar } from './chat/ChatSidebar';
import { SystemPromptModal } from './chat/SystemPromptModal';
import { copyText } from './CopyButton';
import { useConfirm, useToast } from './ToastProvider';

interface ChatViewProps {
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
  onOpenModelConfig?: () => void;
  asrStatus?: AsrServerStatus;
  ttsStatus?: TtsServerStatus;
  defaultTtsVoice?: string;
  onOpenAudioConfig?: () => void;
  pendingAudioTranscript?: { id: number; text: string } | null;
  onConsumedAudioTranscript?: () => void;
}

type ApiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface ApiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ApiContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: AggregatedToolCall[];
  tool_call_id?: string;
  name?: string;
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
  const { statusNote: _statusNote, ...rest } = msg;
  return rest;
}

export const ChatView: React.FC<ChatViewProps> = ({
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
  onOpenModelConfig,
  asrStatus,
  ttsStatus,
  defaultTtsVoice = '',
  onOpenAudioConfig,
  pendingAudioTranscript,
  onConsumedAudioTranscript,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const agentToolsEnabled = useStudioStore((s) => s.agentToolsEnabled);
  const setAgentToolsEnabled = useStudioStore((s) => s.setAgentToolsEnabled);
  const mcpConfig = useStudioStore((s) => s.mcpConfig);
  const mcpTools = useStudioStore((s) => s.mcpTools);
  const imageStatus = useStudioStore((s) => s.imageStatus);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const openMcpToolsConfig = useStudioStore((s) => s.openMcpToolsConfig);

  const effectiveFamily = status.model_family || modelFamily || 'qwen3.8-flash-next';
  const isInkling = effectiveFamily === 'inkling-2-mini';
  const isQwen4 = effectiveFamily === 'qwen4-35b-a3b';
  const isImageServing = isImageModelFamily(effectiveFamily);
  const imageToolAvailable =
    !isImageServing && (imageStatus.state === 'running' || sidecarOnDemandWake);

  const toolsRegistry = useMemo(
    () =>
      buildOpenAiToolsList({
        mcpConfig,
        kbList,
        selectedKbIds,
        mcpTools,
        imageToolAvailable,
      }),
    [mcpConfig, kbList, selectedKbIds, mcpTools, imageToolAvailable],
  );
  const speculativeLabel = resolveSpeculativeLabel(status.speculative, effectiveFamily, '草稿');

  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeTitle, setActiveTitle] = useState('新對話');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [promptModalOpen, setPromptModalOpen] = useState(false);
  const [customTemplates, setCustomTemplates] = useState<PromptTemplate[]>([]);
  const [editingTopTitle, setEditingTopTitle] = useState(false);
  const [topTitleDraft, setTopTitleDraft] = useState('');

  const [messages, setMessages] = useState<ChatMessage[]>(() => [createWelcomeMessage()]);
  const [input, setInput] = useState('');
  const [images, setImages] = useState<MessageImage[]>([]);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [liveReasoningMs, setLiveReasoningMs] = useState<number | undefined>(undefined);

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
  /** 進行中的生成；同時作為同步鎖，最後一次儲存完成後才清空。 */
  const abortControllerRef = useRef<AbortController | null>(null);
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

  // 初次掛載載入 SQLite 對話列表與範本庫
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      invoke<ChatSessionSummary[]>('chat_list_sessions', { query: null }),
      invoke<PromptTemplate[]>('chat_list_prompt_templates'),
    ])
      .then(async ([loadedSessions, loadedTemplates]) => {
        if (cancelled) return;
        setSessions(loadedSessions);
        setCustomTemplates(loadedTemplates);
        if (loadedSessions.length > 0) {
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
  }, [showSession]);

  // 搜尋關鍵字 debounce 查詢 SQLite
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      invoke<ChatSessionSummary[]>('chat_list_sessions', {
        query: searchQuery.trim() || null,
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
  }, [searchQuery]);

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

  const refreshSessions = useCallback(async () => {
    try {
      const list = await invoke<ChatSessionSummary[]>('chat_list_sessions', {
        query: searchQueryRef.current.trim() || null,
      });
      setSessions(list);
    } catch (err: unknown) {
      console.error('更新對話列表失敗:', err);
    }
  }, []);

  const persistMessagesToDb = useCallback(
    async (
      sessionId: string,
      nextMessages: ChatMessage[],
      titleOverride?: string
    ): Promise<void> => {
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
    [refreshSessions, status.served_model_name, toast]
  );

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
      const created = await invoke<ChatSessionDetail>('chat_create_session', {
        title: suggestedTitle || '新對話',
        systemPrompt: systemPromptRef.current || null,
        modelName: status.served_model_name || null,
      });
      activeSessionIdRef.current = created.id;
      activeTitleRef.current = created.title;
      setActiveSessionId(created.id);
      setActiveTitle(created.title);
      await refreshSessions();
      return { sessionId: created.id, isNew: true, title: created.title };
    },
    [refreshSessions, status.served_model_name]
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
    setActiveTitle('新對話');
    activeTitleRef.current = '新對話';
    setSystemPrompt('');
    systemPromptRef.current = '';
    setMessages([createWelcomeMessage()]);
    setAttachments([]);
    setImages([]);
    setInput('');
    setEditingTopTitle(false);
  };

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

  const handleDeleteSession = async (sessionId: string) => {
    const target = sessions.find((s) => s.id === sessionId);
    const ok = await confirm({
      title: '刪除對話紀錄',
      message: `確定要永久刪除「${target?.title || '此對話'}」及其所有訊息嗎？`,
      confirmText: '刪除',
      danger: true,
    });
    if (!ok || abortControllerRef.current) return;

    // 刪除期間佔用生成鎖，避免此時送出的訊息寫進已刪除的對話
    abortControllerRef.current = new AbortController();
    try {
      await invoke('chat_delete_session', { sessionId });
      const remaining = await invoke<ChatSessionSummary[]>('chat_list_sessions', {
        query: searchQueryRef.current.trim() || null,
      });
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
    } catch (err: unknown) {
      toast.error(`刪除對話失敗：${err}`);
    } finally {
      abortControllerRef.current = null;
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
      } else if (nextPrompt.trim()) {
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
        message: '確定要清空目前畫面中的所有訊息嗎？（將同時清空此會話已儲存的訊息）',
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

    if (!asrStatus || asrStatus.state !== 'running') {
      toast.info('語音辨識引擎 (ASR) 尚未啟動，請至「配置 → 語音引擎」開啟。');
      onOpenAudioConfig?.();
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

  const handleSpeakToggle = useCallback(
    async (msgId: string, content: string) => {
      if (speakingMsgId === msgId) {
        stopTtsPlayback();
        return;
      }
      stopTtsPlayback();

      if (!ttsStatus || ttsStatus.state !== 'running') {
        toast.info('語音合成引擎 (TTS) 尚未啟動，請至「配置 → 語音引擎」開啟。');
        onOpenAudioConfig?.();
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
    },
    [speakingMsgId, stopTtsPlayback, ttsStatus, status.api_key, defaultTtsVoice, toast, onOpenAudioConfig],
  );

  /**
   * 取得生成鎖後執行 `task`，直到訊息寫入資料庫才釋放。
   * 鎖定期間不可切換對話或再次送出，因此必須在第一個 await 之前呼叫。
   */
  const withGenerationLock = async (task: (abortController: AbortController) => Promise<void>) => {
    if (abortControllerRef.current) return;
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    setIsGenerating(true);
    try {
      await task(abortController);
    } catch (err: unknown) {
      toast.error(
        t('chat.generationFailed', { error: err instanceof Error ? err.message : String(err) }),
      );
    } finally {
      abortControllerRef.current = null;
      setIsGenerating(false);
      setStreamingMsgId(null);
      setLiveReasoningMs(undefined);
    }
  };

  /** 只能在 `withGenerationLock` 內呼叫。 */
  const runAssistantGeneration = async (params: {
    abortController: AbortController;
    historyWithUser: ChatMessage[];
    targetUserMsg: ChatMessage;
    assistantMsgId: string;
    sessionId: string;
    titleOverride?: string;
    /**
     * 生成前先儲存 `historyWithUser`，避免中途關閉程式時遺失提問。
     * 重新生成與編輯重送的歷史已截斷，先存會提早刪掉舊回覆，不可啟用。
     */
    saveHistoryFirst?: boolean;
  }) => {
    const {
      abortController,
      historyWithUser,
      targetUserMsg,
      assistantMsgId,
      sessionId,
      titleOverride,
      saveHistoryFirst,
    } = params;
    const queryText = targetUserMsg.content.trim();
    const activeToolRegistry =
      agentToolsEnabled && toolsRegistry.tools.length > 0 ? toolsRegistry : null;
    const shouldRunRag =
      ragEnabled &&
      selectedKbIds.length > 0 &&
      queryText.length > 0 &&
      !activeToolRegistry?.hasBuiltinRagSearch;
    const shouldRunWeb =
      webSearchEnabled &&
      queryText.length > 0 &&
      !activeToolRegistry?.hasBuiltinWebSearch;
    const initialStatusNote =
      shouldRunRag && shouldRunWeb
        ? '正在檢索知識庫與搜尋網路...'
        : shouldRunWeb
        ? '正在搜尋網路並擷取參考內容...'
        : shouldRunRag
        ? '正在檢索本地知識庫...'
        : activeToolRegistry
        ? '正在思考並評估是否呼叫工具...'
        : undefined;

    const assistantMessage: ChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      statusNote: initialStatusNote,
    };

    // 本次生成專屬的訊息快照。儲存時只能用它，不可讀取畫面狀態，畫面可能已是別的對話。
    let runMessages = [...historyWithUser, assistantMessage];
    setMessages(runMessages);
    setStreamingMsgId(assistantMsgId);
    setLiveReasoningMs(undefined);

    const patchAssistant = (patch: Partial<ChatMessage>) => {
      const applyPatch = (list: ChatMessage[]) =>
        list.map((m) => (m.id === assistantMsgId ? { ...m, ...patch } : m));
      runMessages = applyPatch(runMessages);
      setMessages(applyPatch);
    };

    const historySaved = saveHistoryFirst
      ? persistMessagesToDb(sessionId, historyWithUser, titleOverride)
      : Promise.resolve();
    const persistRun = async () => {
      // 後端不保證兩次寫入的先後，必須等前一次完成，否則較舊的內容可能後寫入
      await historySaved;
      await persistMessagesToDb(sessionId, runMessages, titleOverride);
    };

    let ragHits: RagSearchHit[] = [];
    let ragWarning: string | undefined;
    let ragElapsedMs: number | undefined;
    let webHits: WebSearchHit[] = [];
    let webProviderUsed: string | undefined;
    let webWarning: string | undefined;
    let webElapsedMs: number | undefined;

    const baseUserAttachmentBlock = targetUserMsg.attachments?.length
      ? formatAttachmentsPromptBlock(targetUserMsg.attachments)
      : '';
    let augmentedUserText = [baseUserAttachmentBlock, targetUserMsg.content]
      .filter((s) => s.trim().length > 0)
      .join('\n\n');

    if (shouldRunRag || shouldRunWeb) {
      const ragTask = shouldRunRag
        ? invoke<RagSearchResponse>('rag_search', {
            kbIds: selectedKbIds,
            query: queryText,
          })
            .then((res) => ({ ok: true as const, res }))
            .catch((err: unknown) => ({ ok: false as const, err: String(err) }))
        : Promise.resolve(null);

      const webTask = shouldRunWeb
        ? invoke<WebSearchResponse>('web_search_query', {
            query: queryText,
            configOverride: null,
          })
            .then((res) => ({ ok: true as const, res }))
            .catch((err: unknown) => ({ ok: false as const, err: String(err) }))
        : Promise.resolve(null);

      // 兩個任務都不會 reject，因此只有使用者停止時才會得到 null
      const outcomes = await raceAbort(
        Promise.all([ragTask, webTask]),
        abortController.signal,
      ).catch(() => null);

      if (!outcomes || abortController.signal.aborted) {
        patchAssistant({
          statusNote: undefined,
          excludeFromContext: true,
        });
        await persistRun();
        return;
      }
      const [ragOutcome, webOutcome] = outcomes;

      const prefixParts: string[] = [];

      if (ragOutcome) {
        if (ragOutcome.ok) {
          ragHits = ragOutcome.res.hits || [];
          ragWarning = ragOutcome.res.warning || undefined;
          ragElapsedMs = ragOutcome.res.elapsed_ms;
          if (ragHits.length > 0) {
            const ragInstruction = buildRagPromptBlock(ragHits, ragConfig.system_prompt_template);
            if (ragInstruction) {
              prefixParts.push(ragInstruction);
            }
          }
        } else {
          ragWarning = `知識庫檢索失敗：${ragOutcome.err}`;
        }
      }

      if (webOutcome) {
        if (webOutcome.ok) {
          webHits = webOutcome.res.hits || [];
          webProviderUsed = webOutcome.res.provider_used;
          webWarning = webOutcome.res.warning || undefined;
          webElapsedMs = webOutcome.res.elapsed_ms;
          if (webHits.length > 0) {
            prefixParts.push(buildWebSearchPromptBlock(webHits, webSearchConfig.prompt_template));
          } else if (!webWarning) {
            webWarning = '本次網路搜尋未找到相關結果，已改由模型直接回答。';
          }
        } else {
          webWarning = `網路搜尋失敗，本次改以原始問題送出：${webOutcome.err}`;
        }
      }

      if (prefixParts.length > 0) {
        augmentedUserText = `${prefixParts.join('\n\n')}\n\n【使用者問題】\n${augmentedUserText}`;
      }

      patchAssistant({
        statusNote: undefined,
        ragHits: ragHits.length > 0 ? ragHits : undefined,
        ragWarning,
        ragElapsedMs,
        webHits: webHits.length > 0 ? webHits : undefined,
        webProviderUsed,
        webWarning,
        webElapsedMs,
      });
    }

    // 格式化 OpenAI 對話歷史 (排除歡迎訊息、錯誤提示與空白回覆)
    const apiMessages: ApiChatMessage[] = [];
    if (systemPromptRef.current.trim()) {
      apiMessages.push({
        role: 'system',
        content: systemPromptRef.current.trim(),
      });
    }

    for (const msg of historyWithUser) {
      if (
        msg.excludeFromContext ||
        (msg.role === 'assistant' && !msg.content.trim())
      ) {
        continue;
      }
      let effectiveText = msg.content;
      if (msg.id === targetUserMsg.id) {
        effectiveText = augmentedUserText;
      } else if (msg.attachments && msg.attachments.length > 0) {
        effectiveText = [formatAttachmentsPromptBlock(msg.attachments), msg.content]
          .filter((s) => s.trim().length > 0)
          .join('\n\n');
      }

      if (msg.role === 'user' && msg.images && msg.images.length > 0) {
        const contentParts: ApiContentPart[] = [];
        if (effectiveText) {
          contentParts.push({ type: 'text', text: effectiveText });
        }
        for (const img of msg.images) {
          contentParts.push({
            type: 'image_url',
            image_url: { url: img.url },
          });
        }
        apiMessages.push({
          role: msg.role,
          content: contentParts,
        });
      } else if (msg.role === 'assistant' && msg.reasoning) {
        apiMessages.push({
          role: 'assistant',
          content: msg.content,
          reasoning_content: msg.reasoning,
        });
      } else {
        apiMessages.push({
          role: msg.role,
          content: effectiveText,
        });
      }
    }

    const startTime = performance.now();
    let firstTokenTime: number | null = null;
    let reasoningStartPerf: number | null = null;
    let reasoningDurationMs: number | undefined;
    let accumulatedContent = '';
    let accumulatedReasoning = '';
    let accumulatedToolTraces: ToolCallTrace[] = [];
    let accumulatedImages: MessageImage[] = [];
    let chunkCount = 0;
    let finalTimings: unknown = null;
    let finalUsage: unknown = null;
    let frameHandle: number | null = null;

    const reasoningTimer = setInterval(() => {
      if (reasoningStartPerf !== null && !accumulatedContent) {
        setLiveReasoningMs(Math.round(performance.now() - reasoningStartPerf));
      }
    }, 200);

    const scheduleFlush = () => {
      if (frameHandle !== null) return;
      frameHandle = requestAnimationFrame(() => {
        frameHandle = null;
        const now = performance.now();
        const elapsedSec = firstTokenTime ? (now - firstTokenTime) / 1000 : 0;
        patchAssistant({
          content: accumulatedContent,
          reasoning: accumulatedReasoning || undefined,
          reasoningDurationMs,
          images: accumulatedImages.length > 0 ? [...accumulatedImages] : undefined,
          toolTraces:
            accumulatedToolTraces.length > 0 ? [...accumulatedToolTraces] : undefined,
          metrics: {
            approximate: true,
            completionTokens: chunkCount,
            tokensPerSec: elapsedSec > 0.2 ? round1(chunkCount / elapsedSec) : undefined,
            ttftMs: firstTokenTime ? Math.round(firstTokenTime - startTime) : undefined,
          },
        });
      });
    };

    const cancelFlush = () => {
      if (frameHandle !== null) {
        cancelAnimationFrame(frameHandle);
        frameHandle = null;
      }
    };

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }

      const maxRounds = activeToolRegistry
        ? Math.min(Math.max(mcpConfig.max_tool_rounds || 5, 1), 12)
        : 1;

      for (let round = 0; round < maxRounds; round++) {
        const requestBody: Record<string, unknown> = {
          model: status.served_model_name || 'flash-next',
          messages: apiMessages,
          stream: true,
          stream_options: { include_usage: true },
          temperature: temperature,
        };
        if (activeToolRegistry) {
          requestBody.tools = activeToolRegistry.tools;
          requestBody.tool_choice = 'auto';
        }
        if (isInkling) {
          if (reasoningEffort === 'none') {
            requestBody.reasoning_effort = 'none';
            requestBody.chat_template_kwargs = { enable_thinking: false };
          } else if (reasoningEffort !== 'auto') {
            requestBody.reasoning_effort = reasoningEffort;
            requestBody.chat_template_kwargs = { enable_thinking: true };
          }
        } else if (isQwen4) {
          if (reasoningEffort === 'none') {
            requestBody.chat_template_kwargs = { enable_thinking: false };
          } else if (reasoningEffort !== 'auto') {
            requestBody.reasoning_effort = reasoningEffort;
            requestBody.chat_template_kwargs = { enable_thinking: true };
          }
        } else {
          requestBody.chat_template_kwargs = { enable_thinking: thinkMode };
        }

        const response = await fetch(`${status.endpoint}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: abortController.signal,
        });

        if (!response.ok) {
          const bodyText = await response.text().catch(() => '');
          let detail = bodyText.trim();
          try {
            const parsed = JSON.parse(bodyText) as {
              error?: { message?: string };
              message?: string;
            };
            detail = parsed?.error?.message || parsed?.message || detail;
          } catch {
            // 非 JSON 錯誤內容
          }
          throw new Error(
            `HTTP ${response.status} ${response.statusText}${detail ? `：${detail.slice(0, 500)}` : ''}`
          );
        }

        const reader = response.body?.getReader();
        const decoder = new TextDecoder('utf-8');
        if (!reader) throw new Error('無法取得回傳流');

        const toolAccumulator = new ToolCallAccumulator();
        let roundContent = '';
        let roundReasoning = '';
        let buffer = '';
        let streamDone = false;

        while (!streamDone) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') {
              streamDone = true;
              break;
            }

            let json: {
              error?: { message?: string } | string;
              usage?: unknown;
              timings?: unknown;
              choices?: Array<{
                timings?: unknown;
                delta?: {
                  reasoning_content?: string;
                  reasoning?: string;
                  content?: string;
                  tool_calls?: ToolCallDelta[];
                };
              }>;
            };
            try {
              json = JSON.parse(payload);
            } catch {
              continue;
            }

            if (json.error) {
              const errMsg =
                typeof json.error === 'string'
                  ? json.error
                  : json.error.message || JSON.stringify(json.error);
              throw new Error(errMsg);
            }
            if (json.usage) finalUsage = json.usage;
            const choice = json.choices?.[0];
            const timings = json.timings ?? choice?.timings;
            if (timings) finalTimings = timings;

            const delta = choice?.delta;
            if (!delta) continue;

            if (delta.tool_calls && delta.tool_calls.length > 0) {
              toolAccumulator.pushDelta(delta.tool_calls);
            }

            const reasoningPiece = delta.reasoning_content || delta.reasoning || '';
            const contentPiece = delta.content || '';
            if (!reasoningPiece && !contentPiece) continue;

            const now = performance.now();
            if (firstTokenTime === null) {
              firstTokenTime = now;
            }
            if (reasoningPiece) {
              if (reasoningStartPerf === null) {
                reasoningStartPerf = now;
              }
              accumulatedReasoning += reasoningPiece;
              roundReasoning += reasoningPiece;
            }
            if (contentPiece) {
              if (reasoningStartPerf !== null && reasoningDurationMs === undefined) {
                reasoningDurationMs = Math.round(now - reasoningStartPerf);
              }
              accumulatedContent += contentPiece;
              roundContent += contentPiece;
            }
            chunkCount++;
            scheduleFlush();
          }
        }

        cancelFlush();

        const roundToolCalls = toolAccumulator.finalize();
        if (
          !activeToolRegistry ||
          roundToolCalls.length === 0 ||
          abortController.signal.aborted
        ) {
          break;
        }

        // 若本輪已有文字輸出且緊接著呼叫工具，加上換行分隔避免下一輪正文黏連
        if (roundContent.trim() && !accumulatedContent.endsWith('\n\n')) {
          accumulatedContent += '\n\n';
        }

        apiMessages.push({
          role: 'assistant',
          content: roundContent.trim() ? roundContent : null,
          reasoning_content: roundReasoning || undefined,
          tool_calls: roundToolCalls,
        });

        for (const tc of roundToolCalls) {
          if (abortController.signal.aborted) break;
          const entry = activeToolRegistry.lookup.get(tc.function.name);
          const traceId = `${tc.id}-${round}-${accumulatedToolTraces.length}`;
          const parsedArgs = safeParseToolArgs(tc.function.arguments);
          const trace: ToolCallTrace = {
            id: traceId,
            name: tc.function.name,
            source: entry?.sourceLabel || 'unknown',
            argumentsJson: tc.function.arguments || '{}',
            status: entry?.requireApproval ? 'pending_approval' : 'running',
          };
          accumulatedToolTraces = [...accumulatedToolTraces, trace];
          patchAssistant({
            statusNote: entry?.requireApproval
              ? `等待使用者核准工具：${tc.function.name}`
              : `正在執行工具：${tc.function.name}...`,
            toolTraces: [...accumulatedToolTraces],
          });

          const updateTrace = (patch: Partial<ToolCallTrace>) => {
            accumulatedToolTraces = accumulatedToolTraces.map((item) =>
              item.id === traceId ? { ...item, ...patch } : item,
            );
            patchAssistant({
              toolTraces: [...accumulatedToolTraces],
            });
          };

          let toolOutput = '';
          if (!entry) {
            toolOutput = JSON.stringify({ error: `Unknown tool: ${tc.function.name}` });
            updateTrace({ status: 'error', result: toolOutput, elapsedMs: 0 });
          } else if (parsedArgs.error) {
            toolOutput = JSON.stringify({ error: parsedArgs.error });
            updateTrace({ status: 'error', result: toolOutput, elapsedMs: 0 });
          } else {
            let approved = true;
            if (entry.requireApproval) {
              approved = await raceAbort(
                confirm({
                  title: '核准執行 Agent 工具',
                  message: `模型請求呼叫工具「${entry.name}」（來源：${entry.sourceLabel}）。\n參數：${tc.function.arguments || '{}'}`,
                  confirmText: '允許執行',
                  cancelText: '拒絕',
                }),
                abortController.signal,
              ).catch(() => false);
            }

            if (!approved || abortController.signal.aborted) {
              toolOutput = JSON.stringify({ error: 'User denied tool execution.' });
              updateTrace({ status: 'denied', result: toolOutput, elapsedMs: 0 });
            } else {
              updateTrace({ status: 'running' });
              patchAssistant({ statusNote: `正在執行工具：${entry.name}...` });
              const toolStart = performance.now();
              try {
                if (entry.kind === 'builtin') {
                  if (entry.builtinId === 'get_current_time') {
                    toolOutput = formatCurrentDateTimeToolResult();
                    updateTrace({
                      status: 'completed',
                      result: toolOutput,
                      elapsedMs: Math.round(performance.now() - toolStart),
                    });
                  } else if (entry.builtinId === 'web_search') {
                    const q =
                      typeof parsedArgs.args.query === 'string' && parsedArgs.args.query.trim()
                        ? parsedArgs.args.query.trim()
                        : queryText;
                    const res = await raceAbort(
                      invoke<WebSearchResponse>('web_search_query', {
                        query: q,
                        configOverride: null,
                      }),
                      abortController.signal,
                    );
                    const hits = res.hits || [];
                    webHits = [...webHits, ...hits];
                    webProviderUsed = res.provider_used || webProviderUsed;
                    webElapsedMs = (webElapsedMs ?? 0) + res.elapsed_ms;
                    if (res.warning) webWarning = res.warning;
                    patchAssistant({
                      webHits: webHits.length > 0 ? webHits : undefined,
                      webProviderUsed,
                      webWarning,
                      webElapsedMs,
                    });
                    toolOutput =
                      hits.length > 0
                        ? buildWebSearchPromptBlock(hits, webSearchConfig.prompt_template)
                        : JSON.stringify({ hits: [], note: res.warning || 'No web results found.' });
                    updateTrace({
                      status: 'completed',
                      result: toolOutput,
                      elapsedMs: Math.round(performance.now() - toolStart),
                    });
                  } else if (entry.builtinId === 'rag_search') {
                    const q =
                      typeof parsedArgs.args.query === 'string' && parsedArgs.args.query.trim()
                        ? parsedArgs.args.query.trim()
                        : queryText;
                    const reqKbIds = Array.isArray(parsedArgs.args.kb_ids)
                      ? parsedArgs.args.kb_ids.filter(
                          (x): x is string => typeof x === 'string' && x.trim().length > 0,
                        )
                      : [];
                    const effectiveIds =
                      reqKbIds.length > 0
                        ? reqKbIds
                        : selectedKbIds.length > 0
                        ? selectedKbIds
                        : kbList.map((k) => k.id);
                    const res = await raceAbort(
                      invoke<RagSearchResponse>('rag_search', {
                        kbIds: effectiveIds,
                        query: q,
                      }),
                      abortController.signal,
                    );
                    const hits = res.hits || [];
                    ragHits = [...ragHits, ...hits];
                    ragElapsedMs = (ragElapsedMs ?? 0) + res.elapsed_ms;
                    if (res.warning) ragWarning = res.warning;
                    patchAssistant({
                      ragHits: ragHits.length > 0 ? ragHits : undefined,
                      ragWarning,
                      ragElapsedMs,
                    });
                    toolOutput =
                      hits.length > 0
                        ? buildRagPromptBlock(hits, ragConfig.system_prompt_template)
                        : JSON.stringify({ hits: [], note: res.warning || 'No matching RAG chunks.' });
                    updateTrace({
                      status: 'completed',
                      result: toolOutput,
                      elapsedMs: Math.round(performance.now() - toolStart),
                    });
                  } else if (entry.builtinId === 'generate_image') {
                    const currentImgStatus = useStudioStore.getState().imageStatus;
                    const normalized = normalizeGenerateImageArgs(
                      parsedArgs.args,
                      isTurboImageFamily(currentImgStatus.model_family),
                    );
                    if (normalized.error || !normalized.value) {
                      toolOutput = JSON.stringify({ error: normalized.error || 'Invalid image arguments.' });
                      updateTrace({
                        status: 'error',
                        result: toolOutput,
                        elapsedMs: Math.round(performance.now() - toolStart),
                      });
                    } else {
                      const params = normalized.value;
                      try {
                        if (useStudioStore.getState().imageStatus.state !== 'running') {
                          if (!sidecarOnDemandWake) {
                            throw new Error(
                              '生圖引擎尚未啟動且未啟用按需喚醒，請先啟動生圖引擎或於偏好設定開啟按需喚醒。',
                            );
                          }
                          patchAssistant({ statusNote: '正在按需喚醒生圖引擎...' });
                          await raceAbort(
                            invoke('wake_sidecar_engine', { role: 'image' }),
                            abortController.signal,
                          );
                          await useStudioStore.getState().refreshImageStatus();
                        }
                        const imgSt = useStudioStore.getState().imageStatus;
                        const isTurbo = isTurboImageFamily(imgSt.model_family);
                        const effectiveSteps = isTurbo ? 8 : params.steps;
                        const modelName = imgSt.served_model_name || 'Qwen-Image-2.1-Turbo';
                        const seed = Math.floor(Math.random() * 2_147_483_647);

                        patchAssistant({ statusNote: '正在生成圖片...' });
                        invoke('touch_sidecar_activity', { role: 'image' }).catch(() => {});

                        const reqHeaders: Record<string, string> = {
                          'Content-Type': 'application/json',
                        };
                        if (status.api_key) {
                          reqHeaders['Authorization'] = `Bearer ${status.api_key}`;
                        }
                        const reqBody: Record<string, unknown> = {
                          model: modelName,
                          prompt: params.prompt,
                          size: params.size,
                          steps: effectiveSteps,
                          n: 1,
                          seed,
                        };
                        if (params.negativePrompt) {
                          reqBody.negative_prompt = params.negativePrompt;
                        }
                        const imgResp = await fetch(`${imgSt.endpoint}/images/generations`, {
                          method: 'POST',
                          headers: reqHeaders,
                          body: JSON.stringify(reqBody),
                          signal: abortController.signal,
                        });
                        if (!imgResp.ok) {
                          const errText = await imgResp.text();
                          throw new Error(`HTTP ${imgResp.status}: ${errText}`);
                        }
                        const imgJson = (await imgResp.json()) as {
                          data?: Array<{ b64_json?: unknown }>;
                        };
                        const b64 =
                          typeof imgJson?.data?.[0]?.b64_json === 'string'
                            ? imgJson.data[0].b64_json
                            : '';
                        if (!b64) {
                          throw new Error('生圖伺服器未回傳 b64_json 圖片資料');
                        }
                        const elapsedMs = Math.round(performance.now() - toolStart);
                        accumulatedImages = [
                          ...accumulatedImages,
                          {
                            url: `data:image/png;base64,${b64}`,
                            name: `generated-${seed}.png`,
                          },
                        ];
                        patchAssistant({
                          images: [...accumulatedImages],
                        });

                        let savedToGallery = false;
                        try {
                          const gallerySettings = await invoke<ImageGallerySettings>(
                            'image_gallery_get_settings',
                          );
                          if (gallerySettings?.autoSave) {
                            const thumbB64 = await createJpegThumbnailBase64(b64, 360, 0.82).catch(
                              () => null,
                            );
                            const metadata: ImageMetadataPayload = {
                              prompt: params.prompt,
                              negativePrompt: params.negativePrompt,
                              modelName,
                              mode: 'generate',
                              size: params.size,
                              steps: effectiveSteps,
                              seed,
                              guidanceScale: 1,
                              strength: 1,
                              background: 'auto',
                              loras: [],
                              createdAt: Date.now(),
                            };
                            await invoke('image_gallery_save_item', {
                              req: {
                                base64Data: b64,
                                thumbnailBase64: thumbB64,
                                sourceRefThumb: null,
                                metadata,
                                elapsedMs,
                              },
                            });
                            savedToGallery = true;
                          }
                        } catch {
                          // 自動存檔失敗不影響對話內圖片展示
                        }

                        toolOutput = JSON.stringify({
                          ok: true,
                          model: modelName,
                          size: params.size,
                          steps: effectiveSteps,
                          seed,
                          elapsed_ms: elapsedMs,
                          saved_to_gallery: savedToGallery,
                          note: 'Image has been rendered directly in the chat message.',
                        });
                        updateTrace({
                          status: 'completed',
                          result: toolOutput,
                          elapsedMs,
                        });
                      } finally {
                        invoke('touch_sidecar_activity', { role: 'image' }).catch(() => {});
                      }
                    }
                  }
                } else {
                  const res = await raceAbort(
                    invoke<McpToolCallResult>('mcp_call_tool', {
                      serverId: entry.serverId,
                      toolName: entry.toolName,
                      arguments: parsedArgs.args,
                    }),
                    abortController.signal,
                  );
                  toolOutput = res.content || '(empty result)';
                  updateTrace({
                    status: res.is_error ? 'error' : 'completed',
                    result: toolOutput,
                    elapsedMs: res.elapsed_ms,
                  });
                }
              } catch (toolErr: unknown) {
                const errText = abortController.signal.aborted
                  ? 'Stopped by user. The tool may still be running in the background.'
                  : toolErr instanceof Error
                  ? toolErr.message
                  : String(toolErr);
                toolOutput = JSON.stringify({ error: errText });
                updateTrace({
                  status: 'error',
                  result: toolOutput,
                  elapsedMs: Math.round(performance.now() - toolStart),
                });
              }
            }
          }

          apiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: formatToolResultForModel(toolOutput),
          });
        }

        patchAssistant({
          statusNote:
            round + 1 < maxRounds ? '正在整理工具回傳結果並繼續回答...' : undefined,
        });
      }

      if (reasoningStartPerf !== null && reasoningDurationMs === undefined) {
        reasoningDurationMs = Math.round(performance.now() - reasoningStartPerf);
      }

      const clientTtft = firstTokenTime ? Math.round(firstTokenTime - startTime) : undefined;
      const hasServerMetrics = Boolean(finalTimings || finalUsage);
      patchAssistant({
        statusNote: undefined,
        content: accumulatedContent,
        reasoning: accumulatedReasoning || undefined,
        reasoningDurationMs,
        images: accumulatedImages.length > 0 ? [...accumulatedImages] : undefined,
        toolTraces: accumulatedToolTraces.length > 0 ? accumulatedToolTraces : undefined,
        metrics: hasServerMetrics
          ? buildServerMetrics(finalTimings, finalUsage, clientTtft)
          : { approximate: true, completionTokens: chunkCount, ttftMs: clientTtft },
      });
    } catch (err: unknown) {
      cancelFlush();
      if (reasoningStartPerf !== null && reasoningDurationMs === undefined) {
        reasoningDurationMs = Math.round(performance.now() - reasoningStartPerf);
      }
      if (abortController.signal.aborted) {
        patchAssistant({
          statusNote: undefined,
          content: accumulatedContent,
          reasoning: accumulatedReasoning || undefined,
          reasoningDurationMs,
          images: accumulatedImages.length > 0 ? [...accumulatedImages] : undefined,
          toolTraces: accumulatedToolTraces.length > 0 ? accumulatedToolTraces : undefined,
          excludeFromContext:
            !accumulatedContent.trim() &&
            accumulatedToolTraces.length === 0 &&
            accumulatedImages.length === 0,
        });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const errorText = `⚠️ 連線請求失敗：${msg || '請確認伺服器狀態與埠號是否正確'}`;
        patchAssistant({
          statusNote: undefined,
          content: accumulatedContent ? `${accumulatedContent}\n\n${errorText}` : errorText,
          reasoning: accumulatedReasoning || undefined,
          reasoningDurationMs,
          images: accumulatedImages.length > 0 ? [...accumulatedImages] : undefined,
          toolTraces: accumulatedToolTraces.length > 0 ? accumulatedToolTraces : undefined,
          isError: true,
          excludeFromContext: true,
        });
      }
    } finally {
      clearInterval(reasoningTimer);
      await persistRun();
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

    const editedList = messages.map((m) =>
      m.id === msgId ? { ...m, content: newContent } : m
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
    const filtered = messages.filter((m) => m.id !== msgId);
    const nextList = filtered.length > 0 ? filtered : [createWelcomeMessage()];
    setMessages(nextList);
    if (activeSessionIdRef.current) {
      await persistMessagesToDb(activeSessionIdRef.current, nextList);
    }
  };

  /** 只發出中止訊號；待本次生成儲存完成後，由 withGenerationLock 解除鎖定。 */
  const handleStopGenerating = () => {
    abortControllerRef.current?.abort();
  };

  const handleToggleWebCitations = (id: string) => {
    setExpandedWebCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleToggleRagCitations = (id: string) => {
    setExpandedCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const contextUsage = useMemo(
    () =>
      estimateContextUsage({
        messages,
        systemPrompt,
        draftInput: input,
        draftAttachments: attachments,
        draftImageCount: images.length,
        contextWindow,
      }),
    [attachments, contextWindow, images.length, input, messages, systemPrompt]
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
      {sidebarOpen && (
        <ChatSidebar
          sessions={sessions}
          activeSessionId={activeSessionId}
          searchQuery={searchQuery}
          isGenerating={isGenerating}
          onSearchChange={setSearchQuery}
          onSelectSession={(id) => void handleSelectSession(id)}
          onNewChat={handleNewChat}
          onRenameSession={(id, title) => void handleRenameSession(id, title)}
          onTogglePinSession={(id, pinned) => void handleTogglePinSession(id, pinned)}
          onDeleteSession={(id) => void handleDeleteSession(id)}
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
            {!sidebarOpen && (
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
                title={activeSessionId ? '點擊修改對話標題' : '傳送首則訊息後將自動建立並儲存對話'}
              >
                {activeTitle}
              </button>
            )}
          </div>

          <div className="chat-topbar-right">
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

            {!sidebarOpen && (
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
              onCopy={(id, text) => void handleCopy(id, text)}
              onSpeakToggle={(id, text) => void handleSpeakToggle(id, text)}
              onToggleWebCitations={handleToggleWebCitations}
              onToggleRagCitations={handleToggleRagCitations}
              onEditSave={(id, content, resubmit) => void handleEditSave(id, content, resubmit)}
              onDelete={(id) => void handleDeleteMessage(id)}
              onRegenerate={(id) => void handleRegenerate(id)}
            />
          ))}
        </div>

        {/* 輸入區塊 */}
        <div className="chat-input-container">
          {(status.state === 'stopped' || status.state === 'error') && !isImageServing && (
            <div
              className="chat-web-bar"
              style={{
                borderColor:
                  status.state === 'error'
                    ? 'rgba(244, 63, 94, 0.38)'
                    : 'rgba(148, 163, 184, 0.28)',
                backgroundColor:
                  status.state === 'error'
                    ? 'rgba(244, 63, 94, 0.08)'
                    : 'rgba(148, 163, 184, 0.06)',
              }}
            >
              <span className="chat-rag-label">
                <span
                  className={`status-dot ${status.state}`}
                  style={{ width: 7, height: 7, flexShrink: 0 }}
                />
                <span>
                  {status.state === 'error'
                    ? '對話引擎啟動發生錯誤，請前往「配置 → 對話引擎」檢查設定。'
                    : '對話引擎尚未啟動，請前往配置開啟對話引擎後即可開始對話。'}
                </span>
              </span>
              {onOpenModelConfig && (
                <button type="button" className="chat-rag-link" onClick={onOpenModelConfig}>
                  前往對話引擎設定 →
                </button>
              )}
            </div>
          )}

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
                  LLM）。請切換至「生圖 (Image)」進行文生圖或參考圖編輯。
                </span>
              </span>
              {onOpenImageTab && (
                <button type="button" className="chat-rag-link" onClick={onOpenImageTab}>
                  前往生圖介面 →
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
                  （最多 {mcpConfig.max_tool_rounds} 輪 · MCP 已載入 {mcpTools.length} 項）
                </span>
              </span>
              <button type="button" className="chat-rag-link" onClick={openMcpToolsConfig}>
                管理 MCP 與工具
              </button>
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

              {isInkling || isQwen4 ? (
                <div
                  className={`toggle-btn ${reasoningEffort !== 'none' ? 'active' : ''}`}
                  title={
                    isQwen4
                      ? 'Qwen4 35B-A3B 推理深度（none 關閉思考；支援 low / high 預設 / xhigh）'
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
                  <span>Context</span>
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
                  ? '對話引擎載入模型中，請稍候...'
                  : '對話引擎尚未啟動，請至「配置 → 對話引擎」啟動'
              }
              rows={1}
              value={input}
              disabled={status.state !== 'running' && !isGenerating}
              onChange={(e) => setInput(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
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
                  : asrStatus?.state === 'running'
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
                <Mic size={15} color={asrStatus?.state === 'running' ? 'var(--text-sky)' : undefined} />
              )}
            </button>

            {isGenerating ? (
              <button
                type="button"
                className="btn btn-danger"
                onClick={handleStopGenerating}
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
                    ? '對話引擎載入模型中，暫時無法傳送'
                    : '對話引擎尚未啟動，請至「配置 → 對話引擎」啟動'
                }
              >
                <Send size={15} />
              </button>
            )}
          </div>
        </div>
      </div>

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
    </div>
  );
};
