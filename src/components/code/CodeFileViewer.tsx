import React, { useMemo, useState } from 'react';
import hljs from 'highlight.js/lib/common';
import {
  Code2,
  Eye,
  GitCompare,
  MessageSquarePlus,
  Pencil,
  Save,
  Undo2,
} from 'lucide-react';
import {
  buildSandboxSrcDoc,
  detectLanguageFromPath,
  isPreviewablePath,
} from '../../utils/codeArtifacts';
import { useT } from '../../utils/useI18n';
import { CodeDiffView } from './CodeDiffView';

interface CodeFileViewerProps {
  path: string;
  content: string;
  draft: string;
  isDirty: boolean;
  isSaving: boolean;
  totalLines: number;
  truncated: boolean;
  diffPreview: { diff: string; addedLines: number; removedLines: number } | null;
  onDraftChange: (next: string) => void;
  onSave: () => void;
  onDiscard: () => void;
  onRequestDiff: () => void;
  onCloseDiff: () => void;
  onSendToChat: () => void;
}

/** 程式碼檢視與編輯器：支援語法高亮、行號、Ctrl+S 存檔、Diff 預覽與 HTML/SVG 沙箱預覽。 */
export const CodeFileViewer: React.FC<CodeFileViewerProps> = ({
  path,
  content,
  draft,
  isDirty,
  isSaving,
  totalLines,
  truncated,
  diffPreview,
  onDraftChange,
  onSave,
  onDiscard,
  onRequestDiff,
  onCloseDiff,
  onSendToChat,
}) => {
  const { t } = useT();
  const [mode, setMode] = useState<'view' | 'edit' | 'preview'>('view');
  const language = useMemo(() => detectLanguageFromPath(path), [path]);
  const canPreview = isPreviewablePath(path);

  const lines = useMemo(() => content.split('\n'), [content]);

  const highlightedLines = useMemo(() => {
    if (!language || !hljs.getLanguage(language)) return null;
    try {
      const html = hljs.highlight(content, { language, ignoreIllegals: true }).value;
      return html.split('\n');
    } catch {
      return null;
    }
  }, [content, language]);

  const sandboxDoc = useMemo(() => {
    if (mode !== 'preview' || !canPreview) return '';
    const ext = path.slice(path.lastIndexOf('.') + 1);
    return buildSandboxSrcDoc(ext, isDirty ? draft : content);
  }, [canPreview, content, draft, isDirty, mode, path]);

  return (
    <div className="code-viewer-panel">
      <div className="code-viewer-toolbar">
        <div className="code-viewer-title">
          <Code2 size={14} color="var(--text-cyan)" />
          <span className="code-viewer-path" title={path}>
            {path}
          </span>
          {isDirty && <span className="code-dirty-badge">{t('code.unsaved')}</span>}
          <span className="code-line-meta">
            {t('code.linesCount', { count: totalLines })}
            {truncated ? ` · ${t('code.truncatedHint')}` : ''}
          </span>
        </div>

        <div className="code-viewer-actions">
          <button
            type="button"
            className={`btn-secondary-sm ${mode === 'view' && !diffPreview ? 'active' : ''}`}
            onClick={() => {
              onCloseDiff();
              setMode('view');
            }}
          >
            <Code2 size={12} />
            <span>{t('code.modeView')}</span>
          </button>

          <button
            type="button"
            className={`btn-secondary-sm ${mode === 'edit' && !diffPreview ? 'active' : ''}`}
            disabled={truncated}
            title={truncated ? t('code.truncatedEditBlocked') : t('code.modeEdit')}
            onClick={() => {
              onCloseDiff();
              setMode('edit');
            }}
          >
            <Pencil size={12} />
            <span>{t('code.modeEdit')}</span>
          </button>

          {canPreview && (
            <button
              type="button"
              className={`btn-secondary-sm ${mode === 'preview' && !diffPreview ? 'active' : ''}`}
              onClick={() => {
                onCloseDiff();
                setMode('preview');
              }}
            >
              <Eye size={12} />
              <span>{t('markdown.preview')}</span>
            </button>
          )}

          {isDirty && (
            <>
              <button
                type="button"
                className={`btn-secondary-sm ${diffPreview ? 'active' : ''}`}
                onClick={diffPreview ? onCloseDiff : onRequestDiff}
              >
                <GitCompare size={12} />
                <span>{t('code.viewDiff')}</span>
              </button>
              <button type="button" className="btn-secondary-sm" onClick={onDiscard}>
                <Undo2 size={12} />
                <span>{t('code.discard')}</span>
              </button>
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '4px 10px' }}
                disabled={isSaving}
                onClick={onSave}
              >
                <Save size={12} />
                <span>{isSaving ? t('code.saving') : t('code.save')}</span>
              </button>
            </>
          )}

          <button type="button" className="btn-secondary-sm" onClick={onSendToChat}>
            <MessageSquarePlus size={12} />
            <span>{t('code.sendToChat')}</span>
          </button>
        </div>
      </div>

      <div className="code-viewer-body">
        {diffPreview ? (
          <CodeDiffView
            path={path}
            diff={diffPreview.diff}
            addedLines={diffPreview.addedLines}
            removedLines={diffPreview.removedLines}
            maxHeight="100%"
          />
        ) : mode === 'edit' ? (
          <textarea
            className="code-editor-textarea selectable"
            aria-label={path}
            spellCheck={false}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                if (isDirty && !isSaving) onSave();
              }
            }}
          />
        ) : mode === 'preview' && canPreview ? (
          <div className="code-preview-frame-wrap fill">
            <iframe
              className="code-preview-iframe"
              sandbox="allow-scripts"
              title={t('markdown.previewTitle', { lang: path })}
              srcDoc={sandboxDoc}
            />
          </div>
        ) : (
          <pre className="code-viewer-pre selectable">
            {lines.map((line, idx) => (
              <div key={idx} className="code-viewer-line">
                <span className="code-line-no">{idx + 1}</span>
                {highlightedLines && highlightedLines[idx] !== undefined ? (
                  <span
                    className={`code-line-text hljs language-${language}`}
                    dangerouslySetInnerHTML={{ __html: highlightedLines[idx] || ' ' }}
                  />
                ) : (
                  <span className="code-line-text">{line || ' '}</span>
                )}
              </div>
            ))}
          </pre>
        )}
      </div>
    </div>
  );
};
