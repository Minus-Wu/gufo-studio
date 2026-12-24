import React, { useEffect, useId, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import ReactMarkdown, { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import hljs from 'highlight.js/lib/common';
import { Check, Code2, Copy, Download, Eye } from 'lucide-react';
import { copyText } from '../CopyButton';
import { openSafeExternalUrl } from '../../utils/webSearchHelpers';
import {
  buildSandboxSrcDoc,
  isPreviewableLanguage,
  suggestCodeFilename,
} from '../../utils/codeArtifacts';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { EffectiveTheme, resolveEffectiveTheme } from '../../utils/i18n';
import { useT } from '../../utils/useI18n';

function useEffectiveTheme(): EffectiveTheme {
  const themeMode = useStudioStore((s) => s.themeMode);
  const [systemPrefersLight, setSystemPrefersLight] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false
  );

  useEffect(() => {
    if (themeMode !== 'system') return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersLight(e.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [themeMode]);

  return resolveEffectiveTheme(themeMode, systemPrefersLight);
}

interface MarkdownRendererProps {
  content: string;
  isStreaming?: boolean;
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('');
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function extractCodeFromPre(children: React.ReactNode): {
  language: string;
  code: string;
} | null {
  const arr = React.Children.toArray(children);
  if (arr.length === 0) return null;
  const first = arr[0];
  if (!React.isValidElement<{ className?: string; children?: React.ReactNode }>(first)) {
    return null;
  }
  const className = first.props.className || '';
  const match = /language-([\w-]+)/i.exec(className);
  const language = match ? match[1].toLowerCase() : '';
  const code = extractNodeText(first.props.children).replace(/\n$/, '');
  return { language, code };
}

const CodeBlock: React.FC<{ language: string; code: string; isStreaming: boolean }> = ({
  language,
  code,
  isStreaming,
}) => {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const canPreview = isPreviewableLanguage(language) && !isStreaming;

  const highlightedHtml = useMemo(() => {
    if (!language || !hljs.getLanguage(language)) return null;
    try {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    } catch {
      return null;
    }
  }, [code, language]);

  const sandboxDoc = useMemo(
    () => (showPreview && canPreview ? buildSandboxSrcDoc(language, code) : ''),
    [canPreview, code, language, showPreview],
  );

  const handleCopy = async () => {
    if (await copyText(code)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleSave = async () => {
    const wsState = useWorkspaceStore.getState();
    const activeProject = wsState.projects.find((p) => p.id === wsState.activeProjectId);
    const workspaceRoot = wsState.incognito ? null : activeProject?.workspacePath?.trim() || null;
    try {
      const savedPath = await invoke<string | null>('code_save_snippet', {
        defaultFilename: suggestCodeFilename(language),
        content: code,
        workspaceRoot,
      });
      if (savedPath) {
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      }
    } catch {
      // 不在 MarkdownRenderer 內呼叫 useToast()，避免未包 ToastProvider 的測試與獨立使用場景出錯
    }
  };

  return (
    <div className="code-block-wrapper">
      <div className="code-block-header">
        <span className="code-block-lang">{language || 'text'}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {canPreview && (
            <button
              type="button"
              className="code-copy-btn"
              onClick={() => setShowPreview((v) => !v)}
              title={showPreview ? t('markdown.viewSource') : t('markdown.preview')}
            >
              {showPreview ? (
                <>
                  <Code2 size={12} />
                  <span>{t('markdown.viewSource')}</span>
                </>
              ) : (
                <>
                  <Eye size={12} />
                  <span>{t('markdown.preview')}</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="code-copy-btn"
            onClick={() => void handleSave()}
            title={t('markdown.saveSnippet')}
          >
            {saved ? (
              <>
                <Check size={12} color="var(--text-green)" />
                <span>{t('markdown.savedSnippet')}</span>
              </>
            ) : (
              <>
                <Download size={12} />
                <span>{t('markdown.saveSnippet')}</span>
              </>
            )}
          </button>
          <button
            type="button"
            className="code-copy-btn"
            onClick={() => void handleCopy()}
            title={t('markdown.copyCode')}
          >
            {copied ? (
              <>
                <Check size={12} color="var(--text-green)" />
                <span>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>
      {showPreview && canPreview ? (
        <div className="code-preview-frame-wrap">
          <iframe
            className="code-preview-iframe"
            sandbox="allow-scripts"
            title={t('markdown.previewTitle', { lang: language })}
            srcDoc={sandboxDoc}
          />
        </div>
      ) : (
        <pre className="code-block-pre">
          {highlightedHtml !== null ? (
            <code
              className={`hljs language-${language}`}
              dangerouslySetInnerHTML={{ __html: highlightedHtml }}
            />
          ) : (
            <code>{code}</code>
          )}
        </pre>
      )}
    </div>
  );
};

interface MermaidRenderResult {
  codeRendered: string;
  themeRendered: EffectiveTheme;
  svg?: string;
  error?: string;
}

const MermaidBlock: React.FC<{
  code: string;
  isStreaming: boolean;
  effectiveTheme: EffectiveTheme;
}> = ({ code, isStreaming, effectiveTheme }) => {
  const { t } = useT();
  const rawId = useId();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [result, setResult] = useState<MermaidRenderResult | null>(null);

  useEffect(() => {
    if (isStreaming || !code.trim()) return;
    let cancelled = false;

    import('mermaid')
      .then(async (mod) => {
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          theme: effectiveTheme === 'light' ? 'default' : 'dark',
          securityLevel: 'strict',
        });
        const safeId = `mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}-${effectiveTheme}`;
        const { svg } = await mermaid.render(safeId, code);
        if (!cancelled) {
          setResult({ codeRendered: code, themeRendered: effectiveTheme, svg });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setResult({ codeRendered: code, themeRendered: effectiveTheme, error: msg });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, isStreaming, rawId, effectiveTheme]);

  const handleCopy = async () => {
    if (await copyText(code)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const currentResult =
    result && result.codeRendered === code && result.themeRendered === effectiveTheme
      ? result
      : null;

  return (
    <div className="mermaid-block-wrapper">
      <div className="code-block-header">
        <span className="code-block-lang">
          mermaid {isStreaming ? t('markdown.streamingHint') : ''}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {!isStreaming && currentResult?.svg && (
            <button
              type="button"
              className="code-copy-btn"
              onClick={() => setShowSource((v) => !v)}
            >
              {showSource ? (
                <>
                  <Eye size={12} />
                  <span>{t('markdown.viewDiagram')}</span>
                </>
              ) : (
                <>
                  <Code2 size={12} />
                  <span>{t('markdown.viewSource')}</span>
                </>
              )}
            </button>
          )}
          <button
            type="button"
            className="code-copy-btn"
            onClick={() => void handleCopy()}
            title={t('markdown.copyMermaid')}
          >
            {copied ? (
              <>
                <Check size={12} color="var(--text-green)" />
                <span>{t('common.copied')}</span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span>{t('common.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {isStreaming || showSource || currentResult?.error || !currentResult?.svg ? (
        <div>
          {currentResult?.error && (
            <div className="mermaid-error-banner">
              {t('markdown.mermaidError', { error: currentResult.error })}
            </div>
          )}
          <pre className="code-block-pre">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div
          className="mermaid-svg-container"
          dangerouslySetInnerHTML={{ __html: currentResult.svg }}
        />
      )}
    </div>
  );
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(
  ({ content, isStreaming = false }) => {
    const effectiveTheme = useEffectiveTheme();
    const components: Components = useMemo(
      () => ({
        a: ({ href, children, ...rest }) => (
          <a
            {...rest}
            href={href}
            onClick={(e) => {
              if (href) {
                e.preventDefault();
                void openSafeExternalUrl(href);
              }
            }}
          >
            {children}
          </a>
        ),
        pre: ({ children }) => {
          const info = extractCodeFromPre(children);
          if (!info) {
            return <pre>{children}</pre>;
          }
          if (info.language === 'mermaid') {
            return (
              <MermaidBlock
                code={info.code}
                isStreaming={isStreaming}
                effectiveTheme={effectiveTheme}
              />
            );
          }
          return <CodeBlock language={info.language} code={info.code} isStreaming={isStreaming} />;
        },
      }),
      [isStreaming, effectiveTheme]
    );

    return (
      <div className="markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={[rehypeKatex]}
          components={components}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  }
);

MarkdownRenderer.displayName = 'MarkdownRenderer';
