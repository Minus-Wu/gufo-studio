import React, { useEffect, useState } from 'react';
import { BookmarkPlus, FileText, Trash2, X } from 'lucide-react';
import { PromptTemplate } from '../../types';
import { BUILTIN_PROMPT_TEMPLATES, estimateTextTokens } from '../../utils/chatHelpers';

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
  const [draftPrompt, setDraftPrompt] = useState(currentPrompt);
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
        aria-label="系統提示詞與範本庫"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="prompt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FileText size={16} color="var(--accent-cyan)" />
            <h3>系統提示詞 (System Prompt) 與範本庫</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            onClick={onClose}
            aria-label="關閉"
          >
            <X size={16} />
          </button>
        </div>

        <div className="prompt-modal-body">
          <div className="prompt-library-pane">
            <div className="prompt-pane-section-title">內建預設範本</div>
            <div className="prompt-template-list">
              {BUILTIN_PROMPT_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className={`prompt-template-card ${
                    draftPrompt.trim() === tpl.content.trim() ? 'selected' : ''
                  }`}
                  onClick={() => setDraftPrompt(tpl.content)}
                >
                  <div className="prompt-template-name">{tpl.name}</div>
                  <div className="prompt-template-desc">{tpl.description}</div>
                </button>
              ))}
            </div>

            <div className="prompt-pane-section-title" style={{ marginTop: 14 }}>
              自訂範本 ({customTemplates.length})
            </div>
            {customTemplates.length === 0 ? (
              <div className="prompt-template-empty">
                尚未儲存自訂範本，可在右側編輯後點擊「另存為範本」。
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
                      onClick={() => setDraftPrompt(tpl.content)}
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
                      title="刪除自訂範本"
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
              <span>編輯目前對話的 System Prompt（將在每輪推論注入對話開頭）</span>
              <span className="prompt-token-count">約 {estimatedTokens} tokens</span>
            </div>

            <textarea
              className="form-input prompt-editor-textarea"
              placeholder="輸入系統指示，例如：你是一位嚴謹的 Rust 架構師，回答一律使用繁體中文..."
              value={draftPrompt}
              onChange={(e) => setDraftPrompt(e.target.value)}
            />

            {showSaveForm && (
              <div className="prompt-save-box">
                <input
                  type="text"
                  className="form-input"
                  placeholder="範本名稱（必填）"
                  value={tplName}
                  onChange={(e) => setTplName(e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="簡短說明（選填）"
                  value={tplDesc}
                  onChange={(e) => setTplDesc(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setShowSaveForm(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-emerald"
                    disabled={savingTpl || !tplName.trim() || !draftPrompt.trim()}
                    onClick={() => void handleSaveTemplate()}
                  >
                    確認儲存範本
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
                  <span>另存為範本</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    onApply('');
                    onClose();
                  }}
                >
                  清除並停用
                </button>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    onApply(draftPrompt);
                    onClose();
                  }}
                >
                  套用至目前對話
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
