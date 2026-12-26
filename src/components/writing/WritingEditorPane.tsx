import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bold,
  ChevronDown,
  ChevronRight,
  Code,
  Heading2,
  Italic,
  List,
  Loader2,
  Minus,
  Play,
  Quote,
  Send,
  Share2,
  Sparkles,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  LoreCategory,
  WritingChapter,
  WritingLoreCard,
  WritingStatus,
  WritingWorkFormat,
  WritingWorkKind,
} from '../../types';
import { useEnvironmentWork } from '../../utils/environmentWork';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import {
  buildComposePrompt,
  buildLoreExpandPrompt,
  buildSynopsisInlinePrompt,
  buildWritingActionPrompt,
  isWritingEngineReady,
  streamWritingLlm,
  WritingAiAction,
  WritingLlmSettings,
} from '../../utils/writingAi';
import {
  computeTextStats,
  insertMarkdownSyntax,
  LORE_CATEGORIES,
  LORE_CATEGORY_KEYS,
  MarkdownFormatAction,
  WRITING_STATUS_KEYS,
  WRITING_STATUSES,
} from '../../utils/writingHelpers';
import { isScriptFormat } from '../../utils/writingFormats';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { useToast } from '../ToastProvider';
import { WritingInlinePreviewCard } from './WritingInlineAi';

export type WritingViewMode = 'edit' | 'split' | 'preview';
export type WritingSaveState = 'saved' | 'dirty' | 'saving' | 'incognito' | 'error';

export interface ChapterDraftValues {
  title: string;
  content: string;
  synopsis: string;
  status: WritingStatus;
}

export interface LoreDraftValues {
  category: LoreCategory;
  title: string;
  aliases: string;
  content: string;
}

export interface EditorSelectionState {
  start: number;
  end: number;
  text: string;
}

export type InlineEditorApplyTarget =
  | { kind: 'synopsis'; value: string }
  | { kind: 'chapter_append'; value: string }
  | { kind: 'chapter_cursor'; value: string; cursorPos: number }
  | { kind: 'chapter_replace_selection'; value: string; start: number; end: number }
  | { kind: 'chapter_replace_all'; value: string }
  | { kind: 'lore_append'; value: string }
  | { kind: 'lore_replace'; value: string };

interface ActiveInlineRun {
  slot: 'synopsis' | 'selection' | 'compose' | 'lore';
  title: string;
  text: string;
  loading: boolean;
  error: string | null;
  diffBefore?: string;
  selectionSnapshot?: EditorSelectionState;
  rerun: () => void;
}

interface WritingEditorPaneProps {
  workKind: WritingWorkKind;
  workFormat: WritingWorkFormat;
  workTitle: string;
  chapters: WritingChapter[];
  activeChapter: WritingChapter | null;
  activeLore: WritingLoreCard | null;
  /** 編輯共用設定卡時的說明；作品自己的設定卡不顯示。 */
  sharedLoreNote?: string;
  /** 無痕模式只能檢視共用設定卡。 */
  readOnly?: boolean;
  chapterDraft: ChapterDraftValues | null;
  loreDraft: LoreDraftValues | null;
  bookTotalWords: number;
  viewMode: WritingViewMode;
  saveState: WritingSaveState;
  saveError: string | null;
  llm?: WritingLlmSettings;
  systemPrompt?: string;
  isStartingEngine?: boolean;
  onStartEngine?: () => void;
  canUndoAiApply?: boolean;
  onUndoAiApply?: () => void;
  selection?: EditorSelectionState;
  onSelectionChange?: (selection: EditorSelectionState) => void;
  onClearSelection?: () => void;
  onApplyInlineAi?: (target: InlineEditorApplyTarget) => Promise<void>;
  onArticleTitleChange?: (title: string) => void;
  onChapterDraftChange: (patch: Partial<ChapterDraftValues>) => void;
  onLoreDraftChange: (patch: Partial<LoreDraftValues>) => void;
  onSelectChapter: (chapterId: string) => void;
  onBackToChapter: () => void;
  onDeleteLore: () => void;
  onSaveNow: () => void;
}

