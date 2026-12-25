import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePlus2,
  ListPlus,
  Loader2,
  MessageSquarePlus,
  Play,
  Replace,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  ChatReasoningEffort,
  PendingCodeToChat,
  ServerReasoningEffort,
  ServerStatus,
  WritingChapter,
  WritingWorkDetail,
} from '../../types';
import { buildChatRequestBody, buildJsonHeaders, buildReasoningParams } from '../../utils/chatRequest';
import { describeHttpError, readChatStream } from '../../utils/chatStream';
import { isImageModelFamily } from '../../utils/imageModels';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import {
  buildWritingActionPrompt,
  buildWritingSystemPrompt,
  DEFAULT_WRITING_AI_CONTEXT,
  findMentionedLoreIds,
  formatWritingForChat,
  WritingAiAction,
  WritingAiContextOptions,
} from '../../utils/writingAi';
import { LORE_CATEGORY_KEYS } from '../../utils/writingHelpers';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { copyText } from '../CopyButton';
import { useToast } from '../ToastProvider';
import { EditorSelectionState } from './WritingEditorPane';

interface AiTurnMessage {
  id: string;
  role: 'user' | 'assistant';
  label?: string;
  content: string;
  reasoning?: string;
  isError?: boolean;
}

export type WritingAiApplyMode =
  | 'append'
  | 'cursor'
  | 'replace_selection'
  | 'replace_chapter'
  | 'synopsis'
  | 'save_lore'
  | 'new_chapter';

interface WritingAiPanelProps {
  status: ServerStatus;
  incognito: boolean;
  projectInstructions?: string;
  modelFamily?: string;
  defaultThink?: 'off' | 'on' | 'auto';
  defaultReasoningEffort?: ServerReasoningEffort;
  defaultTemperature?: number;
  detail: WritingWorkDetail;
  activeChapter: WritingChapter | null;
  prevChapter: WritingChapter | null;
  selection: EditorSelectionState;
  onClearSelection: () => void;
  onApplyText: (mode: WritingAiApplyMode, text: string) => Promise<void>;
  onSendToChat?: (payload: Omit<PendingCodeToChat, 'id'>) => void;
  onClose: () => void;
}

const CHAPTER_ACTIONS: Array<{ id: WritingAiAction; key: 'writing.aiActContinue' | 'writing.aiActDraft' | 'writing.aiActOutline' | 'writing.aiActExtractLore' | 'writing.aiActCritique' }> = [
  { id: 'continue', key: 'writing.aiActContinue' },
  { id: 'draft_from_synopsis', key: 'writing.aiActDraft' },
  { id: 'outline', key: 'writing.aiActOutline' },
  { id: 'extract_lore', key: 'writing.aiActExtractLore' },
  { id: 'critique', key: 'writing.aiActCritique' },
];

const SELECTION_ACTIONS: Array<{ id: WritingAiAction; key: 'writing.aiActPolish' | 'writing.aiActExpand' | 'writing.aiActShorten' | 'writing.aiActRewrite' }> = [
  { id: 'polish', key: 'writing.aiActPolish' },
  { id: 'expand', key: 'writing.aiActExpand' },
  { id: 'shorten', key: 'writing.aiActShorten' },
  { id: 'rewrite', key: 'writing.aiActRewrite' },
];

