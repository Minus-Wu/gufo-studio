import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Maximize2,
  Minimize2,
  Terminal,
} from 'lucide-react';
import {
  CodeCheckerOption,
  CodeDiagnostic,
  CodeDiagnosticsReport,
} from '../../types';
import { CommandPreset } from '../../utils/codeTree';
import {
  DEFAULT_TERMINAL_HEIGHT,
  clampTerminalHeight,
} from '../../utils/terminalHelpers';
import { useT } from '../../utils/useI18n';
import { CodeProblemsPane } from './CodeProblemsPane';
import { CodePtyTerminal } from './CodePtyTerminal';

export type RunnerPaneTab = 'terminal' | 'problems';

interface CodeCommandRunnerProps {
  workspacePath: string;
  workspaceName: string;
  incognito: boolean;
  presets: CommandPreset[];
  activeTab: RunnerPaneTab;
  onTabChange: (tab: RunnerPaneTab) => void;
  focusSignal: number;
  onAskAiWithOutput: (prompt: string) => void;
  checkers: CodeCheckerOption[];
  isRunningDiagnostics: boolean;
  diagnosticsReport: CodeDiagnosticsReport | null;
  diagnostics: CodeDiagnostic[];
  onRunDiagnostics: (checker?: CodeCheckerOption) => void;
  onJumpToDiagnostic: (diag: CodeDiagnostic) => void;
  onAskAiFixDiagnostics: () => void;
}

/** 底部可折疊、可拖曳調整高度的面板：整合真實互動式 PTY 終端機與多語言問題診斷。 */
export const CodeCommandRunner: React.FC<CodeCommandRunnerProps> = ({
  workspacePath,
  workspaceName,
  incognito,
  presets,
  activeTab,
  onTabChange,
  focusSignal,
  onAskAiWithOutput,
  checkers,
  isRunningDiagnostics,
  diagnosticsReport,
  diagnostics,
  onRunDiagnostics,
  onJumpToDiagnostic,
  onAskAiFixDiagnostics,
}) => {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [panelHeight, setPanelHeight] = useState(DEFAULT_TERMINAL_HEIGHT);
  const [lastFocusSignal, setLastFocusSignal] = useState(focusSignal);
  const [lastRunningDiag, setLastRunningDiag] = useState(isRunningDiagnostics);
  const sectionRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null);

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  if (focusSignal !== lastFocusSignal) {
    setLastFocusSignal(focusSignal);
    if (focusSignal > 0) {
      setExpanded(true);
    }
  }
  if (isRunningDiagnostics !== lastRunningDiag) {
    setLastRunningDiag(isRunningDiagnostics);
    if (isRunningDiagnostics) {
      setExpanded(true);
    }
  }

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const state = dragRef.current;
      if (!state) return;
      const parentHeight = sectionRef.current?.parentElement?.clientHeight ?? 700;
      const next = state.startHeight + (state.startY - e.clientY);
      setPanelHeight(clampTerminalHeight(next, Math.max(260, parentHeight - 80)));
    };
    const onUp = () => {
      if (dragRef.current) {
        dragRef.current = null;
        document.body.style.cursor = '';
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const startResize = (e: React.MouseEvent) => {
    if (!expanded || maximized) return;
    e.preventDefault();
    dragRef.current = {
      startY: e.clientY,
      startHeight: sectionRef.current?.clientHeight ?? panelHeight,
    };
    document.body.style.cursor = 'ns-resize';
  };

  return (
    <section
      ref={sectionRef}
      className={`code-runner ${expanded ? 'expanded' : 'collapsed'} ${
        expanded && maximized ? 'is-maximized' : ''
      }`}
      style={expanded && !maximized ? { height: panelHeight } : undefined}
      aria-label={t('code.runnerAria')}
    >
      {expanded && !maximized && (
        <div
          className="code-runner-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('code.ptyResizeAria')}
          onMouseDown={startResize}
        />
      )}

      <div className="code-runner-header">
        <div className="code-runner-tabs">
          <button
            type="button"
            className={`code-runner-tab ${expanded && activeTab === 'terminal' ? 'active' : ''}`}
            aria-pressed={expanded && activeTab === 'terminal'}
            onClick={() => {
              if (expanded && activeTab === 'terminal') {
                setExpanded(false);
                setMaximized(false);
              } else {
                onTabChange('terminal');
                setExpanded(true);
              }
            }}
          >
            <Terminal size={13} color="var(--text-cyan)" />
            <span>{t('code.runnerTitle')}</span>
          </button>

          <button
            type="button"
            className={`code-runner-tab ${expanded && activeTab === 'problems' ? 'active' : ''}`}
            aria-pressed={expanded && activeTab === 'problems'}
            onClick={() => {
              if (expanded && activeTab === 'problems') {
                setExpanded(false);
                setMaximized(false);
              } else {
                onTabChange('problems');
                setExpanded(true);
              }
            }}
          >
            <AlertCircle
              size={13}
              color={errorCount > 0 ? 'var(--text-rose)' : 'var(--text-amber)'}
            />
            <span>{t('code.problemsTitle')}</span>
            {(errorCount > 0 || warningCount > 0) && (
              <span className={`code-tab-badge ${errorCount > 0 ? 'error' : 'warning'}`}>
                {errorCount}/{warningCount}
              </span>
            )}
          </button>
        </div>

        <div className="code-runner-status">
          {expanded && (
            <button
              type="button"
              className="code-runner-collapse-btn"
              aria-label={maximized ? t('code.ptyRestore') : t('code.ptyMaximize')}
              title={maximized ? t('code.ptyRestore') : t('code.ptyMaximize')}
              onClick={() => setMaximized((v) => !v)}
            >
              {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
          )}
          <button
            type="button"
            className="code-runner-collapse-btn"
            aria-label={expanded ? t('code.collapseRunner') : t('code.expandRunner')}
            title={expanded ? t('code.collapseRunner') : t('code.expandRunner')}
            onClick={() => {
              setExpanded((v) => !v);
              if (expanded) setMaximized(false);
            }}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
        </div>
      </div>

      <div
        className="code-runner-content"
        style={{ display: expanded ? 'flex' : 'none' }}
      >
        <div
          className="code-runner-pane"
          style={{ display: activeTab === 'terminal' ? 'flex' : 'none' }}
        >
          <CodePtyTerminal
            workspacePath={workspacePath}
            workspaceName={workspaceName}
            presets={presets}
            incognito={incognito}
            visible={expanded && activeTab === 'terminal'}
            focusSignal={focusSignal}
            onAskAiWithOutput={onAskAiWithOutput}
          />
        </div>
        {activeTab === 'problems' && (
          <div className="code-runner-pane code-problems-scroll">
            <CodeProblemsPane
              checkers={checkers}
              isRunning={isRunningDiagnostics}
              report={diagnosticsReport}
              diagnostics={diagnostics}
              onRunChecker={onRunDiagnostics}
              onJumpToDiagnostic={onJumpToDiagnostic}
              onAskAiFixAll={onAskAiFixDiagnostics}
            />
          </div>
        )}
      </div>
    </section>
  );
};