const SELECTION_ACTIONS: Array<{
  id: WritingAiAction;
  key:
    | 'writing.aiActConvertScript'
    | 'writing.aiActPolish'
    | 'writing.aiActExpand'
    | 'writing.aiActShorten'
    | 'writing.aiActRewrite';
  /** 只在劇本格式的作品顯示。 */
  scriptOnly?: boolean;
}> = [
  { id: 'convert_format', key: 'writing.aiActConvertScript', scriptOnly: true },
  { id: 'polish', key: 'writing.aiActPolish' },
  { id: 'expand', key: 'writing.aiActExpand' },
  { id: 'shorten', key: 'writing.aiActShorten' },
  { id: 'rewrite', key: 'writing.aiActRewrite' },
];

export const WritingEditorPane: React.FC<WritingEditorPaneProps> = ({
  workKind,
  workFormat,
  workTitle,
  chapters,
  activeChapter,
  activeLore,
  sharedLoreNote,
  readOnly = false,
  chapterDraft,
  loreDraft,
  bookTotalWords,
  viewMode,
  saveState,
  saveError,
  llm,
  systemPrompt = '',
  isStartingEngine = false,
  onStartEngine,
  canUndoAiApply = false,
  onUndoAiApply,
  selection = { start: 0, end: 0, text: '' },
  onSelectionChange,
  onClearSelection,
  onApplyInlineAi,
  onArticleTitleChange,
  onChapterDraftChange,
  onLoreDraftChange,
  onSelectChapter,
  onBackToChapter,
  onDeleteLore,
  onSaveNow,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [synopsisOpen, setSynopsisOpen] = useState(false);
  const [synopsisInput, setSynopsisInput] = useState('');
  const [selectionInput, setSelectionInput] = useState('');
  const [composeInput, setComposeInput] = useState('');
  const [loreInput, setLoreInput] = useState('');
  const [inlineRun, setInlineRun] = useState<ActiveInlineRun | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEnvironmentWork(Boolean(inlineRun?.loading));

  const isEditingLore = Boolean(activeLore && loreDraft);
  const contentText = isEditingLore ? loreDraft?.content ?? '' : chapterDraft?.content ?? '';
  const stats = computeTextStats(contentText);
  const engineReady = llm ? isWritingEngineReady(llm.status, llm.modelFamily) : false;
  const hasSelection = selection.text.trim().length > 0;
  const isScript = isScriptFormat(workFormat);
  const showInlineUi = Boolean(llm && onApplyInlineAi && viewMode !== 'preview' && !readOnly);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const stopInlineRun = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setInlineRun((cur) => (cur ? { ...cur, loading: false } : null));
  };

  const launchInlineRun = async (params: {
    slot: ActiveInlineRun['slot'];
    title: string;
    prompt: string;
    diffBefore?: string;
    selectionSnapshot?: EditorSelectionState;
    rerun: () => void;
    clearInput?: () => void;
  }) => {
    if (!llm) return;
    if (!engineReady) {
      toast.warning(t('writing.aiEngineNeedStart'));
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    params.clearInput?.();
    setInlineRun({
      slot: params.slot,
      title: params.title,
      text: '',
      loading: true,
      error: null,
      diffBefore: params.diffBefore,
      selectionSnapshot: params.selectionSnapshot,
      rerun: params.rerun,
    });

    try {
      const result = await streamWritingLlm({
        llm,
        messages: [
          ...(systemPrompt.trim() ? [{ role: 'system' as const, content: systemPrompt }] : []),
          { role: 'user', content: params.prompt },
        ],
        signal: controller.signal,
        onDelta: ({ content }) => {
          if (!controller.signal.aborted) {
            setInlineRun((cur) =>
              cur ? { ...cur, text: content, loading: true, error: null } : cur,
            );
          }
        },
      });
      if (!controller.signal.aborted) {
        setInlineRun((cur) =>
          cur ? { ...cur, text: result.content.trim(), loading: false, error: null } : cur,
        );
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        setInlineRun((cur) => (cur ? { ...cur, loading: false } : null));
      } else {
        setInlineRun((cur) =>
          cur ? { ...cur, loading: false, error: String(err) } : cur,
        );
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const runSynopsisAi = (mode: 'generate' | 'enhance', customText?: string) => {
    if (!chapterDraft) return;
    const baseSynopsis = chapterDraft.synopsis;
    const prompt = buildSynopsisInlinePrompt(mode, baseSynopsis, customText, workFormat);
    const title = t(mode === 'enhance' ? 'writing.aiActEnhanceOutline' : 'writing.aiActOutline');
    void launchInlineRun({
      slot: 'synopsis',
      title,
      prompt,
      diffBefore: baseSynopsis.trim() ? baseSynopsis : undefined,
      clearInput: () => setSynopsisInput(''),
      rerun: () => runSynopsisAi(mode, customText),
    });
  };

  const runSelectionAi = (action: WritingAiAction, label: string, customText?: string) => {
    if (!selection.text.trim()) return;
    const snap = { ...selection };
    const prompt = buildWritingActionPrompt(action, snap.text, customText, workFormat);
    void launchInlineRun({
      slot: 'selection',
      title: label,
      prompt,
      diffBefore: snap.text,
      selectionSnapshot: snap,
      clearInput: () => setSelectionInput(''),
      rerun: () => runSelectionAi(action, label, customText),
    });
  };

  const runComposeAi = (action: 'continue' | 'draft_from_synopsis' | 'custom', customText?: string) => {
    const label =
      action === 'draft_from_synopsis'
        ? t('writing.aiActDraft')
        : action === 'continue'
          ? t('writing.aiActContinue')
          : t('writing.aiPreviewDraft');
    const prompt =
      action === 'custom'
        ? buildComposePrompt(customText ?? '', workFormat)
        : buildWritingActionPrompt(action, '', customText, workFormat);
    void launchInlineRun({
      slot: 'compose',
      title: label,
      prompt,
      clearInput: () => setComposeInput(''),
      rerun: () => runComposeAi(action, customText),
    });
  };

  const runLoreAi = (customText?: string) => {
    if (!loreDraft) return;
    const prev = loreDraft.content;
    const prompt = buildLoreExpandPrompt(loreDraft, customText, workFormat);
    void launchInlineRun({
      slot: 'lore',
      title: t('writing.aiLoreExpandBtn'),
      prompt,
      diffBefore: prev.trim() ? prev : undefined,
      clearInput: () => setLoreInput(''),
      rerun: () => runLoreAi(customText),
    });
  };

  const applyFormat = (action: MarkdownFormatAction) => {
    const el = textareaRef.current;
    const start = el ? el.selectionStart : contentText.length;
    const end = el ? el.selectionEnd : contentText.length;
    const next = insertMarkdownSyntax(contentText, start, end, action);
    if (isEditingLore) {
      onLoreDraftChange({ content: next.value });
    } else {
      onChapterDraftChange({ content: next.value });
    }
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(next.selectionStart, next.selectionEnd);
    });
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      onSaveNow();
    }
  };

  const saveLabel =
    saveState === 'saving'
      ? t('writing.saveStatusSaving')
      : saveState === 'dirty'
        ? t('writing.saveStatusDirty')
        : saveState === 'incognito'
          ? t('writing.saveStatusIncognito')
          : saveState === 'error'
            ? t('writing.saveStatusError', { error: saveError ?? '' })
            : t('writing.saveStatusSaved');

  const reportSelection = (el: HTMLTextAreaElement) => {
    if (!onSelectionChange) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    onSelectionChange({
      start,
      end,
      text: end > start ? el.value.slice(start, end) : '',
    });
  };

  const mdToolbar =
    viewMode !== 'preview' && !readOnly ? (
      <div className="writing-md-toolbar" role="toolbar" aria-label="Markdown">
        {(
          [
            ['bold', Bold, 'writing.mdBold'],
            ['italic', Italic, 'writing.mdItalic'],
            ['heading', Heading2, 'writing.mdHeading'],
            ['quote', Quote, 'writing.mdQuote'],
            ['list', List, 'writing.mdList'],
            ['rule', Minus, 'writing.mdRule'],
            ['code', Code, 'writing.mdCode'],
          ] as const
        ).map(([action, Icon, key]) => (
          <button
            key={action}
            type="button"
            className="writing-md-btn"
            title={t(key)}
            aria-label={t(key)}
            onClick={() => applyFormat(action)}
          >
            <Icon size={13} />
          </button>
        ))}

        {canUndoAiApply && onUndoAiApply && (
          <button
            type="button"
            className="btn-secondary-sm writing-undo-btn"
            onClick={onUndoAiApply}
          >
            <Undo2 size={12} />
            <span>{t('writing.undoAiApply')}</span>
          </button>
        )}
      </div>
    ) : null;

  if (!isEditingLore && (!activeChapter || !chapterDraft)) {
    return (
      <div className="writing-placeholder">{t('writing.emptyChapters')}</div>
    );
  }

  return (
    <div className="writing-editor-shell">
      {isEditingLore && activeLore && loreDraft ? (
        <div className="writing-editor-header">
          <div className="writing-editor-title-row">
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={onBackToChapter}
            >
              <ArrowLeft size={13} />
              <span>{t(activeChapter ? 'writing.loreBackToChapter' : 'common.close')}</span>
            </button>
            <select
              className="form-input writing-compact-select"
              aria-label={t('writing.sidebarLore')}
              value={loreDraft.category}
              disabled={readOnly}
              onChange={(e) =>
                onLoreDraftChange({ category: e.target.value as LoreCategory })
              }
            >
              {LORE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {t(LORE_CATEGORY_KEYS[cat])}
                </option>
              ))}
            </select>
            <input
              type="text"
              className="form-input writing-title-input"
              value={loreDraft.title}
              readOnly={readOnly}
              placeholder={t('writing.loreTitlePlaceholder')}
              aria-label={t('writing.loreTitlePlaceholder')}
              onChange={(e) => onLoreDraftChange({ title: e.target.value })}
            />
            {!readOnly && (
              <button
                type="button"
                className="btn-secondary-sm danger"
                aria-label={t('writing.loreDelete')}
                onClick={onDeleteLore}
              >
                <Trash2 size={13} />
                <span>{t('writing.loreDelete')}</span>
              </button>
            )}
          </div>
          {sharedLoreNote && (
            <div className="writing-shared-note" role="note">
              <Share2 size={12} />
              <span>{sharedLoreNote}</span>
            </div>
          )}
          <label className="writing-aliases-row">
            <span>{t('writing.loreAliasesLabel')}</span>
            <input
              type="text"
              className="form-input"
              value={loreDraft.aliases}
              readOnly={readOnly}
              placeholder={t('writing.loreAliasesPlaceholder')}
              onChange={(e) => onLoreDraftChange({ aliases: e.target.value })}
            />
          </label>
        </div>
      ) : (
        chapterDraft &&
        activeChapter && (
          <div className="writing-editor-header">
            <div className="writing-editor-title-row">
              {workKind === 'book' ? (
                <>
                  {chapters.length > 1 && (
                    <select
                      className="form-input writing-compact-select"
                      aria-label={t('writing.sidebarChapters')}
                      value={activeChapter.id}
                      onChange={(e) => onSelectChapter(e.target.value)}
                    >
                      {chapters.map((c, idx) => (
                        <option key={c.id} value={c.id}>
                          {idx + 1}. {c.title}
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="text"
                    className="form-input writing-title-input"
                    value={chapterDraft.title}
                    placeholder={t('writing.chapterTitlePlaceholder')}
                    aria-label={t('writing.chapterTitlePlaceholder')}
                    onChange={(e) => onChapterDraftChange({ title: e.target.value })}
                  />
                </>
              ) : (
                <input
                  type="text"
                  className="form-input writing-title-input"
                  value={workTitle}
                  placeholder={t('writing.workTitlePlaceholder')}
                  aria-label={t('writing.workTitleLabel')}
                  onChange={(e) => onArticleTitleChange?.(e.target.value)}
                />
              )}

              <select
                className="form-input writing-compact-select"
                aria-label={t('writing.workStatusLabel')}
                value={chapterDraft.status}
                onChange={(e) =>
                  onChapterDraftChange({ status: e.target.value as WritingStatus })
                }
              >
                {WRITING_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(WRITING_STATUS_KEYS[s])}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="btn-secondary-sm"
                aria-expanded={synopsisOpen}
                onClick={() => setSynopsisOpen((v) => !v)}
              >
                {synopsisOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{t('writing.synopsisToggle')}</span>
              </button>
            </div>

            {synopsisOpen && (
              <div className="writing-synopsis-box">
                <textarea
                  className="form-input writing-synopsis-input"
                  rows={2}
                  value={chapterDraft.synopsis}
                  placeholder={t('writing.synopsisPlaceholder')}
                  aria-label={t('writing.synopsisToggle')}
                  onChange={(e) => onChapterDraftChange({ synopsis: e.target.value })}
                />
                {showInlineUi && (
                  <div className="writing-inline-bar is-compact">
                    <button
                      type="button"
                      className="writing-ai-mini-btn"
                      disabled={!engineReady || inlineRun?.loading}
                      onClick={() => runSynopsisAi('generate', synopsisInput)}
                    >
                      <Sparkles size={11} />
                      <span>{t('writing.aiActOutline')}</span>
                    </button>
                    {chapterDraft.synopsis.trim() && (
                      <button
                        type="button"
                        className="writing-ai-mini-btn"
                        disabled={!engineReady || inlineRun?.loading}
                        onClick={() => runSynopsisAi('enhance', synopsisInput)}
                      >
                        <span>{t('writing.aiActEnhanceOutline')}</span>
                      </button>
                    )}
                    <input
                      type="text"
                      className="form-input writing-inline-prompt-input"
                      value={synopsisInput}
                      disabled={!engineReady}
                      placeholder={t('writing.aiSynopsisPlaceholder')}
                      aria-label={t('writing.aiSynopsisPlaceholder')}
                      onChange={(e) => setSynopsisInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isImeComposing(e)) {
                          e.preventDefault();
                          runSynopsisAi(chapterDraft.synopsis.trim() ? 'enhance' : 'generate', synopsisInput);
                        }
                      }}
                    />
                  </div>
                )}
                {inlineRun?.slot === 'synopsis' && (
                  <WritingInlinePreviewCard
                    title={inlineRun.title}
                    text={inlineRun.text}
                    diffBefore={inlineRun.diffBefore}
                    loading={inlineRun.loading}
                    error={inlineRun.error}
                    onChangeText={(value) =>
                      setInlineRun((cur) => (cur ? { ...cur, text: value } : null))
                    }
                    onStop={stopInlineRun}
                    onRetry={inlineRun.rerun}
                    onDiscard={() => setInlineRun(null)}
                    actions={[
                      {
                        label: t('writing.aiApplySynopsis'),
                        primary: true,
                        onClick: () => {
                          void onApplyInlineAi?.({
                            kind: 'synopsis',
                            value: inlineRun.text.trim(),
                          });
                          setInlineRun(null);
                        },
                      },
                    ]}
                  />
                )}
              </div>
            )}
          </div>
        )
      )}

      {mdToolbar}

      {/* 選取文字時的內嵌改寫工具列與差異預覽 */}
      {showInlineUi && !isEditingLore && hasSelection && (
        <div className="writing-inline-selection-wrap">
          <div className="writing-inline-bar is-selection">
            <span className="writing-selection-pill">
              <Sparkles size={11} />
              {t('writing.aiSelectedChars', { count: selection.text.trim().length })}
            </span>
            {SELECTION_ACTIONS.filter((item) => isScript || !item.scriptOnly).map((item) => (
              <button
                key={item.id}
                type="button"
                className="writing-ai-mini-btn"
                disabled={!engineReady || inlineRun?.loading}
                onClick={() => runSelectionAi(item.id, t(item.key), selectionInput)}
              >
                {t(item.key)}
              </button>
            ))}
            <input
              type="text"
              className="form-input writing-inline-prompt-input"
              value={selectionInput}
              disabled={!engineReady}
              placeholder={t('writing.aiSelectionPlaceholder')}
              aria-label={t('writing.aiSelectionPlaceholder')}
              onChange={(e) => setSelectionInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposing(e) && selectionInput.trim()) {
                  e.preventDefault();
                  runSelectionAi('rewrite', t('writing.aiActRewrite'), selectionInput);
                }
              }}
            />
            {onClearSelection && (
              <button
                type="button"
                className="writing-link-btn"
                onClick={onClearSelection}
              >
                {t('writing.aiClearSelection')}
              </button>
            )}
          </div>
        </div>
      )}

      {inlineRun?.slot === 'selection' && inlineRun.selectionSnapshot && (
        <div className="writing-inline-preview-slot">
          <WritingInlinePreviewCard
            title={inlineRun.title}
            text={inlineRun.text}
            diffBefore={inlineRun.diffBefore}
            loading={inlineRun.loading}
            error={inlineRun.error}
            onChangeText={(value) =>
              setInlineRun((cur) => (cur ? { ...cur, text: value } : null))
            }
            onStop={stopInlineRun}
            onRetry={inlineRun.rerun}
            onDiscard={() => setInlineRun(null)}
            actions={[
              {
                label: t('writing.aiApplyReplaceSel'),
                primary: true,
                onClick: () => {
                  const snap = inlineRun.selectionSnapshot!;
                  void onApplyInlineAi?.({
                    kind: 'chapter_replace_selection',
                    value: inlineRun.text.trim(),
                    start: snap.start,
                    end: snap.end,
                  });
                  setInlineRun(null);
                },
              },
            ]}
          />
        </div>
      )}

      <div className={`writing-panes mode-${viewMode}`}>
        {viewMode !== 'preview' && (
          <div className="writing-pane-edit">
            <textarea
              ref={textareaRef}
              className="writing-textarea"
              value={contentText}
              readOnly={readOnly}
              placeholder={t(
                isEditingLore
                  ? 'writing.loreContentPlaceholder'
                  : 'writing.contentPlaceholder',
              )}
              aria-label={t(
                isEditingLore
                  ? 'writing.loreContentPlaceholder'
                  : 'writing.contentPlaceholder',
              )}
              onChange={(e) =>
                isEditingLore
                  ? onLoreDraftChange({ content: e.target.value })
                  : onChapterDraftChange({ content: e.target.value })
              }
              onSelect={(e) => reportSelection(e.currentTarget)}
              onKeyUp={(e) => reportSelection(e.currentTarget)}
              onMouseUp={(e) => reportSelection(e.currentTarget)}
              onKeyDown={handleEditorKeyDown}
            />
          </div>
        )}

        {viewMode !== 'edit' && (
          <div
            className={`writing-pane-preview ${isScript && !isEditingLore ? 'is-script' : ''}`}
            aria-label={t('writing.modePreview')}
          >
            {contentText.trim() ? (
              <MarkdownRenderer content={contentText} />
            ) : (
              <div className="writing-preview-empty">{t('writing.emptyPreview')}</div>
            )}
          </div>
        )}
      </div>

      {/* 內嵌 AI 預覽與輸入列（依編輯章節或設定卡自動切換） */}
      {showInlineUi && !isEditingLore && inlineRun?.slot === 'compose' && (
        <div className="writing-inline-preview-slot is-bottom">
          <WritingInlinePreviewCard
            title={inlineRun.title}
            text={inlineRun.text}
            loading={inlineRun.loading}
            error={inlineRun.error}
            onChangeText={(value) =>
              setInlineRun((cur) => (cur ? { ...cur, text: value } : null))
            }
            onStop={stopInlineRun}
            onRetry={inlineRun.rerun}
            onDiscard={() => setInlineRun(null)}
            actions={[
              {
                label: t('writing.aiApplyAppend'),
                primary: true,
                onClick: () => {
                  void onApplyInlineAi?.({
                    kind: 'chapter_append',
                    value: inlineRun.text.trim(),
                  });
                  setInlineRun(null);
                },
              },
              ...(selection.start > 0 && selection.start < contentText.length
                ? [
                    {
                      label: t('writing.aiApplyCursor'),
                      onClick: () => {
                        void onApplyInlineAi?.({
                          kind: 'chapter_cursor',
                          value: inlineRun.text.trim(),
                          cursorPos: selection.start,
                        });
                        setInlineRun(null);
                      },
                    },
                  ]
                : []),
              {
                label: t('writing.aiApplyReplaceAll'),
                onClick: () => {
                  void onApplyInlineAi?.({
                    kind: 'chapter_replace_all',
                    value: inlineRun.text.trim(),
                  });
                  setInlineRun(null);
                },
              },
            ]}
          />
        </div>
      )}

      {showInlineUi && isEditingLore && inlineRun?.slot === 'lore' && (
        <div className="writing-inline-preview-slot is-bottom">
          <WritingInlinePreviewCard
            title={inlineRun.title}
            text={inlineRun.text}
            diffBefore={inlineRun.diffBefore}
            loading={inlineRun.loading}
            error={inlineRun.error}
            onChangeText={(value) =>
              setInlineRun((cur) => (cur ? { ...cur, text: value } : null))
            }
            onStop={stopInlineRun}
            onRetry={inlineRun.rerun}
            onDiscard={() => setInlineRun(null)}
            actions={[
              {
                label: t('writing.aiApplyLoreReplace'),
                primary: true,
                onClick: () => {
                  void onApplyInlineAi?.({
                    kind: 'lore_replace',
                    value: inlineRun.text.trim(),
                  });
                  setInlineRun(null);
                },
              },
              {
                label: t('writing.aiApplyLoreAppend'),
                onClick: () => {
                  void onApplyInlineAi?.({
                    kind: 'lore_append',
                    value: inlineRun.text.trim(),
                  });
                  setInlineRun(null);
                },
              },
            ]}
          />
        </div>
      )}

      {showInlineUi && (
        <div className="writing-inline-bar is-dock">
          {!engineReady ? (
            <div className="writing-inline-stopped">
              <Sparkles size={12} className="writing-ai-icon" />
              <span>{t('writing.aiEngineStopped')}</span>
              {onStartEngine && (
                <button
                  type="button"
                  className="btn btn-primary writing-ai-start-btn"
                  disabled={llm?.status.state === 'starting' || isStartingEngine}
                  onClick={onStartEngine}
                >
                  {llm?.status.state === 'starting' || isStartingEngine ? (
                    <Loader2 size={11} className="spin-icon" />
                  ) : (
                    <Play size={11} />
                  )}
                  <span>{t('writing.aiStartEngine')}</span>
                </button>
              )}
            </div>
          ) : isEditingLore ? (
            <>
              <button
                type="button"
                className="writing-ai-mini-btn"
                disabled={inlineRun?.loading}
                onClick={() => runLoreAi(loreInput)}
              >
                <Sparkles size={11} />
                <span>{t('writing.aiLoreExpandBtn')}</span>
              </button>
              <input
                type="text"
                className="form-input writing-inline-prompt-input"
                value={loreInput}
                placeholder={t('writing.aiLoreExpandPlaceholder')}
                aria-label={t('writing.aiLoreExpandPlaceholder')}
                onChange={(e) => setLoreInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    e.preventDefault();
                    runLoreAi(loreInput);
                  }
                }}
              />
              <button
                type="button"
                className="writing-icon-btn"
                disabled={inlineRun?.loading}
                aria-label={t('writing.aiSend')}
                onClick={() => runLoreAi(loreInput)}
              >
                <Send size={13} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="writing-ai-mini-btn"
                disabled={inlineRun?.loading}
                onClick={() => runComposeAi('continue', composeInput)}
              >
                <Sparkles size={11} />
                <span>{t('writing.aiActContinue')}</span>
              </button>
              <button
                type="button"
                className="writing-ai-mini-btn"
                disabled={inlineRun?.loading}
                onClick={() => runComposeAi('draft_from_synopsis', composeInput)}
              >
                <span>{t('writing.aiActDraft')}</span>
              </button>
              <input
                type="text"
                className="form-input writing-inline-prompt-input"
                value={composeInput}
                placeholder={t('writing.aiInlinePlaceholder')}
                aria-label={t('writing.aiInlinePlaceholder')}
                onChange={(e) => setComposeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e) && composeInput.trim()) {
                    e.preventDefault();
                    runComposeAi(
                      contentText.trim() ? 'continue' : 'custom',
                      composeInput,
                    );
                  }
                }}
              />
              <button
                type="button"
                className="writing-icon-btn"
                disabled={!composeInput.trim() || inlineRun?.loading}
                aria-label={t('writing.aiSend')}
                onClick={() =>
                  runComposeAi(
                    contentText.trim() ? 'continue' : 'custom',
                    composeInput,
                  )
                }
              >
                <Send size={13} />
              </button>
            </>
          )}
        </div>
      )}

      <footer className="writing-statusbar">
        <div className="writing-stats-group">
          <span>{t('writing.statsChapter', { words: stats.words })}</span>
          <span>{t('writing.statsChars', { chars: stats.charsNoSpaces })}</span>
          <span>{t('writing.statsParagraphs', { count: stats.paragraphs })}</span>
          <span>{t('writing.statsReading', { min: stats.readingMinutes })}</span>
          {workKind === 'book' && !isEditingLore && (
            <span className="writing-stats-total">
              {t('writing.statsBookTotal', {
                chapters: chapters.length,
                words: bookTotalWords,
              })}
            </span>
          )}
        </div>
        <span className={`writing-save-state is-${saveState}`} role="status">
          {saveLabel}
        </span>
      </footer>
    </div>
  );
};