export const WritingAiPanel: React.FC<WritingAiPanelProps> = ({
  status,
  incognito,
  projectInstructions = '',
  modelFamily,
  defaultThink = 'off',
  defaultReasoningEffort = 'auto',
  defaultTemperature = 0,
  detail,
  activeChapter,
  prevChapter,
  selection,
  onClearSelection,
  onApplyText,
  onSendToChat,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const openConfigPage = useStudioStore((s) => s.openConfigPage);

  const [contextOpen, setContextOpen] = useState(false);
  const [lorePickerOpen, setLorePickerOpen] = useState(false);
  const [contextOpts, setContextOpts] = useState<WritingAiContextOptions>(DEFAULT_WRITING_AI_CONTEXT);
  const [messages, setMessages] = useState<AiTurnMessage[]>([]);
  const [input, setInput] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isStartingEngine, setIsStartingEngine] = useState(false);

  const [thinkOverride, setThinkOverride] = useState<boolean | null>(null);
  const [tempOverride, setTempOverride] = useState<number | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const effectiveFamily = status.model_family || modelFamily || 'qwen3.8-flash-next';
  const isImageServing = isImageModelFamily(effectiveFamily);
  const engineReady = status.state === 'running' && !isImageServing;
  const thinkMode = thinkOverride ?? defaultThink === 'on';
  const reasoningEffort: ChatReasoningEffort =
    thinkMode ? (defaultReasoningEffort === 'auto' ? 'auto' : defaultReasoningEffort) : 'none';
  const temperature = tempOverride ?? (defaultTemperature > 0 ? defaultTemperature : 0.7);
  const hasSelection = selection.text.trim().length > 0;
  const isBook = detail.work.kind === 'book';

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  const mentionedLoreIds = useMemo(
    () =>
      findMentionedLoreIds(
        detail.lore,
        `${activeChapter?.synopsis ?? ''}\n${activeChapter?.content ?? ''}`,
      ),
    [activeChapter?.content, activeChapter?.synopsis, detail.lore],
  );

  const selectedLoreCount =
    contextOpts.selectedLoreIds === null
      ? detail.lore.length
      : detail.lore.filter((l) => contextOpts.selectedLoreIds!.includes(l.id)).length;

  const { systemPrompt, estimatedTokens } = useMemo(
    () =>
      buildWritingSystemPrompt({
        projectInstructions,
        detail,
        activeChapter,
        prevChapter,
        contextOptions: contextOpts,
      }),
    [activeChapter, contextOpts, detail, prevChapter, projectInstructions],
  );

  const toggleLoreSelection = (loreId: string) => {
    setContextOpts((prev) => {
      const current =
        prev.selectedLoreIds === null
          ? detail.lore.map((l) => l.id)
          : [...prev.selectedLoreIds];
      const next = current.includes(loreId)
        ? current.filter((id) => id !== loreId)
        : [...current, loreId];
      return { ...prev, selectedLoreIds: next };
    });
  };

  const handleStartEngine = async () => {
    setIsStartingEngine(true);
    try {
      await useStudioStore.getState().startServer();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      setIsStartingEngine(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsGenerating(false);
  };

  const runAction = async (action: WritingAiAction, label: string, customText?: string) => {
    if (isGenerating) return;
    if (!engineReady) {
      toast.warning(t(isImageServing ? 'writing.aiImageModelWarning' : 'writing.aiEngineStopped'));
      return;
    }
    const userPrompt = buildWritingActionPrompt(action, selection.text, customText);
    if (!userPrompt.trim()) return;

    const userMsg: AiTurnMessage = {
      id: `wu-${Date.now()}`,
      role: 'user',
      label,
      content: customText?.trim() || label,
    };
    const asstId = `wa-${Date.now() + 1}`;
    const asstPlaceholder: AiTurnMessage = {
      id: asstId,
      role: 'assistant',
      content: '',
      reasoning: '',
    };

    const historyForApi = messages
      .filter((m) => !m.isError && m.content.trim())
      .slice(-8)
      .map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.role === 'assistant' && m.reasoning ? { reasoning_content: m.reasoning } : {}),
      }));

    setMessages((prev) => [...prev, userMsg, asstPlaceholder]);
    if (action === 'custom') setInput('');
    setIsGenerating(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const apiMessages = [
        { role: 'system' as const, content: systemPrompt },
        ...historyForApi,
        { role: 'user' as const, content: userPrompt },
      ];
      const body = buildChatRequestBody({
        model: status.served_model_name || 'default',
        messages: apiMessages,
        temperature,
        reasoningParams: buildReasoningParams({
          modelFamily: effectiveFamily,
          thinkMode,
          reasoningEffort,
        }),
        disablePromptCache: incognito,
      });

      const response = await fetch(`${status.endpoint}/chat/completions`, {
        method: 'POST',
        headers: buildJsonHeaders(status.api_key),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(await describeHttpError(response));
      }

      let accContent = '';
      let accReasoning = '';
      await readChatStream(response, (delta) => {
        if (delta.content) accContent += delta.content;
        if (delta.reasoning) accReasoning += delta.reasoning;
        const snapshotContent = accContent;
        const snapshotReasoning = accReasoning;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === asstId
              ? { ...m, content: snapshotContent, reasoning: snapshotReasoning }
              : m,
          ),
        );
      });
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === asstId && !m.content.trim()
              ? { ...m, content: t('writing.aiStopped'), isError: true }
              : m,
          ),
        );
      } else {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === asstId
              ? {
                  ...m,
                  content: t('writing.aiFailed', { error: String(err) }),
                  isError: true,
                }
              : m,
          ),
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsGenerating(false);
    }
  };

  return (
    <aside className="writing-ai-panel" aria-label={t('writing.aiPanelTitle')}>
      <div className="writing-ai-header">
        <div className="writing-ai-title-row">
          <Sparkles size={14} className="writing-ai-icon" />
          <h3>{t('writing.aiPanelTitle')}</h3>
          <span className={`writing-ai-dot is-${engineReady ? 'running' : status.state}`} />
        </div>
        <div className="writing-ai-header-actions">
          {messages.length > 0 && (
            <button
              type="button"
              className="writing-icon-btn"
              title={t('writing.aiClearChat')}
              aria-label={t('writing.aiClearChat')}
              disabled={isGenerating}
              onClick={() => setMessages([])}
            >
              <Trash2 size={13} />
            </button>
          )}
          <button
            type="button"
            className="writing-icon-btn"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {!engineReady && (
        <div className="writing-ai-engine-banner">
          {isImageServing ? (
            <>
              <span>{t('writing.aiImageModelWarning')}</span>
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => openConfigPage('model')}
              >
                <Settings size={12} />
                <span>{t('writing.aiOpenConfig')}</span>
              </button>
            </>
          ) : (
            <>
              <span>
                {status.state === 'starting' || isStartingEngine
                  ? t('header.modelLoading')
                  : t('writing.aiEngineStopped')}
              </span>
              <button
                type="button"
                className="btn btn-primary writing-ai-start-btn"
                disabled={status.state === 'starting' || isStartingEngine}
                onClick={() => void handleStartEngine()}
              >
                {status.state === 'starting' || isStartingEngine ? (
                  <Loader2 size={12} className="spin-icon" />
                ) : (
                  <Play size={12} />
                )}
                <span>{t('writing.aiStartEngine')}</span>
              </button>
            </>
          )}
        </div>
      )}

      <div className="writing-ai-context-box">
        <button
          type="button"
          className="writing-ai-context-toggle"
          aria-expanded={contextOpen}
          onClick={() => setContextOpen((v) => !v)}
        >
          {contextOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>{t('writing.aiContextTitle')}</span>
          <span className="writing-ai-token-badge">
            {t('writing.aiContextTokens', { count: estimatedTokens })}
          </span>
        </button>

        {contextOpen && (
          <div className="writing-ai-context-body">
            {projectInstructions.trim() && (
              <label className="project-checkbox">
                <input
                  type="checkbox"
                  checked={contextOpts.includeProjectInstructions}
                  onChange={(e) =>
                    setContextOpts((p) => ({
                      ...p,
                      includeProjectInstructions: e.target.checked,
                    }))
                  }
                />
                <span>{t('writing.aiCtxProject')}</span>
              </label>
            )}
            <label className="project-checkbox">
              <input
                type="checkbox"
                checked={contextOpts.includeWorkMeta}
                onChange={(e) =>
                  setContextOpts((p) => ({ ...p, includeWorkMeta: e.target.checked }))
                }
              />
              <span>{t('writing.aiCtxWorkMeta')}</span>
            </label>
            <label className="project-checkbox">
              <input
                type="checkbox"
                checked={contextOpts.includeCurrentChapter}
                onChange={(e) =>
                  setContextOpts((p) => ({ ...p, includeCurrentChapter: e.target.checked }))
                }
              />
              <span>{t('writing.aiCtxCurrent')}</span>
            </label>
            {isBook && prevChapter && (
              <label className="project-checkbox">
                <input
                  type="checkbox"
                  checked={contextOpts.includePrevChapter}
                  onChange={(e) =>
                    setContextOpts((p) => ({ ...p, includePrevChapter: e.target.checked }))
                  }
                />
                <span>{t('writing.aiCtxPrev', { title: prevChapter.title })}</span>
              </label>
            )}
            {detail.lore.length > 0 && (
              <div className="writing-ai-lore-ctx">
                <div className="writing-ai-lore-ctx-head">
                  <label className="project-checkbox">
                    <input
                      type="checkbox"
                      checked={contextOpts.includeLore}
                      onChange={(e) =>
                        setContextOpts((p) => ({ ...p, includeLore: e.target.checked }))
                      }
                    />
                    <span>
                      {t('writing.aiCtxLore', {
                        selected: selectedLoreCount,
                        total: detail.lore.length,
                      })}
                    </span>
                  </label>
                  <button
                    type="button"
                    className="writing-link-btn"
                    onClick={() => setLorePickerOpen((v) => !v)}
                  >
                    {t(lorePickerOpen ? 'writing.aiHideLore' : 'writing.aiPickLore')}
                  </button>
                </div>
                {lorePickerOpen && contextOpts.includeLore && (
                  <div className="writing-ai-lore-picker">
                    {detail.lore.map((entry) => {
                      const checked =
                        contextOpts.selectedLoreIds === null ||
                        contextOpts.selectedLoreIds.includes(entry.id);
                      const mentioned = mentionedLoreIds.has(entry.id);
                      return (
                        <label key={entry.id} className="writing-ai-lore-item">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleLoreSelection(entry.id)}
                          />
                          <span>
                            [{t(LORE_CATEGORY_KEYS[entry.category])}] {entry.title}
                          </span>
                          {mentioned && (
                            <span className="writing-ai-mentioned-badge">
                              {t('writing.aiMentioned')}
                            </span>
                          )}
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="writing-ai-quick-bar">
        {hasSelection && (
          <div className="writing-selection-bar">
            <span>{t('writing.aiSelectedChars', { count: selection.text.trim().length })}</span>
            <button
              type="button"
              className="writing-link-btn"
              onClick={onClearSelection}
            >
              {t('writing.aiClearSelection')}
            </button>
          </div>
        )}
        <div className="writing-ai-action-chips">
          {(hasSelection ? SELECTION_ACTIONS : CHAPTER_ACTIONS).map((item) => (
            <button
              key={item.id}
              type="button"
              className="writing-ai-chip"
              disabled={isGenerating || !engineReady}
              onClick={() => void runAction(item.id, t(item.key))}
            >
              {t(item.key)}
            </button>
          ))}
        </div>
      </div>

      <div ref={scrollRef} className="writing-ai-messages">
        {messages.length === 0 ? (
          <div className="writing-ai-empty">
            <Sparkles size={20} className="writing-empty-icon" />
            <p>{t('writing.aiEmptyHint')}</p>
            {status.served_model_name && engineReady && (
              <span className="writing-ai-model-tag">{status.served_model_name}</span>
            )}
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`writing-ai-msg is-${msg.role} ${msg.isError ? 'is-error' : ''}`}
            >
              {msg.role === 'user' ? (
                <div className="writing-ai-user-bubble">{msg.content}</div>
              ) : (
                <div className="writing-ai-asst-bubble">
                  {msg.reasoning && (
                    <details className="writing-ai-reasoning">
                      <summary>{t('writing.aiReasoning')}</summary>
                      <div className="writing-ai-reasoning-body">{msg.reasoning}</div>
                    </details>
                  )}
                  {msg.content ? (
                    <MarkdownRenderer content={msg.content} isStreaming={isGenerating} />
                  ) : (
                    <span className="writing-ai-thinking">
                      <Loader2 size={13} className="spin-icon" /> {t('writing.aiGenerating')}
                    </span>
                  )}
                  {!msg.isError && msg.content.trim() && !isGenerating && (
                    <div className="writing-ai-apply-row">
                      {hasSelection && (
                        <button
                          type="button"
                          className="writing-apply-btn is-primary"
                          onClick={() => void onApplyText('replace_selection', msg.content)}
                        >
                          <Replace size={11} />
                          <span>{t('writing.aiApplyReplaceSel')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={() => void onApplyText('append', msg.content)}
                      >
                        <span>{t('writing.aiApplyAppend')}</span>
                      </button>
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={() => void onApplyText('cursor', msg.content)}
                      >
                        <span>{t('writing.aiApplyCursor')}</span>
                      </button>
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={() => void onApplyText('replace_chapter', msg.content)}
                      >
                        <span>{t('writing.aiApplyReplaceAll')}</span>
                      </button>
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={() => void onApplyText('synopsis', msg.content)}
                      >
                        <ListPlus size={11} />
                        <span>{t('writing.aiApplySynopsis')}</span>
                      </button>
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={() => void onApplyText('save_lore', msg.content)}
                      >
                        <BookMarked size={11} />
                        <span>{t('writing.aiApplyLore')}</span>
                      </button>
                      {isBook && (
                        <button
                          type="button"
                          className="writing-apply-btn"
                          onClick={() => void onApplyText('new_chapter', msg.content)}
                        >
                          <FilePlus2 size={11} />
                          <span>{t('writing.aiApplyNewChapter')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="writing-apply-btn"
                        title={t('common.copy')}
                        aria-label={t('common.copy')}
                        onClick={() => void copyText(msg.content)}
                      >
                        <Copy size={11} />
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <div className="writing-ai-composer">
        <textarea
          className="form-input writing-ai-input"
          rows={2}
          value={input}
          placeholder={t('writing.aiInputPlaceholder')}
          aria-label={t('writing.aiInputPlaceholder')}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) {
              e.preventDefault();
              if (input.trim()) {
                void runAction('custom', input.trim(), input.trim());
              }
            }
          }}
        />
        <div className="writing-ai-composer-footer">
          <div className="writing-ai-params">
            <label className="writing-ai-param-check">
              <input
                type="checkbox"
                checked={thinkMode}
                onChange={(e) => setThinkOverride(e.target.checked)}
              />
              <span>{t('writing.aiThink')}</span>
            </label>
            <label className="writing-ai-param-temp" title="Temperature">
              <span>T</span>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n)) setTempOverride(Math.max(0, Math.min(2, n)));
                }}
              />
            </label>
            {onSendToChat && (
              <button
                type="button"
                className="writing-icon-btn"
                title={t('writing.aiSendToChat')}
                aria-label={t('writing.aiSendToChat')}
                onClick={() =>
                  onSendToChat(formatWritingForChat(detail, activeChapter, selection.text))
                }
              >
                <MessageSquarePlus size={13} />
              </button>
            )}
          </div>

          {isGenerating ? (
            <button type="button" className="btn btn-danger writing-ai-send-btn" onClick={handleStop}>
              <Square size={12} />
              <span>{t('writing.aiStop')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary writing-ai-send-btn"
              disabled={!input.trim() || !engineReady}
              onClick={() => void runAction('custom', input.trim(), input.trim())}
            >
              <Send size={12} />
              <span>{t('writing.aiSend')}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
};
