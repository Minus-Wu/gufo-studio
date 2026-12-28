import React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Info,
  Loader2,
  MessageSquarePlus,
  Play,
  Sparkles,
} from 'lucide-react';
import {
  CodeCheckerOption,
  CodeDiagnostic,
  CodeDiagnosticsReport,
} from '../../types';
import { formatMs } from '../../utils/chatHelpers';
import { useT } from '../../utils/useI18n';

interface CodeProblemsPaneProps {
  checkers: CodeCheckerOption[];
  isRunning: boolean;
  report: CodeDiagnosticsReport | null;
  diagnostics: CodeDiagnostic[];
  onRunChecker: (checker?: CodeCheckerOption) => void;
  onJumpToDiagnostic: (diag: CodeDiagnostic) => void;
  onAskAiFixAll: () => void;
}

/** 底部「問題診斷」面板：支援一鍵執行檢查器、點擊跳行定位與請 AI 自動修正。 */
export const CodeProblemsPane: React.FC<CodeProblemsPaneProps> = ({
  checkers,
  isRunning,
  report,
  diagnostics,
  onRunChecker,
  onJumpToDiagnostic,
  onAskAiFixAll,
}) => {
  const { t } = useT();
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  return (
    <div className="code-problems-pane">
      <div className="code-problems-toolbar">
        <div className="code-problems-checkers">
          {checkers.length > 0 ? (
            checkers.map((checker) => (
              <button
                key={checker.id}
                type="button"
                className="code-preset-chip"
                disabled={isRunning}
                title={checker.command}
                onClick={() => onRunChecker(checker)}
              >
                {isRunning ? <Loader2 size={10} className="spin-icon" /> : <Play size={10} />}{' '}
                {checker.label}
              </button>
            ))
          ) : (
            <span className="code-line-meta">{t('code.diagNoCheckers')}</span>
          )}
        </div>

        <div className="code-problems-summary">
          <span className={`code-diag-stat ${errorCount > 0 ? 'error' : ''}`}>
            <AlertCircle size={12} /> {errorCount}
          </span>
          <span className={`code-diag-stat ${warningCount > 0 ? 'warning' : ''}`}>
            <AlertTriangle size={12} /> {warningCount}
          </span>
          {report && (
            <span className="code-line-meta">
              {report.checker} · {formatMs(report.elapsedMs)}
            </span>
          )}
          {(diagnostics.length > 0 || (report && report.exitCode !== 0)) && (
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={onAskAiFixAll}
            >
              {report && diagnostics.length === 0 ? (
                <MessageSquarePlus size={12} />
              ) : (
                <Sparkles size={12} />
              )}
              <span>{t('code.diagAskAiFix')}</span>
            </button>
          )}
        </div>
      </div>

      <div className="code-problems-list">
        {isRunning ? (
          <div className="code-sidebar-hint">
            <Loader2 size={13} className="spin-icon" /> {t('code.diagRunning')}
          </div>
        ) : diagnostics.length === 0 ? (
          <div className="code-sidebar-hint">
            {report ? t('code.diagClean') : t('code.diagEmptyHint')}
          </div>
        ) : (
          diagnostics.map((diag, idx) => {
            const loc = diag.column
              ? `${diag.file}:${diag.line}:${diag.column}`
              : `${diag.file}:${diag.line}`;
            const Icon =
              diag.severity === 'error'
                ? AlertCircle
                : diag.severity === 'warning'
                ? AlertTriangle
                : Info;
            return (
              <button
                key={`${diag.file}:${diag.line}:${diag.column ?? 0}:${idx}`}
                type="button"
                className={`code-problem-row sev-${diag.severity}`}
                onClick={() => onJumpToDiagnostic(diag)}
              >
                <Icon size={13} className="code-problem-icon" />
                <span className="code-problem-loc">{loc}</span>
                {diag.code && <span className="code-problem-code">{diag.code}</span>}
                <span className="code-problem-msg" title={diag.message}>
                  {diag.message}
                </span>
                <span className="code-problem-source">{diag.source}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
