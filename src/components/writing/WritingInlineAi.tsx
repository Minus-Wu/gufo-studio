import React, { useState } from 'react';
import { Check, Loader2, RotateCcw, Sparkles, Square, X } from 'lucide-react';
import { useT } from '../../utils/useI18n';
import { WritingDiffPreview } from './WritingDiffPreview';

export interface InlineAiActionButton {
  label: string;
  primary?: boolean;
  onClick: () => void;
}

interface WritingInlinePreviewCardProps {
  title: string;
  text: string;
  /** 若提供且非空白，可切換檢視差異（預設顯示 Diff） */
  diffBefore?: string;
  loading: boolean;
  error: string | null;
  onChangeText: (value: string) => void;
  onStop: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  actions: InlineAiActionButton[];
}

export const WritingInlinePreviewCard: React.FC<WritingInlinePreviewCardProps> = ({
  title,
  text,
  diffBefore,
  loading,
  error,
  onChangeText,
  onStop,
  onRetry,
  onDiscard,
  actions,
}) => {
  const { t } = useT();
  const hasDiff = Boolean(diffBefore && diffBefore.trim().length > 0);
  const [viewMode, setViewMode] = useState<'diff' | 'edit'>(hasDiff ? 'diff' : 'edit');
  const showDiff = hasDiff && viewMode === 'diff';

  return (
    <div className="writing-inline-ai-card" role="region" aria-label={title}>
      <div className="writing-inline-ai-head">
        <div className="writing-inline-ai-title">
          {loading ? (
            <Loader2 size={12} className="spin-icon writing-ai-icon" />
          ) : (
            <Sparkles size={12} className="writing-ai-icon" />
          )}
          <span>{loading ? t('writing.aiGenerating') : title}</span>
        </div>

        <div className="writing-inline-ai-actions">
          {hasDiff && !loading && !error && (
            <button
              type="button"
              className="writing-link-btn"
              onClick={() => setViewMode((m) => (m === 'diff' ? 'edit' : 'diff'))}
            >
              {t(viewMode === 'diff' ? 'writing.aiPreviewEdit' : 'writing.aiPreviewDiff')}
            </button>
          )}
          {loading ? (
            <button type="button" className="writing-apply-btn" onClick={onStop}>
              <Square size={10} />
              <span>{t('writing.aiStop')}</span>
            </button>
          ) : (
            <>
              {!error &&
                text.trim().length > 0 &&
                actions.map((act) => (
                  <button
                    key={act.label}
                    type="button"
                    className={`writing-apply-btn ${act.primary ? 'is-primary' : ''}`}
                    onClick={act.onClick}
                  >
                    <Check size={11} />
                    <span>{act.label}</span>
                  </button>
                ))}
              <button type="button" className="writing-apply-btn" onClick={onRetry}>
                <RotateCcw size={11} />
                <span>{t('writing.aiRetry')}</span>
              </button>
              <button type="button" className="writing-apply-btn" onClick={onDiscard}>
                <X size={11} />
                <span>{t('writing.aiDiscard')}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {error ? (
        <div className="writing-inline-ai-error">
          {t('writing.aiFailed', { error })}
        </div>
      ) : loading && !text ? (
        <div className="writing-inline-ai-loading">
          <Loader2 size={12} className="spin-icon" />
          <span>{t('writing.aiGenerating')}</span>
        </div>
      ) : showDiff && diffBefore ? (
        <WritingDiffPreview before={diffBefore} after={text} label={title} />
      ) : (
        <textarea
          className="form-input writing-inline-ai-textarea"
          rows={Math.min(10, Math.max(3, text.split('\n').length + 1))}
          value={text}
          readOnly={loading}
          aria-label={title}
          onChange={(e) => onChangeText(e.target.value)}
        />
      )}
    </div>
  );
};
