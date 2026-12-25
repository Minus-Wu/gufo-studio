import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Download, X } from 'lucide-react';
import { WritingChapter, WritingWorkDetail } from '../../types';
import { useT } from '../../utils/useI18n';
import {
  formatChapterExport,
  formatWorkExport,
  sumWorkStats,
} from '../../utils/writingHelpers';
import { useToast } from '../ToastProvider';

interface ExportWorkModalProps {
  detail: WritingWorkDetail;
  activeChapter: WritingChapter | null;
  onClose: () => void;
}

export const ExportWorkModal: React.FC<ExportWorkModalProps> = ({
  detail,
  activeChapter,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const isArticle = detail.work.kind === 'article';
  const [scope, setScope] = useState<'chapter' | 'work'>(isArticle ? 'work' : 'work');
  const [format, setFormat] = useState<'md' | 'txt'>('md');
  const [includeOverview, setIncludeOverview] = useState(true);
  const [includeLore, setIncludeLore] = useState(detail.lore.length > 0 && !isArticle);
  const [busy, setBusy] = useState(false);

  const totalStats = sumWorkStats(detail.chapters);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const handleExport = async () => {
    setBusy(true);
    try {
      const useChapter = scope === 'chapter' && activeChapter && !isArticle;
      const content = useChapter
        ? formatChapterExport(detail.work.title, activeChapter, format, false)
        : formatWorkExport(detail, format, { includeOverview, includeLore });
      const suggestedName = useChapter
        ? `${detail.work.title}-${activeChapter.title}`
        : detail.work.title;

      const savedPath = await invoke<string | null>('writing_export_file', {
        suggestedName,
        format,
        content,
      });
      if (savedPath) {
        toast.success(t('writing.exportSuccessToast', { path: savedPath }));
        onClose();
      }
    } catch (err: unknown) {
      toast.error(t('writing.exportFailedToast', { error: String(err) }));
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
        aria-label={t('writing.exportTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="writing-modal-header">
          <div className="writing-modal-title-row">
            <Download size={16} />
            <h3>{t('writing.exportTitle')}</h3>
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

        <div className="writing-modal-body">
          {!isArticle && activeChapter && (
            <div className="project-field">
              <span>{t('writing.exportScopeLabel')}</span>
              <label className="project-checkbox">
                <input
                  type="radio"
                  name="export-scope"
                  checked={scope === 'chapter'}
                  onChange={() => setScope('chapter')}
                />
                <span>{t('writing.exportScopeChapter', { title: activeChapter.title })}</span>
              </label>
              <label className="project-checkbox">
                <input
                  type="radio"
                  name="export-scope"
                  checked={scope === 'work'}
                  onChange={() => setScope('work')}
                />
                <span>
                  {t('writing.exportScopeWork', {
                    chapters: detail.chapters.length,
                    words: totalStats.words,
                  })}
                </span>
              </label>
            </div>
          )}

          {isArticle && (
            <div className="writing-inline-hint">
              {t('writing.exportScopeArticle', { title: detail.work.title })}
            </div>
          )}

          <div className="project-field">
            <span>{t('writing.exportFormatLabel')}</span>
            <div className="writing-segmented">
              <button
                type="button"
                className={format === 'md' ? 'active' : ''}
                aria-pressed={format === 'md'}
                onClick={() => setFormat('md')}
              >
                {t('writing.exportFormatMd')}
              </button>
              <button
                type="button"
                className={format === 'txt' ? 'active' : ''}
                aria-pressed={format === 'txt'}
                onClick={() => setFormat('txt')}
              >
                {t('writing.exportFormatTxt')}
              </button>
            </div>
          </div>

          {scope === 'work' && (
            <div className="project-field">
              <label className="project-checkbox">
                <input
                  type="checkbox"
                  checked={includeOverview}
                  onChange={(e) => setIncludeOverview(e.target.checked)}
                />
                <span>{t('writing.exportIncludeOverview')}</span>
              </label>
              {detail.lore.length > 0 && (
                <label className="project-checkbox">
                  <input
                    type="checkbox"
                    checked={includeLore}
                    onChange={(e) => setIncludeLore(e.target.checked)}
                  />
                  <span>{t('writing.exportIncludeLore', { count: detail.lore.length })}</span>
                </label>
              )}
            </div>
          )}

          <div className="writing-modal-footer">
            <span />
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
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void handleExport()}
              >
                <Download size={14} />
                <span>{t('writing.exportConfirm')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
