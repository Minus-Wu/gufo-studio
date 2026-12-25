import React, { useEffect, useState } from 'react';
import { BookOpen, FileText, Trash2, X } from 'lucide-react';
import { WritingStatus, WritingWorkKind, WritingWorkSummary } from '../../types';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { WRITING_STYLE_PRESETS } from '../../utils/writingAi';
import {
  normalizeTagsInput,
  WRITING_STATUS_KEYS,
  WRITING_STATUSES,
} from '../../utils/writingHelpers';

export interface WorkFormValues {
  title: string;
  kind: WritingWorkKind;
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
  onSubmit: (values: WorkFormValues) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}

export const WorkFormModal: React.FC<WorkFormModalProps> = ({
  mode,
  initialWork,
  initialKind = 'book',
  onSubmit,
  onDelete,
  onClose,
}) => {
  const { t } = useT();
  const [title, setTitle] = useState(initialWork?.title ?? '');
  const [kind, setKind] = useState<WritingWorkKind>(initialWork?.kind ?? initialKind);
  const [status, setStatus] = useState<WritingStatus>(initialWork?.status ?? 'draft');
  const [tagsText, setTagsText] = useState(initialWork?.tags.join(', ') ?? '');
  const [summary, setSummary] = useState(initialWork?.summary ?? '');
  const [stylePrompt, setStylePrompt] = useState(initialWork?.stylePrompt ?? '');
  const [pinned, setPinned] = useState(initialWork?.pinned ?? false);
  const [busy, setBusy] = useState(false);

  const previewTags = normalizeTagsInput(tagsText);
  const showDowngradeHint =
    mode === 'edit' &&
    initialWork?.kind === 'book' &&
    kind === 'article' &&
    initialWork.chapterCount > 1;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      await onSubmit({
        title: title.trim(),
        kind,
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

          <label className="project-field">
            <span>{t('writing.workSummaryLabel')}</span>
            <textarea
              className="form-input writing-summary-input"
              rows={2}
              value={summary}
              placeholder={t('writing.workSummaryPlaceholder')}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>

          <div className="project-field">
            <div className="writing-style-label-row">
              <span>{t('writing.stylePromptLabel')}</span>
              <div className="writing-style-presets">
                {WRITING_STYLE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="writing-preset-chip"
                    onClick={() => setStylePrompt(preset.prompt)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              className="form-input writing-summary-input"
              rows={3}
              aria-label={t('writing.stylePromptLabel')}
              value={stylePrompt}
              placeholder={t('writing.stylePromptPlaceholder')}
              onChange={(e) => setStylePrompt(e.target.value)}
            />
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
