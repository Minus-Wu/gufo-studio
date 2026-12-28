import React, { useEffect } from 'react';
import { AlertTriangle, FileEdit, FilePlus, ShieldAlert, Terminal, Wrench } from 'lucide-react';
import { ToolApprovalDecision, ToolApprovalRequest } from '../../utils/chatGeneration';
import { useT } from '../../utils/useI18n';
import { CodeDiffView } from '../code/CodeDiffView';

interface ToolApprovalModalProps {
  request: ToolApprovalRequest;
  onResolve: (approved: boolean) => void;
  /** 若提供，允許寫入／執行工具選擇「本次對話自動允許」。 */
  onResolveDecision?: (decision: ToolApprovalDecision) => void;
}

function formatJsonPretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw || '{}';
  }
}

/** Agent 工具執行核准視窗；支援 Unified Diff、終端指令預覽與本次對話自動允許。 */
export const ToolApprovalModal: React.FC<ToolApprovalModalProps> = ({
  request,
  onResolve,
  onResolveDecision,
}) => {
  const { t } = useT();
  const settle = (decision: ToolApprovalDecision) => {
    if (onResolveDecision) onResolveDecision(decision);
    else onResolve(decision !== 'deny');
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (onResolveDecision) onResolveDecision('deny');
        else onResolve(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onResolve, onResolveDecision]);

  const { toolName, sourceLabel, argumentsJson, risk, preview } = request;
  const isDanger = risk === 'exec' || risk === 'write';
  const riskLabel =
    risk === 'exec'
      ? t('toolApproval.riskExec')
      : risk === 'write'
      ? t('toolApproval.riskWrite')
      : risk === 'read'
      ? t('toolApproval.riskRead')
      : null;

  return (
    <div className="confirm-modal-backdrop" onClick={() => settle('deny')}>
      <div
        className="confirm-modal tool-approval-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tool-approval-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          {risk === 'exec' ? (
            <ShieldAlert size={18} color="var(--text-rose)" />
          ) : risk === 'write' ? (
            <FileEdit size={18} color="var(--text-amber)" />
          ) : (
            <AlertTriangle size={18} color="var(--text-sky)" />
          )}
          <h3 id="tool-approval-title">{t('toolApproval.title')}</h3>
          {riskLabel && (
            <span className={`tool-risk-badge risk-${risk}`}>{riskLabel}</span>
          )}
        </div>

        <div className="tool-approval-meta selectable">
          <Wrench size={13} color="var(--text-cyan)" />
          <code className="tool-approval-name">{toolName}</code>
          <span className="tool-trace-source">{sourceLabel}</span>
        </div>

        <div className="tool-approval-content">
          {preview?.kind === 'diff' ? (
            <>
              <div className="tool-approval-hint">
                {preview.created ? (
                  <>
                    <FilePlus size={13} color="var(--text-green)" />
                    <span>{t('toolApproval.createFileHint', { path: preview.path })}</span>
                  </>
                ) : (
                  <>
                    <FileEdit size={13} color="var(--text-amber)" />
                    <span>
                      {t('toolApproval.editFileHint', {
                        path: preview.path,
                        count: preview.replacements,
                      })}
                    </span>
                  </>
                )}
              </div>
              <CodeDiffView
                path={preview.path}
                diff={preview.diff}
                addedLines={preview.addedLines}
                removedLines={preview.removedLines}
                maxHeight={320}
              />
            </>
          ) : preview?.kind === 'command' ? (
            <div className="tool-approval-cmd-box">
              <div className="tool-approval-hint">
                <Terminal size={13} color="var(--text-rose)" />
                <span>
                  {t('toolApproval.execHint', { timeout: preview.timeoutSecs })}
                </span>
              </div>
              <div className="tool-approval-cwd selectable">
                {t('toolApproval.cwdLabel')}：<code>{preview.cwd}</code>
              </div>
              <pre className="code-terminal-output selectable">{preview.command}</pre>
            </div>
          ) : (
            <div className="tool-approval-json-wrap">
              <div className="tool-trace-section-label">{t('toolApproval.argsLabel')}</div>
              <pre className="tool-trace-pre selectable">{formatJsonPretty(argumentsJson)}</pre>
            </div>
          )}
        </div>

        <div className="confirm-modal-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => settle('deny')}
          >
            拒絕
          </button>
          {onResolveDecision && (risk === 'write' || risk === 'exec') && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => settle('allow_session')}
            >
              {risk === 'write'
                ? t('toolApproval.allowSessionWrite')
                : t('toolApproval.allowSessionExec')}
            </button>
          )}
          <button
            type="button"
            className={`btn ${isDanger ? 'btn-danger' : 'btn-emerald'}`}
            autoFocus
            onClick={() => settle('allow_once')}
          >
            允許執行
          </button>
        </div>
      </div>
    </div>
  );
};
