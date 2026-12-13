import React, { useState, useRef, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Send,
  Image as ImageIcon,
  Brain,
  Trash2,
  RotateCw,
  Sparkles,
  X,
  BookOpen,
  Globe,
} from 'lucide-react';
import {
  ChatMessage,
  ChatReasoningEffort,
  KnowledgeBaseSummary,
  MessageImage,
  ModelFamily,
  RagConfig,
  RagSearchHit,
  RagSearchResponse,
  ServerReasoningEffort,
  ServerStatus,
  WebSearchConfig,
  WebSearchHit,
  WebSearchResponse,
} from '../types';
import { isImageModelFamily } from '../utils/imageModels';
import {
  buildWebSearchPromptBlock,
  formatWebProviderLabel,
} from '../utils/webSearchHelpers';
import { resolveSpeculativeLabel } from '../utils/modelHelpers';
import {
  buildRagPromptBlock,
  buildServerMetrics,
  round1,
  WELCOME_MESSAGE_CONTENT,
} from '../utils/chatHelpers';
import { ChatMessageItem } from './ChatMessageItem';
import { copyText } from './CopyButton';
import { useConfirm } from './ToastProvider';

interface ChatViewProps {
  status: ServerStatus;
  /** 目前設定的模型家族 */
  modelFamily?: ModelFamily;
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
}

