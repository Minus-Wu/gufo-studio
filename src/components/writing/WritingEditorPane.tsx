import React, { useRef, useState } from 'react';
import {
  ArrowLeft,
  Bold,
  ChevronDown,
  ChevronRight,
  Code,
  Heading2,
  Italic,
  List,
  Minus,
  Quote,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  LoreCategory,
  WritingChapter,
  WritingLoreEntry,
  WritingStatus,
  WritingWorkKind,
} from '../../types';
import { useT } from '../../utils/useI18n';
import {
  computeTextStats,
  insertMarkdownSyntax,
  LORE_CATEGORIES,
  LORE_CATEGORY_KEYS,
  MarkdownFormatAction,
  WRITING_STATUS_KEYS,
  WRITING_STATUSES,
} from '../../utils/writingHelpers';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';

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

interface WritingEditorPaneProps {
  workKind: WritingWorkKind;
  workTitle: string;
  chapters: WritingChapter[];
  activeChapter: WritingChapter | null;
  activeLore: WritingLoreEntry | null;
  chapterDraft: ChapterDraftValues | null;
  loreDraft: LoreDraftValues | null;
  bookTotalWords: number;
  viewMode: WritingViewMode;
  saveState: WritingSaveState;
  saveError: string | null;
  canUndoAiApply?: boolean;
  onUndoAiApply?: () => void;
  onSelectionChange?: (selection: EditorSelectionState) => void;
  onArticleTitleChange?: (title: string) => void;
  onChapterDraftChange: (patch: Partial<ChapterDraftValues>) => void;
  onLoreDraftChange: (patch: Partial<LoreDraftValues>) => void;
  onSelectChapter: (chapterId: string) => void;
  onBackToChapter: () => void;
  onDeleteLore: (lore: WritingLoreEntry) => void;
  onSaveNow: () => void;
}

export const WritingEditorPane: React.FC<WritingEditorPaneProps> = ({
  workKind,
  workTitle,
  chapters,
  activeChapter,
  activeLore,
  chapterDraft,
  loreDraft,
  bookTotalWords,
  viewMode,
  saveState,
  saveError,
  canUndoAiApply = false,
  onUndoAiApply,
  onSelectionChange,
  onArticleTitleChange,
  onChapterDraftChange,
  onLoreDraftChange,
  onSelectChapter,
  onBackToChapter,
  onDeleteLore,
  onSaveNow,
}) => {
  const { t } = useT();
  const [synopsisOpen, setSynopsisOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const isEditingLore = Boolean(activeLore && loreDraft);
  const contentText = isEditingLore ? loreDraft?.content ?? '' : chapterDraft?.content ?? '';
  const stats = computeTextStats(contentText);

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
    viewMode !== 'preview' ? (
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
              <span>{t('writing.loreBackToChapter')}</span>
            </button>
            <select
              className="form-input writing-compact-select"
              aria-label={t('writing.sidebarLore')}
              value={loreDraft.category}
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
              placeholder={t('writing.loreTitlePlaceholder')}
              aria-label={t('writing.loreTitlePlaceholder')}
              onChange={(e) => onLoreDraftChange({ title: e.target.value })}
            />
            <button
              type="button"
              className="btn-secondary-sm danger"
              aria-label={t('writing.loreDelete')}
              onClick={() => onDeleteLore(activeLore)}
            >
              <Trash2 size={13} />
              <span>{t('writing.loreDelete')}</span>
            </button>
          </div>
          <label className="writing-aliases-row">
            <span>{t('writing.loreAliasesLabel')}</span>
            <input
              type="text"
              className="form-input"
              value={loreDraft.aliases}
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
              <textarea
                className="form-input writing-synopsis-input"
                rows={2}
                value={chapterDraft.synopsis}
                placeholder={t('writing.synopsisPlaceholder')}
                aria-label={t('writing.synopsisToggle')}
                onChange={(e) => onChapterDraftChange({ synopsis: e.target.value })}
              />
            )}
          </div>
        )
      )}

      {mdToolbar}

      <div className={`writing-panes mode-${viewMode}`}>
        {viewMode !== 'preview' && (
          <div className="writing-pane-edit">
            <textarea
              ref={textareaRef}
              className="writing-textarea"
              value={contentText}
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
          <div className="writing-pane-preview" aria-label={t('writing.modePreview')}>
            {contentText.trim() ? (
              <MarkdownRenderer content={contentText} />
            ) : (
              <div className="writing-preview-empty">{t('writing.emptyPreview')}</div>
            )}
          </div>
        )}
      </div>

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
