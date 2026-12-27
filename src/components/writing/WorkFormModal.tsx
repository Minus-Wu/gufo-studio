import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Clapperboard, FileText, Gamepad2, Loader2, PenLine, RotateCcw, Sparkles, Square, Trash2, X } from 'lucide-react';
import {
  WritingStatus,
  WritingWorkFormat,
  WritingWorkKind,
  WritingWorkSummary,
} from '../../types';
import { useEnvironmentWork } from '../../utils/environmentWork';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { usePromptHistory } from '../../utils/usePromptHistory';
import {
  buildWorkFieldPrompt,
  isWritingEngineReady,
  streamWritingLlm,
  WritingLlmSettings,
} from '../../utils/writingAi';
import { getStylePresets, isScriptFormat, WRITING_FORMATS } from '../../utils/writingFormats';
import {
  normalizeTagsInput,
  WRITING_STATUS_KEYS,
  WRITING_STATUSES,
} from '../../utils/writingHelpers';
import { useToast } from '../ToastProvider';
import { PromptHistoryButtons } from '../PromptHistoryButtons';

export interface WorkFormValues {
  title: string;
  kind: WritingWorkKind;
  format: WritingWorkFormat;
  status: WritingStatus;
  tags: string[];
  summary: string;
  stylePrompt: string;
  pinned: boolean;
}

