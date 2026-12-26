import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  MessageSquarePlus,
  Play,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  PendingCodeToChat,
  WritingChapter,
  WritingWorkDetail,
} from '../../types';
import { isImageModelFamily } from '../../utils/imageModels';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import {
  buildWritingActionPrompt,
  buildWritingDirectorSystemPrompt,
  extractWritingProposals,
  findMentionedLoreIds,
  formatWritingForChat,
  isWritingEngineReady,
  streamWritingLlm,
  WRITING_DIRECTOR_TOOLS,
  WritingAiAction,
  WritingAiContextOptions,
  WritingChapterEditProposal,
  WritingChapterProposalItem,
  WritingChoiceOption,
  WritingLlmSettings,
  WritingLoreProposalItem,
  WritingProposal,
  WritingWorkMetaProposal,
} from '../../utils/writingAi';
import { LORE_CATEGORY_KEYS } from '../../utils/writingHelpers';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { copyText } from '../CopyButton';
import { useToast } from '../ToastProvider';
import { EditorSelectionState } from './WritingEditorPane';
import { WritingProposalCards } from './WritingProposalCards';

interface AiTurnMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  proposals?: WritingProposal[];
  isError?: boolean;
}

interface WritingAiPanelProps {
  llm: WritingLlmSettings;
  contextOpts: WritingAiContextOptions;
  onContextOptsChange: (next: WritingAiContextOptions) => void;
  systemPrompt: string;
  estimatedTokens: number;
  thinkMode: boolean;
  temperature: number;
  onThinkChange: (next: boolean) => void;
  onTemperatureChange: (next: number) => void;
  isStartingEngine: boolean;
  onStartEngine: () => void;
  projectInstructions?: string;
  detail: WritingWorkDetail;
  activeChapter: WritingChapter | null;
  prevChapter: WritingChapter | null;
  selection: EditorSelectionState;
  onClearSelection: () => void;
  onUpsertLore: (entry: WritingLoreProposalItem) => Promise<'created' | 'updated' | false>;
  onApplyChapter: (
    item: WritingChapterProposalItem,
    mode: 'create' | 'synopsis',
  ) => Promise<boolean>;
  onApplyWorkMeta: (meta: WritingWorkMetaProposal) => Promise<boolean>;
  onApplyChapterEdit: (edit: WritingChapterEditProposal) => Promise<boolean>;
  onSendToChat?: (payload: Omit<PendingCodeToChat, 'id'>) => void;
  onClose: () => void;
}

const DIRECTOR_ACTIONS: Array<{
  id: WritingAiAction;
  key:
    | 'writing.aiDirectorWorld'
    | 'writing.aiDirectorPlot'
    | 'writing.aiDirectorReview'
    | 'writing.aiDirectorConsistency';
}> = [
  { id: 'director_world', key: 'writing.aiDirectorWorld' },
  { id: 'director_plot', key: 'writing.aiDirectorPlot' },
  { id: 'director_review', key: 'writing.aiDirectorReview' },
  { id: 'director_consistency', key: 'writing.aiDirectorConsistency' },
];