export const ChatView: React.FC<ChatViewProps> = ({
  status,
  modelFamily,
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
}) => {
  const confirm = useConfirm();
  const effectiveFamily = status.model_family || modelFamily || 'qwen3.8-flash-next';
  const isInkling = effectiveFamily === 'inkling-2-mini';
  const isQwen4 = effectiveFamily === 'qwen4-35b-a3b';
  const isImageServing = isImageModelFamily(effectiveFamily);
  const speculativeLabel = resolveSpeculativeLabel(status.speculative, effectiveFamily, '草稿');

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content: WELCOME_MESSAGE_CONTENT,
      timestamp: Date.now(),
      excludeFromContext: true,
    },
  ]);

  const [input, setInput] = useState('');
  const [images, setImages] = useState<MessageImage[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [thinkMode, setThinkMode] = useState(defaultThink === 'on');
  const [reasoningEffort, setReasoningEffort] = useState<ChatReasoningEffort>(
    defaultThink === 'off' ? 'none' : defaultReasoningEffort || 'auto'
  );
  const [temperature, setTemperature] = useState(defaultTemperature);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedCitations, setExpandedCitations] = useState<Record<string, boolean>>({});
  const [expandedWebCitations, setExpandedWebCitations] = useState<Record<string, boolean>>({});

  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // 伺服器設定變更時同步對話預設值
  useEffect(() => {
    setThinkMode(defaultThink === 'on');
    setReasoningEffort(defaultThink === 'off' ? 'none' : defaultReasoningEffort || 'auto');
  }, [defaultThink, defaultReasoningEffort]);

  useEffect(() => {
    setTemperature(defaultTemperature);
  }, [defaultTemperature]);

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

  const handleCopy = async (id: string, text: string) => {
    if (await copyText(text)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    }
  };

  const handleClearHistory = async () => {
    if (
      await confirm({
        title: '清空對話紀錄',
        message: '確定要清空目前的對話紀錄嗎？',
        confirmText: '清空',
        danger: true,
      })
    ) {
      setMessages([]);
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

  const handleSend = async () => {
    if ((!input.trim() && images.length === 0) || isGenerating || status.state !== 'running') {
      return;
    }

    const userMessageId = `msg-${Date.now()}`;
    const trimmedInput = input.trim();
    const userMessage: ChatMessage = {
      id: userMessageId,
      role: 'user',
      content: trimmedInput,
      images: images.length > 0 ? [...images] : undefined,
      timestamp: Date.now(),
    };

    const newMessages = [...messages, userMessage];
    stickToBottomRef.current = true;
    setInput('');
    setImages([]);
    setIsGenerating(true);

    const shouldRunRag = ragEnabled && selectedKbIds.length > 0 && trimmedInput.length > 0;
    const shouldRunWeb = webSearchEnabled && trimmedInput.length > 0;
    const initialStatusNote =
      shouldRunRag && shouldRunWeb
        ? '正在檢索知識庫與搜尋網路...'
        : shouldRunWeb
        ? '正在搜尋網路並擷取參考內容...'
        : shouldRunRag
        ? '正在檢索本地知識庫...'
        : undefined;

    const assistantMsgId = `asst-${Date.now()}`;
    const assistantMessage: ChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      statusNote: initialStatusNote,
    };

    setMessages([...newMessages, assistantMessage]);

    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    const patchAssistant = (patch: Partial<ChatMessage>) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === assistantMsgId ? { ...m, ...patch } : m))
      );
    };

    let ragHits: RagSearchHit[] = [];
    let ragWarning: string | undefined;
    let ragElapsedMs: number | undefined;
    let webHits: WebSearchHit[] = [];
    let webProviderUsed: string | undefined;
    let webWarning: string | undefined;
    let webElapsedMs: number | undefined;
    let augmentedUserText = trimmedInput;

    if (shouldRunRag || shouldRunWeb) {
      const ragTask = shouldRunRag
        ? invoke<RagSearchResponse>('rag_search', {
            kbIds: selectedKbIds,
            query: trimmedInput,
          })
            .then((res) => ({ ok: true as const, res }))
            .catch((err: any) => ({ ok: false as const, err: String(err) }))
        : Promise.resolve(null);

      const webTask = shouldRunWeb
        ? invoke<WebSearchResponse>('web_search_query', {
            query: trimmedInput,
            configOverride: null,
          })
            .then((res) => ({ ok: true as const, res }))
            .catch((err: any) => ({ ok: false as const, err: String(err) }))
        : Promise.resolve(null);

      const [ragOutcome, webOutcome] = await Promise.all([ragTask, webTask]);

      if (abortController.signal.aborted) {
        patchAssistant({
          statusNote: undefined,
          excludeFromContext: true,
        });
        setIsGenerating(false);
        abortControllerRef.current = null;
        return;
      }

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
        augmentedUserText = `${prefixParts.join('\n\n')}\n\n【使用者問題】\n${trimmedInput}`;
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
    // 注意：僅對本次最新使用者訊息附加檢索片段，既相容各種 chat template，也完整保留前面輪次的 KV 前綴快取
    const apiMessages = newMessages
      .filter(
        (msg) =>
          !msg.excludeFromContext &&
          !(msg.role === 'assistant' && !msg.content.trim())
      )
      .map((msg) => {
        const effectiveText = msg.id === userMessageId ? augmentedUserText : msg.content;
        if (msg.images && msg.images.length > 0) {
          const contentParts: any[] = [];
          if (effectiveText) {
            contentParts.push({ type: 'text', text: effectiveText });
          }
          for (const img of msg.images) {
            contentParts.push({
              type: 'image_url',
              image_url: { url: img.url },
            });
          }
          return { role: msg.role, content: contentParts };
        }
        if (msg.role === 'assistant' && msg.reasoning) {
          return { role: msg.role, content: msg.content, reasoning_content: msg.reasoning };
        }
        return { role: msg.role, content: effectiveText };
      });

    const startTime = performance.now();
    let firstTokenTime: number | null = null;
    let accumulatedContent = '';
    let accumulatedReasoning = '';
    let chunkCount = 0;
    let finalTimings: any = null;
    let finalUsage: any = null;
    let frameHandle: number | null = null;

    // 以 requestAnimationFrame 節流 UI 更新，避免每個 token 都觸發 Markdown 重繪
    const scheduleFlush = () => {
      if (frameHandle !== null) return;
      frameHandle = requestAnimationFrame(() => {
        frameHandle = null;
        const now = performance.now();
        const elapsedSec = firstTokenTime ? (now - firstTokenTime) / 1000 : 0;
        patchAssistant({
          content: accumulatedContent,
          reasoning: accumulatedReasoning || undefined,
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

      const requestBody: Record<string, any> = {
        model: status.served_model_name || 'flash-next',
        messages: apiMessages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: temperature,
      };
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
        // Gufo 以 chat_template_kwargs.enable_thinking 逐請求控制思考鏈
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
          const parsed = JSON.parse(bodyText);
          detail = parsed?.error?.message || parsed?.message || detail;
        } catch {
          // 非 JSON 錯誤內容，保留原文
        }
        throw new Error(
          `HTTP ${response.status} ${response.statusText}${detail ? `：${detail.slice(0, 500)}` : ''}`
        );
      }

      const reader = response.body?.getReader();
      const decoder = new TextDecoder('utf-8');

      if (!reader) throw new Error('無法取得回傳流');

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

          let json: any;
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }

          if (json.error) {
            throw new Error(json.error.message || JSON.stringify(json.error));
          }
          // include_usage 的最後一個 chunk 的 choices 為空陣列，需在 delta 判斷之前處理
          if (json.usage) finalUsage = json.usage;
          const choice = json.choices?.[0];
          const timings = json.timings ?? choice?.timings;
          if (timings) finalTimings = timings;

          const delta = choice?.delta;
          if (!delta) continue;

          const reasoningPiece = delta.reasoning_content || delta.reasoning || '';
          const contentPiece = delta.content || '';
          if (!reasoningPiece && !contentPiece) continue;

          if (firstTokenTime === null) {
            firstTokenTime = performance.now();
          }
          accumulatedReasoning += reasoningPiece;
          accumulatedContent += contentPiece;
          chunkCount++;
          scheduleFlush();
        }
      }

      cancelFlush();
      const clientTtft = firstTokenTime ? Math.round(firstTokenTime - startTime) : undefined;
      const hasServerMetrics = !!(finalTimings || finalUsage);
      patchAssistant({
        content: accumulatedContent,
        reasoning: accumulatedReasoning || undefined,
        metrics: hasServerMetrics
          ? buildServerMetrics(finalTimings, finalUsage, clientTtft)
          : { approximate: true, completionTokens: chunkCount, ttftMs: clientTtft },
      });
    } catch (err: any) {
      cancelFlush();
      if (err.name === 'AbortError') {
        patchAssistant({
          content: accumulatedContent,
          reasoning: accumulatedReasoning || undefined,
          excludeFromContext: !accumulatedContent.trim(),
        });
      } else {
        const errorText = `⚠️ 連線請求失敗：${err.message || '請確認伺服器狀態與埠號是否正確'}`;
        patchAssistant({
          content: accumulatedContent ? `${accumulatedContent}\n\n${errorText}` : errorText,
          reasoning: accumulatedReasoning || undefined,
          isError: true,
          excludeFromContext: true,
        });
      }
    } finally {
      setIsGenerating(false);
      abortControllerRef.current = null;
    }
  };

  const handleStopGenerating = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      setIsGenerating(false);
    }
  };

  const handleToggleWebCitations = (id: string) => {
    setExpandedWebCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleToggleRagCitations = (id: string) => {
    setExpandedCitations((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="chat-container">
      {/* 訊息流列表 */}
      <div className="chat-messages" ref={messagesContainerRef} onScroll={handleMessagesScroll}>
        {messages.map((msg) => (
          <ChatMessageItem
            key={msg.id}
            msg={msg}
            isCopied={copiedId === msg.id}
            isWebExpanded={Boolean(expandedWebCitations[msg.id])}
            isRagExpanded={Boolean(expandedCitations[msg.id])}
            speculativeLabel={speculativeLabel}
            onCopy={handleCopy}
            onToggleWebCitations={handleToggleWebCitations}
            onToggleRagCitations={handleToggleRagCitations}
          />
        ))}
      </div>

      {/* 輸入區塊 */}
      <div className="chat-input-container">
        {status.state === 'running' && isImageServing && (
          <div className="chat-web-bar" style={{ borderColor: 'rgba(245, 158, 11, 0.35)', backgroundColor: 'rgba(245, 158, 11, 0.08)' }}>
            <span className="chat-rag-label">
              <ImageIcon size={13} color="#fbbf24" />
              <span>
                目前運行中的模型為影像引擎 <strong>{status.served_model_name}</strong>（非對話 LLM）。請切換至「生圖 (Image)」進行文生圖或參考圖編輯。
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
              <BookOpen size={12} color="#38bdf8" />
              <span>掛載知識庫：</span>
            </span>
            {kbList.length === 0 ? (
              <button
                type="button"
                className="chat-rag-link"
                onClick={onOpenRagTab}
              >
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
              <Globe size={12} color="#34d399" />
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

        {/* 圖片預覽條 */}
        {images.length > 0 && (
          <div className="image-preview-strip">
            {images.map((img, index) => (
              <div key={index} className="image-preview-card">
                <img src={img.url} alt="預覽" />
                <button className="remove-btn" onClick={() => removeImage(index)}>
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
              className={`toggle-btn ${ragEnabled ? 'active-rag' : ''}`}
              onClick={() => onToggleRag(!ragEnabled)}
              title="開啟後，發問時會先檢索勾選的本地知識庫並附上出處"
            >
              <BookOpen size={14} />
              <span>
                知識庫 (RAG)：
                {ragEnabled
                  ? `開啟 (${selectedKbIds.length}/${kbList.length})`
                  : '關閉'}
              </span>
            </button>

            <button
              className={`toggle-btn ${webSearchEnabled ? 'active-web' : ''}`}
              onClick={() => onToggleWebSearch(!webSearchEnabled)}
              title="開啟後，發問前會先透過 WebSearch 引擎搜尋最新網頁資訊並附上引用"
            >
              <Globe size={14} />
              <span>網路搜尋：{webSearchEnabled ? '開啟' : '關閉'}</span>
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
                <Brain size={14} />
                <span>推理深度：</span>
                <select
                  className="chat-effort-select"
                  value={reasoningEffort}
                  onChange={(e) => setReasoningEffort(e.target.value as ChatReasoningEffort)}
                >
                  {isQwen4 ? (
                    <>
                      <option value="auto">auto (伺服器預設)</option>
                      <option value="none">none (關閉思考)</option>
                      <option value="low">low</option>
                      <option value="high">high (模型預設)</option>
                      <option value="xhigh">xhigh</option>
                    </>
                  ) : (
                    <>
                      <option value="auto">auto (伺服器預設)</option>
                      <option value="none">none (最低 0)</option>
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
                className={`toggle-btn ${thinkMode ? 'active' : ''}`}
                onClick={() => setThinkMode(!thinkMode)}
                title="切換思考鏈模式 (Thinking On / Off)"
              >
                <Brain size={14} />
                <span>思考鏈：{thinkMode ? '開啟 (On)' : '關閉 (Off)'}</span>
              </button>
            )}

            <button
              className="toggle-btn"
              onClick={() =>
                setTemperature(temperature < 0.35 ? 0.7 : temperature < 0.85 ? 1 : 0)
              }
              title="切換採樣溫度 (0 貪婪 / 0.7 平衡 / 1.0 Inkling 原生預設)"
            >
              <Sparkles size={14} />
              <span>採樣溫度：{temperature}</span>
            </button>

            <button
              className="toggle-btn"
              onClick={() => fileInputRef.current?.click()}
              title="上傳圖片或截圖"
            >
              <ImageIcon size={14} />
              <span>加入圖片</span>
            </button>
            <input
              type="file"
              ref={fileInputRef}
              style={{ display: 'none' }}
              accept="image/*"
              onChange={(e) => {
                if (e.target.files?.[0]) {
                  handleImageUpload(e.target.files[0]);
                }
              }}
            />
          </div>

          <div>
            <button
              className="btn-icon"
              style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)' }}
              onClick={handleClearHistory}
              title="清空對話"
            >
              <Trash2 size={16} />
            </button>
          </div>
        </div>

        {/* 輸入框 */}
        <div className="chat-input-box">
          <textarea
            ref={textareaRef}
            className="chat-textarea"
            placeholder={
              status.state === 'running'
                ? '輸入訊息... (Shift+Enter 換行，Ctrl+V 可直接貼上圖片截圖)'
                : status.state === 'starting'
                ? '伺服器載入模型中，請稍候...'
                : '伺服器未啟動，請點擊右上角「啟動伺服器」'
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
                  handleSend();
                }
              }
            }}
          />

          {isGenerating ? (
            <button className="btn btn-danger" onClick={handleStopGenerating} title="停止生成">
              <RotateCw size={14} />
              <span>停止</span>
            </button>
          ) : (
            <button
              className="btn btn-primary"
              onClick={handleSend}
              disabled={status.state !== 'running' || (!input.trim() && images.length === 0)}
              title={
                status.state === 'running'
                  ? '傳送訊息 (Enter)'
                  : status.state === 'starting'
                  ? '伺服器載入模型中，暫時無法傳送'
                  : '伺服器未啟動，請先於右上角啟動伺服器'
              }
            >
              <Send size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