interface WorkFormModalProps {
  mode: 'create' | 'edit';
  initialWork?: WritingWorkSummary | null;
  initialKind?: WritingWorkKind;
  llm?: WritingLlmSettings;
  projectInstructions?: string;
  onSubmit: (values: WorkFormValues) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

const FORMAT_ICONS: Record<WritingWorkFormat, typeof PenLine> = {
  prose: PenLine,
  game_script: Gamepad2,
  screenplay: Clapperboard,
};

type FieldAiState = {
  field: 'summary' | 'stylePrompt';
  text: string;
  loading: boolean;
  error: string | null;
};

export const WorkFormModal: React.FC<WorkFormModalProps> = ({
  mode,
  initialWork,
  initialKind = 'book',
  llm,
  projectInstructions = '',
  onSubmit,
  onDelete,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [title, setTitle] = useState(initialWork?.title ?? '');
  const [kind, setKind] = useState<WritingWorkKind>(initialWork?.kind ?? initialKind);
  const [format, setFormat] = useState<WritingWorkFormat>(initialWork?.format ?? 'prose');
  const [status, setStatus] = useState<WritingStatus>(initialWork?.status ?? 'draft');
  const [tagsText, setTagsText] = useState(initialWork?.tags.join(', ') ?? '');
  const summaryHistory = usePromptHistory(initialWork?.summary ?? '');
  const stylePromptHistory = usePromptHistory(initialWork?.stylePrompt ?? '');
  const summary = summaryHistory.value;
  const stylePrompt = stylePromptHistory.value;
  const [pinned, setPinned] = useState(initialWork?.pinned ?? false);
  const [busy, setBusy] = useState(false);

  const [fieldAi, setFieldAi] = useState<FieldAiState | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEnvironmentWork(Boolean(fieldAi?.loading));

  const engineReady = llm ? isWritingEngineReady(llm.status, llm.modelFamily) : false;
  const previewTags = normalizeTagsInput(tagsText);
  const showDowngradeHint =
    mode === 'edit' &&
    initialWork?.kind === 'book' &&
    kind === 'article' &&
    initialWork.chapterCount > 1;
  // 改成劇本不會動到已寫好的內容，提醒使用者可以逐章轉換
  const showConvertHint =
    mode === 'edit' &&
    isScriptFormat(format) &&
    !isScriptFormat(initialWork?.format) &&
    (initialWork?.totalWords ?? 0) > 0;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        abortRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const stopFieldAi = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setFieldAi((cur) => (cur ? { ...cur, loading: false } : null));
  };

  const generateField = async (field: 'summary' | 'stylePrompt') => {
    if (!llm) return;
    if (!engineReady) {
      toast.warning(t('writing.aiEngineNeedStart'));
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setFieldAi({ field, text: '', loading: true, error: null });
    try {
      const system = [
        '你是「Gufo Studio 文本創作工作台」的專業編輯，協助作者撰寫精準的作品簡介與寫作風格設定。',
        '一律使用繁體中文（台灣），只輸出請求的欄位文字，不加前言或引號。',
        projectInstructions.trim() ? `【專案指示】\n${projectInstructions.trim()}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const prompt = buildWorkFieldPrompt(field, {
        title: title.trim(),
        kind,
        format,
        tags: previewTags,
        summary,
        stylePrompt,
      });

      const result = await streamWritingLlm({
        llm,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
        signal: controller.signal,
        onDelta: ({ content }) => {
          if (!controller.signal.aborted) {
            setFieldAi({ field, text: content, loading: true, error: null });
          }
        },
      });
      if (!controller.signal.aborted) {
        setFieldAi({ field, text: result.content.trim(), loading: false, error: null });
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) {
        setFieldAi((cur) => (cur ? { ...cur, loading: false } : null));
      } else {
        setFieldAi({ field, text: '', loading: false, error: String(err) });
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const applyFieldAi = () => {
    if (!fieldAi || !fieldAi.text.trim()) return;
    const clean = fieldAi.text.trim();
    if (fieldAi.field === 'summary') summaryHistory.commit(clean);
    else stylePromptHistory.commit(clean);
    setFieldAi(null);
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || busy) return;
    abortRef.current?.abort();
    setBusy(true);
    try {
      await onSubmit({
        title: title.trim(),
        kind,
        format,
        status,
        tags: previewTags,
        summary: summary.trim(),
        stylePrompt: stylePrompt.trim(),
        pinned,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const renderFieldPreview = (field: 'summary' | 'stylePrompt') => {
    if (!fieldAi || fieldAi.field !== field) return null;
    return (
      <div className="writing-inline-ai-card">
        <div className="writing-inline-ai-head">
          <Sparkles size={12} className="writing-ai-icon" />
          <span>{fieldAi.loading ? t('writing.aiFieldGenerating') : t('writing.aiPreviewDraft')}</span>
          <div className="writing-inline-ai-actions">
            {fieldAi.loading ? (
              <button type="button" className="writing-apply-btn" onClick={stopFieldAi}>
                <Square size={10} />
                <span>{t('writing.aiStop')}</span>
              </button>
            ) : (
              <>
                {!fieldAi.error && fieldAi.text.trim() && (
                  <button
                    type="button"
                    className="writing-apply-btn is-primary"
                    onClick={applyFieldAi}
                  >
                    <Check size={11} />
                    <span>{t('writing.aiApply')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="writing-apply-btn"
                  onClick={() => void generateField(field)}
                >
                  <RotateCcw size={11} />
                  <span>{t('writing.aiRetry')}</span>
                </button>
                <button
                  type="button"
                  className="writing-apply-btn"
                  onClick={() => setFieldAi(null)}
                >
                  <X size={11} />
                  <span>{t('writing.aiDiscard')}</span>
                </button>
              </>
            )}
          </div>
        </div>
        {fieldAi.error ? (
          <div className="writing-inline-ai-error">
            {t('writing.aiFailed', { error: fieldAi.error })}
          </div>
        ) : fieldAi.loading && !fieldAi.text ? (
          <div className="writing-inline-ai-loading">
            <Loader2 size={12} className="spin-icon" />
            <span>{t('writing.aiGenerating')}</span>
          </div>
        ) : (
          <textarea
            className="form-input writing-inline-ai-textarea"
            rows={3}
            value={fieldAi.text}
            readOnly={fieldAi.loading}
            onChange={(e) => setFieldAi((cur) => (cur ? { ...cur, text: e.target.value } : null))}
          />
        )}
      </div>
    );
  };

  return (
    <div className="confirm-modal-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="writing-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t(mode === 'create' ? 'writing.newWork' : 'writing.editWork')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="writing-modal-header">
          <div className="writing-modal-title-row">
            {kind === 'book' ? <BookOpen size={16} /> : <FileText size={16} />}
            <h3>{t(mode === 'create' ? 'writing.newWork' : 'writing.editWork')}</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            disabled={busy}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <form className="writing-modal-body" onSubmit={(e) => void handleSubmit(e)}>
          <label className="project-field">
            <span>{t('writing.workTitleLabel')}</span>
            <input
              type="text"
              className="form-input"
              autoFocus
              maxLength={120}
              value={title}
              placeholder={t('writing.workTitlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault();
              }}
            />
          </label>

          <div className="project-field">
            <span>{t('writing.workKindLabel')}</span>
            <div className="writing-kind-grid" role="radiogroup" aria-label={t('writing.workKindLabel')}>
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'book'}
                className={`writing-kind-option ${kind === 'book' ? 'active' : ''}`}
                onClick={() => setKind('book')}
              >
                <BookOpen size={15} />
                <div>
                  <div className="writing-kind-name">{t('writing.kindBook')}</div>
                  <div className="writing-kind-desc">{t('writing.workKindBookDesc')}</div>
                </div>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={kind === 'article'}
                className={`writing-kind-option ${kind === 'article' ? 'active' : ''}`}
                onClick={() => setKind('article')}
              >
                <FileText size={15} />
                <div>
                  <div className="writing-kind-name">{t('writing.kindArticle')}</div>
                  <div className="writing-kind-desc">{t('writing.workKindArticleDesc')}</div>
                </div>
              </button>
            </div>
            {showDowngradeHint && (
              <p className="writing-inline-hint">
                {t('writing.workKindDowngradeHint', { count: initialWork.chapterCount })}
              </p>
            )}
          </div>

          <div className="project-field">
            <span>{t('writing.workFormatLabel')}</span>
            <div
              className="writing-kind-grid is-format"
              role="radiogroup"
              aria-label={t('writing.workFormatLabel')}
            >
              {WRITING_FORMATS.map((item) => {
                const Icon = FORMAT_ICONS[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={format === item.id}
                    className={`writing-kind-option ${format === item.id ? 'active' : ''}`}
                    onClick={() => setFormat(item.id)}
                  >
                    <Icon size={15} />
                    <div>
                      <div className="writing-kind-name">{t(item.nameKey)}</div>
                      <div className="writing-kind-desc">{t(item.descKey)}</div>
                    </div>
                  </button>
                );
              })}
            </div>
            {showConvertHint && (
              <p className="writing-inline-hint">{t('writing.workFormatConvertHint')}</p>
            )}
          </div>

          <div className="writing-form-row">
            <label className="project-field">
              <span>{t('writing.workStatusLabel')}</span>
              <select
                className="form-input"
                value={status}
                onChange={(e) => setStatus(e.target.value as WritingStatus)}
              >
                {WRITING_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(WRITING_STATUS_KEYS[s])}
                  </option>
                ))}
              </select>
            </label>

            <label className="project-field">
              <span>{t('writing.workTagsLabel')}</span>
              <input
                type="text"
                className="form-input"
                value={tagsText}
                placeholder={t('writing.workTagsPlaceholder')}
                onChange={(e) => setTagsText(e.target.value)}
              />
            </label>
          </div>

          {previewTags.length > 0 && (
            <div className="writing-tag-list">
              {previewTags.map((tag) => (
                <span key={tag} className="writing-tag-chip">
                  #{tag}
                </span>
              ))}
            </div>
          )}

          <div className="project-field">
            <div className="writing-style-label-row">
              <span>{t('writing.workSummaryLabel')}</span>
              <div className="writing-style-presets">
                <PromptHistoryButtons
                  canUndo={summaryHistory.canUndo}
                  canRedo={summaryHistory.canRedo}
                  disabled={Boolean(fieldAi?.loading)}
                  onUndo={summaryHistory.undo}
                  onRedo={summaryHistory.redo}
                  undoLabel={t('promptHistory.undoSummary')}
                  redoLabel={t('promptHistory.redoSummary')}
                />
                {llm && (
                  <button
                    type="button"
                    className="writing-ai-mini-btn"
                    disabled={!engineReady || fieldAi?.loading}
                    title={engineReady ? t('writing.aiFieldSummaryBtn') : t('writing.aiEngineNeedStart')}
                    onClick={() => void generateField('summary')}
                  >
                    <Sparkles size={11} />
                    <span>{t('writing.aiFieldSummaryBtn')}</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              className="form-input writing-summary-input"
              rows={2}
              aria-label={t('writing.workSummaryLabel')}
              value={summary}
              placeholder={t('writing.workSummaryPlaceholder')}
              onChange={(e) => summaryHistory.update(e.target.value)}
              onKeyDown={(e) => summaryHistory.handleKeyDown(e, Boolean(fieldAi?.loading))}
              onBlur={summaryHistory.seal}
            />
            {renderFieldPreview('summary')}
          </div>

          <div className="project-field">
            <div className="writing-style-label-row">
              <span>{t('writing.stylePromptLabel')}</span>
              <div className="writing-style-presets">
                <PromptHistoryButtons
                  canUndo={stylePromptHistory.canUndo}
                  canRedo={stylePromptHistory.canRedo}
                  disabled={Boolean(fieldAi?.loading)}
                  onUndo={stylePromptHistory.undo}
                  onRedo={stylePromptHistory.redo}
                  undoLabel={t('promptHistory.undoStylePrompt')}
                  redoLabel={t('promptHistory.redoStylePrompt')}
                />
                {getStylePresets(format).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="writing-preset-chip"
                    onClick={() => stylePromptHistory.commit(preset.prompt)}
                  >
                    {preset.label}
                  </button>
                ))}
                {llm && (
                  <button
                    type="button"
                    className="writing-ai-mini-btn"
                    disabled={!engineReady || fieldAi?.loading}
                    title={engineReady ? t('writing.aiFieldStyleBtn') : t('writing.aiEngineNeedStart')}
                    onClick={() => void generateField('stylePrompt')}
                  >
                    <Sparkles size={11} />
                    <span>{t('writing.aiFieldStyleBtn')}</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              className="form-input writing-summary-input"
              rows={3}
              aria-label={t('writing.stylePromptLabel')}
              value={stylePrompt}
              placeholder={t(
                isScriptFormat(format)
                  ? 'writing.stylePromptScriptPlaceholder'
                  : 'writing.stylePromptPlaceholder',
              )}
              onChange={(e) => stylePromptHistory.update(e.target.value)}
              onKeyDown={(e) => stylePromptHistory.handleKeyDown(e, Boolean(fieldAi?.loading))}
              onBlur={stylePromptHistory.seal}
            />
            {renderFieldPreview('stylePrompt')}
            <span className="writing-field-hint">{t('writing.stylePromptHint')}</span>
          </div>

          {mode === 'edit' && (
            <label className="project-checkbox">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              <span>{t('writing.workPinnedLabel')}</span>
            </label>
          )}

          <div className="writing-modal-footer">
            <div>
              {mode === 'edit' && onDelete && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy}
                  onClick={() => void onDelete()}
                >
                  <Trash2 size={14} />
                  <span>{t('writing.workDelete')}</span>
                </button>
              )}
            </div>
            <div className="writing-modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy}
                onClick={onClose}
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !title.trim()}
              >
                {t(mode === 'create' ? 'writing.workCreate' : 'writing.workSave')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
