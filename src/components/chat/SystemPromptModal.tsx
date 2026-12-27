import React, { useEffect, useState } from 'react';
import { BookmarkPlus, FileText, Trash2, X } from 'lucide-react';
import { PromptTemplate } from '../../types';
import { BUILTIN_PROMPT_TEMPLATES, estimateTextTokens } from '../../utils/chatHelpers';
import { useT } from '../../utils/useI18n';
import { usePromptHistory } from '../../utils/usePromptHistory';
import { PromptHistoryButtons } from '../PromptHistoryButtons';

interface SystemPromptModalProps {
  currentPrompt: string;
  customTemplates: PromptTemplate[];
  onApply: (prompt: string) => void;
  onSaveCustomTemplate: (name: string, description: string, content: string) => Promise<void>;
  onDeleteCustomTemplate: (id: string) => Promise<void>;
  onClose: () => void;
}

export const SystemPromptModal: React.FC<SystemPromptModalProps> = ({
  currentPrompt,
  customTemplates,
  onApply,
  onSaveCustomTemplate,
  onDeleteCustomTemplate,
  onClose,
}) => {
  const { t } = useT();
  const draftPromptHistory = usePromptHistory(currentPrompt);
  const draftPrompt = draftPromptHistory.value;
  const [showSaveForm, setShowSaveForm] = useState(false);
  const [tplName, setTplName] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSaveTemplate = async () => {
    if (!tplName.trim() || !draftPrompt.trim()) return;
    setSavingTpl(true);
    try {
      await onSaveCustomTemplate(tplName.trim(), tplDesc.trim(), draftPrompt.trim());
      setTplName('');
      setTplDesc('');
      setShowSaveForm(false);
    } finally {
      setSavingTpl(false);
    }
  };

  const estimatedTokens = estimateTextTokens(draftPrompt);

  return (
    <div className="confirm-modal-backdrop" onClick={onClose}>
      <div
        className="prompt-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('promptModal.aria')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="prompt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileText size={16} color="var(--text-cyan)" />
            <h3>{t('promptModal.title')}</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="prompt-modal-body">
          <div className="prompt-library-pane">
            <div className="prompt-pane-section-title">{t('promptModal.builtinTitle')}</div>
            <div className="prompt-template-list">
              {BUILTIN_PROMPT_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className={`prompt-template-card ${
                    draftPrompt.trim() === tpl.content.trim() ? 'selected' : ''
                  }`}
                  onClick={() => draftPromptHistory.commit(tpl.content)}
                >
                  <div className="prompt-template-name">{tpl.name}</div>
                  <div className="prompt-template-desc">{tpl.description}</div>
                </button>
              ))}
            </div>

            <div className="prompt-pane-section-title" style={{ marginTop: 14 }}>
              {t('promptModal.customTitle', { count: customTemplates.length })}
            </div>
            {customTemplates.length === 0 ? (
              <div className="prompt-template-empty">
                {t('promptModal.emptyCustom')}
              </div>
            ) : (
              <div className="prompt-template-list">
                {customTemplates.map((tpl) => (
                  <div
                    key={tpl.id}
                    className={`prompt-template-card ${
                      draftPrompt.trim() === tpl.content.trim() ? 'selected' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="prompt-template-pick"
                      onClick={() => draftPromptHistory.commit(tpl.content)}
                    >
                      <div className="prompt-template-name">{tpl.name}</div>
                      {tpl.description && (
                        <div className="prompt-template-desc">{tpl.description}</div>
                      )}
                    </button>
                    <button
                      type="button"
                      className="chat-session-action-btn danger"
                      onClick={() => void onDeleteCustomTemplate(tpl.id)}
                      title={t('promptModal.deleteTemplate')}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="prompt-editor-pane">
            <div className="prompt-editor-meta">
              <span>{t('promptModal.editorHint')}</span>
              <span className="prompt-editor-meta-right">
                <PromptHistoryButtons
                  canUndo={draftPromptHistory.canUndo}
                  canRedo={draftPromptHistory.canRedo}
                  onUndo={draftPromptHistory.undo}
                  onRedo={draftPromptHistory.redo}
                  undoLabel={t('promptHistory.undoSystem')}
                  redoLabel={t('promptHistory.redoSystem')}
                />
                <span className="prompt-token-count">
                  {t('promptModal.tokenEstimate', { count: estimatedTokens })}
                </span>
              </span>
            </div>

            <textarea
              className="form-input prompt-editor-textarea"
              placeholder={t('promptModal.placeholder')}
              value={draftPrompt}
              onChange={(e) => draftPromptHistory.update(e.target.value)}
              onKeyDown={(e) => draftPromptHistory.handleKeyDown(e)}
              onBlur={draftPromptHistory.seal}
            />

            {showSaveForm && (
              <div className="prompt-save-box">
                <input
                  type="text"
                  className="form-input"
                  placeholder={t('promptModal.tplNamePlaceholder')}
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder={t('promptModal.tplDescPlaceholder')}
                  value={tplDesc}
                  onChange={(e) => setTplDesc(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setShowSaveForm(false)}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-emerald"
                    disabled={savingTpl || !tplName.trim() || !draftPrompt.trim()}
                    onClick={() => void handleSaveTemplate()}
                  >
                    {t('promptModal.saveTemplateConfirm')}
                  </button>
                </div>
              </div>
            )}

            <div className="prompt-modal-footer">
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={!draftPrompt.trim()}
                  onClick={() => setShowSaveForm((v) => !v)}
                >
                  <BookmarkPlus size={14} />
                  <span>{t('promptModal.saveAsTemplate')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    onApply('');
                    onClose();
                  }}
                >
                  {t('promptModal.clearDisable')}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    onApply(draftPrompt);
                    onClose();
                  }}
                >
                  {t('promptModal.apply')}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
