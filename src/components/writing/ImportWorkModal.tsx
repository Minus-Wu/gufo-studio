import React, { useEffect, useMemo, useState } from 'react';
import { FileText, Upload, X } from 'lucide-react';
import { WritingImportedFile } from '../../types';
import { useT } from '../../utils/useI18n';
import { computeTextStats, parseMarkdownToChapters } from '../../utils/writingHelpers';

export type WritingImportMode = 'article' | 'book' | 'append';

interface ImportWorkModalProps {
  files: WritingImportedFile[];
  activeWorkTitle?: string | null;
  onConfirm: (mode: WritingImportMode, files: WritingImportedFile[]) => Promise<void>;
  onClose: () => void;
}

export const ImportWorkModal: React.FC<ImportWorkModalProps> = ({
  files,
  activeWorkTitle,
  onConfirm,
  onClose,
}) => {
  const { t } = useT();
  const [mode, setMode] = useState<WritingImportMode>('book');
  const [busy, setBusy] = useState(false);

  const previews = useMemo(
    () =>
      files.map((file) => {
        const chapters =
          mode === 'book'
            ? parseMarkdownToChapters(file.content, file.stem)
            : [{ title: file.stem, content: file.content }];
        const stats = computeTextStats(file.content);
        return { filename: file.filename, chapters: chapters.length, words: stats.words };
      }),
    [files, mode],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const handleConfirm = async () => {
    if (busy || files.length === 0) return;
    setBusy(true);
    try {
      await onConfirm(mode, files);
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
        aria-label={t('writing.importTitle')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="writing-modal-header">
          <div className="writing-modal-title-row">
            <Upload size={16} />
            <h3>{t('writing.importTitle')}</h3>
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
          <div className="project-field">
            <span>{t('writing.importModeLabel')}</span>
            <label className="project-checkbox">
              <input
                type="radio"
                name="import-mode"
                checked={mode === 'book'}
                onChange={() => setMode('book')}
              />
              <span>{t('writing.importModeBook')}</span>
            </label>
            <label className="project-checkbox">
              <input
                type="radio"
                name="import-mode"
                checked={mode === 'article'}
                onChange={() => setMode('article')}
              />
              <span>{t('writing.importModeArticle')}</span>
            </label>
            {activeWorkTitle && (
              <label className="project-checkbox">
                <input
                  type="radio"
                  name="import-mode"
                  checked={mode === 'append'}
                  onChange={() => setMode('append')}
                />
                <span>{t('writing.importModeAppend', { title: activeWorkTitle })}</span>
              </label>
            )}
          </div>

          <div className="writing-import-list">
            {previews.map((item) => (
              <div key={item.filename} className="writing-import-row">
                <FileText size={14} />
                <span className="writing-import-name">{item.filename}</span>
                <span className="writing-import-meta">
                  {t('writing.importPreviewMeta', {
                    chapters: item.chapters,
                    words: item.words,
                  })}
                </span>
              </div>
            ))}
          </div>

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
                onClick={() => void handleConfirm()}
              >
                <Upload size={14} />
                <span>{t('writing.importConfirm', { count: files.length })}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