export const WritingAiPanel: React.FC<WritingAiPanelProps> = ({
  llm,
  contextOpts,
  onContextOptsChange,
  systemPrompt,
  estimatedTokens,
  thinkMode,
  temperature,
  onThinkChange,
  onTemperatureChange,
  isStartingEngine,
  onStartEngine,
  projectInstructions = '',
  detail,
  activeChapter,
  prevChapter,
  selection,
  onClearSelection,
  onUpsertLore,
  onApplyChapter,
  onApplyWorkMeta,
  onApplyChapterEdit,
  onSendToChat,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const openConfigPage = useStudioStore((s) => s.openConfigPage);

  const [contextOpen, setContextOpen] = useState(false);
  const [lorePickerOpen, setLorePickerOpen] = useState(false);
  const [messages, setMessages] = useState<AiTurnMessage[]>([]);
  const [input, setInput] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const isImageServing = isImageModelFamily(llm.modelFamily);
  const engineReady = isWritingEngineReady(llm.status, llm.modelFamily);
  const hasSelection = selection.text.trim().length > 0;
  const isBook = detail.work.kind === 'book';

  const existingLoreTitles = useMemo(() => detail.lore.map((l) => l.title), [detail.lore]);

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

  const toggleLoreSelection = (loreId: string) => {
    const current =
      contextOpts.selectedLoreIds === null
        ? detail.lore.map((l) => l.id)
        : [...contextOpts.selectedLoreIds];
    const next = current.includes(loreId)
      ? current.filter((id) => id !== loreId)
      : [...current, loreId];
    onContextOptsChange({ ...contextOpts, selectedLoreIds: next });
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
    const userPrompt = buildWritingActionPrompt(
      action,
      selection.text,
      customText,
      detail.work.format,
    );
    if (!userPrompt.trim()) return;

    const userMsg: AiTurnMessage = {
      id: `wu-${Date.now()}`,
      role: 'user',
      content: customText?.trim() || label,
    };
    const asstId = `wa-${Date.now() + 1}`;
    const asstPlaceholder: AiTurnMessage = {
      id: asstId,
      role: 'assistant',
      content: '',
      reasoning: '',
      proposals: [],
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
      const directorSystem = buildWritingDirectorSystemPrompt(systemPrompt, isBook);
      const result = await streamWritingLlm({
        llm,
        messages: [
          { role: 'system', content: directorSystem },
          ...historyForApi,
          { role: 'user', content: userPrompt },
        ],
        tools: WRITING_DIRECTOR_TOOLS,
        signal: controller.signal,
        onDelta: ({ content, reasoning }) => {
          if (controller.signal.aborted) return;
          setMessages((prev) =>
            prev.map((m) => (m.id === asstId ? { ...m, content, reasoning } : m)),
          );
        },
      });

      if (!controller.signal.aborted) {
        const { cleanContent, proposals } = extractWritingProposals(
          result.content,
          result.toolCalls,
        );
        setMessages((prev) =>
          prev.map((m) =>
            m.id === asstId
              ? {
                  ...m,
                  content: cleanContent,
                  reasoning: result.reasoning,
                  proposals,
                }
              : m,
          ),
        );
      }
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

  const handleChooseOption = (option: WritingChoiceOption) => {
    const prompt =
      option.prompt?.trim() ||
      t('writing.aiChooseOptionPrompt', {
        title: option.title,
        description: option.description,
      });
    void runAction('custom', option.title, prompt);
  };

  return (
    <aside className="writing-ai-panel" aria-label={t('writing.aiPanelTitle')}>
      <div className="writing-ai-header">
        <div className="writing-ai-title-row">
          <Sparkles size={14} className="writing-ai-icon" />
          <h3>{t('writing.aiPanelTitle')}</h3>
          <span className={`writing-ai-dot is-${engineReady ? 'running' : llm.status.state}`} />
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
                {llm.status.state === 'starting' || isStartingEngine
                  ? t('header.modelLoading')
                  : t('writing.aiEngineStopped')}
              </span>
              <button
                type="button"
                className="btn btn-primary writing-ai-start-btn"
                disabled={llm.status.state === 'starting' || isStartingEngine}
                onClick={onStartEngine}
              >
                {llm.status.state === 'starting' || isStartingEngine ? (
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
                    onContextOptsChange({
                      ...contextOpts,
                      includeProjectInstructions: e.target.checked,
                    })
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
                  onContextOptsChange({ ...contextOpts, includeWorkMeta: e.target.checked })
                }
              />
              <span>{t('writing.aiCtxWorkMeta')}</span>
            </label>
            <label className="project-checkbox">
              <input
                type="checkbox"
                checked={contextOpts.includeCurrentChapter}
                onChange={(e) =>
                  onContextOptsChange({ ...contextOpts, includeCurrentChapter: e.target.checked })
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
                    onContextOptsChange({ ...contextOpts, includePrevChapter: e.target.checked })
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
                        onContextOptsChange({ ...contextOpts, includeLore: e.target.checked })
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
          {DIRECTOR_ACTIONS.map((item) => (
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
            {llm.status.served_model_name && engineReady && (
              <span className="writing-ai-model-tag">{llm.status.served_model_name}</span>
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
                  ) : !msg.proposals?.length ? (
                    <span className="writing-ai-thinking">
                      <Loader2 size={13} className="spin-icon" /> {t('writing.aiGenerating')}
                    </span>
                  ) : null}

                  {!msg.isError && msg.proposals && msg.proposals.length > 0 && (
                    <WritingProposalCards
                      proposals={msg.proposals}
                      isBook={isBook}
                      existingLoreTitles={existingLoreTitles}
                      currentChapterContent={activeChapter?.content ?? ''}
                      currentSynopsis={activeChapter?.synopsis ?? ''}
                      currentSelectionText={selection.text}
                      disabled={isGenerating || !engineReady}
                      onChooseOption={handleChooseOption}
                      onUpsertLore={onUpsertLore}
                      onApplyChapter={onApplyChapter}
                      onApplyWorkMeta={onApplyWorkMeta}
                      onApplyChapterEdit={onApplyChapterEdit}
                    />
                  )}

                  {!msg.isError && msg.content.trim() && !isGenerating && (
                    <div className="writing-ai-msg-footer">
                      <button
                        type="button"
                        className="writing-apply-btn"
                        title={t('common.copy')}
                        aria-label={t('common.copy')}
                        onClick={() => void copyText(msg.content)}
                      >
                        <Copy size={11} />
                        <span>{t('common.copy')}</span>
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
                onChange={(e) => onThinkChange(e.target.checked)}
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
                  if (Number.isFinite(n)) onTemperatureChange(Math.max(0, Math.min(2, n)));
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
