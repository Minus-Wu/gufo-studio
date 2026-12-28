import React, { useEffect, useRef, useState } from 'react';
import { formatMs } from '../../utils/chatHelpers';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Loader2,
  MessageSquarePlus,
  Play,
  Radio,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import {
  CodeCheckerOption,
  CodeCommandResult,
  CodeDiagnostic,
  CodeDiagnosticsReport,
  CodeTaskLine,
  CodeTaskSummary,
} from '../../types';
import { CommandPreset } from '../../utils/codeTree';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { CodeProblemsPane } from './CodeProblemsPane';

export type RunnerPaneTab = 'terminal' | 'problems';

interface CodeCommandRunnerProps {
  presets: CommandPreset[];
  isRunning: boolean;
  lastResult: CodeCommandResult | null;
  activeTab: RunnerPaneTab;
  onTabChange: (tab: RunnerPaneTab) => void;
  tasks: CodeTaskSummary[];
  activeTaskId: string | null;
  taskLines: CodeTaskLine[];
  taskTruncated: boolean;
  onSelectTask: (taskId: string | null) => void;
  onStartTask: (command: string) => void;
  onSendTaskInput: (taskId: string, input: string) => void;
  onStopTask: (taskId: string) => void;
  onRemoveTask: (taskId: string) => void;
  onAskAiForTask: (task: CodeTaskSummary, lines: CodeTaskLine[]) => void;
  checkers: CodeCheckerOption[];
  isRunningDiagnostics: boolean;
  diagnosticsReport: CodeDiagnosticsReport | null;
  diagnostics: CodeDiagnostic[];
  onRunDiagnostics: (checker?: CodeCheckerOption) => void;
  onJumpToDiagnostic: (diag: CodeDiagnostic) => void;
  onAskAiFixDiagnostics: () => void;
  onRun: (command: string, timeoutSecs: number) => void;
  onAskAiToFix: (command: string, result: CodeCommandResult) => void;
}

/** 底部可折疊面板：整合單次指令執行、互動式背景串流終端與多語言問題診斷。 */
export const CodeCommandRunner: React.FC<CodeCommandRunnerProps> = ({
  presets,
  isRunning,
  lastResult,
  activeTab,
  onTabChange,
  tasks,
  activeTaskId,
  taskLines,
  taskTruncated,
  onSelectTask,
  onStartTask,
  onStopTask,
  onSendTaskInput,
  onRemoveTask,
  onAskAiForTask,
  checkers,
  isRunningDiagnostics,
  diagnosticsReport,
  diagnostics,
  onRunDiagnostics,
  onJumpToDiagnostic,
  onAskAiFixDiagnostics,
  onRun,
  onAskAiToFix,
}) => {
  const { t } = useT();
  const [expanded, setExpanded] = useState(true);
  const [command, setCommand] = useState('');
  const [timeoutSecs, setTimeoutSecs] = useState(30);
  const [stdinInput, setStdinInput] = useState('');
  const streamEndRef = useRef<HTMLPreElement | null>(null);

  const runningTaskCount = tasks.filter((item) => item.running).length;
  const activeTask = activeTaskId ? tasks.find((item) => item.taskId === activeTaskId) ?? null : null;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;

  useEffect(() => {
    const el = streamEndRef.current;
    if (el && activeTask) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeTask, taskLines.length]);

  const runNow = (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || isRunning) return;
    setCommand(trimmed);
    setExpanded(true);
    onTabChange('terminal');
    onSelectTask(null);
    onRun(trimmed, timeoutSecs);
  };

  const runStreamTask = () => {
    const trimmed = command.trim();
    if (!trimmed) return;
    setExpanded(true);
    onTabChange('terminal');
    onStartTask(trimmed);
  };

  const submitStdin = () => {
    if (!activeTask?.running || !stdinInput) return;
    onSendTaskInput(activeTask.taskId, stdinInput);
    setStdinInput('');
  };

  return (
    <section
      className={`code-runner ${expanded ? 'expanded' : 'collapsed'}`}
      aria-label={t('code.runnerAria')}
    >
      <div className="code-runner-header">
        <div className="code-runner-tabs">
          <button
            type="button"
            className={`code-runner-tab ${activeTab === 'terminal' ? 'active' : ''}`}
            onClick={() => {
              onTabChange('terminal');
              setExpanded(true);
            }}
          >
            <Terminal size={13} color="var(--text-cyan)" />
            <span>{t('code.runnerTitle')}</span>
            {runningTaskCount > 0 && (
              <span className="code-tab-badge running">{runningTaskCount}</span>
            )}
          </button>

          <button
            type="button"
            className={`code-runner-tab ${activeTab === 'problems' ? 'active' : ''}`}
            onClick={() => {
              onTabChange('problems');
              setExpanded(true);
            }}
          >
            <AlertCircle size={13} color={errorCount > 0 ? 'var(--text-rose)' : 'var(--text-amber)'} />
            <span>{t('code.problemsTitle')}</span>
            {(errorCount > 0 || warningCount > 0) && (
              <span className={`code-tab-badge ${errorCount > 0 ? 'error' : 'warning'}`}>
                {errorCount}/{warningCount}
              </span>
            )}
          </button>

          <button
            type="button"
            className="code-runner-collapse-btn"
            aria-label={expanded ? t('code.collapseRunner') : t('code.expandRunner')}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
        </div>

        {activeTab === 'terminal' && !activeTask && lastResult && (
          <div className="code-runner-status">
            <span
              className={`code-exit-badge ${
                lastResult.timedOut || (lastResult.exitCode ?? 1) !== 0 ? 'fail' : 'ok'
              }`}
            >
              {lastResult.timedOut
                ? t('code.exitTimeout')
                : t('code.exitCode', { code: lastResult.exitCode ?? 'null' })}
            </span>
            <span className="code-line-meta">{formatMs(lastResult.elapsedMs)}</span>
            {(lastResult.stdout.trim() || lastResult.stderr.trim()) && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onAskAiToFix(lastResult.command, lastResult)}
              >
                <MessageSquarePlus size={12} />
                <span>{t('code.askAiDebug')}</span>
              </button>
            )}
          </div>
        )}

        {activeTab === 'terminal' && activeTask && (
          <div className="code-runner-status">
            <span
              className={`code-exit-badge ${
                activeTask.running
                  ? 'running'
                  : activeTask.stoppedByUser || (activeTask.exitCode ?? 1) !== 0
                  ? 'fail'
                  : 'ok'
              }`}
            >
              {activeTask.running
                ? t('code.taskRunning')
                : activeTask.stoppedByUser
                ? t('code.taskStopped')
                : t('code.exitCode', { code: activeTask.exitCode ?? 'null' })}
            </span>
            {activeTask.running ? (
              <button
                type="button"
                className="btn-secondary-sm danger"
                onClick={() => onStopTask(activeTask.taskId)}
              >
                <Square size={11} />
                <span>{t('code.taskStop')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onAskAiForTask(activeTask, taskLines)}
              >
                <MessageSquarePlus size={12} />
                <span>{t('code.askAiDebug')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {expanded && activeTab === 'problems' && (
        <CodeProblemsPane
          checkers={checkers}
          isRunning={isRunningDiagnostics}
          report={diagnosticsReport}
          diagnostics={diagnostics}
          onRunChecker={onRunDiagnostics}
          onJumpToDiagnostic={onJumpToDiagnostic}
          onAskAiFixAll={onAskAiFixDiagnostics}
        />
      )}

      {expanded && activeTab === 'terminal' && (
        <div className="code-runner-body">
          <div className="code-runner-presets">
            {presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="code-preset-chip"
                disabled={isRunning}
                onClick={() => runNow(preset.command)}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="code-runner-input-row">
            <input
              type="text"
              className="form-input code-runner-input"
              value={command}
              disabled={isRunning}
              placeholder={t('code.commandPlaceholder')}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runNow(command);
                }
              }}
            />
            <select
              className="form-input code-runner-timeout"
              aria-label={t('code.timeoutAria')}
              value={timeoutSecs}
              onChange={(e) => setTimeoutSecs(Number(e.target.value) || 30)}
            >
              <option value={15}>15s</option>
              <option value={30}>30s</option>
              <option value={60}>60s</option>
              <option value={120}>120s</option>
            </select>
            <button
              type="button"
              className="btn-secondary-sm code-stream-btn"
              disabled={!command.trim()}
              title={t('code.runStreamTitle')}
              onClick={runStreamTask}
            >
              <Radio size={12} />
              <span>{t('code.runStream')}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 12, padding: '6px 12px', flexShrink: 0 }}
              disabled={isRunning || !command.trim()}
              onClick={() => runNow(command)}
            >
              {isRunning ? <Loader2 size={13} className="spin-icon" /> : <Play size={13} />}
              <span>{t('code.run')}</span>
            </button>
          </div>

          {tasks.length > 0 && (
            <div className="code-task-tabs" role="tablist" aria-label={t('code.taskListAria')}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTaskId === null}
                className={`code-task-tab ${activeTaskId === null ? 'active' : ''}`}
                onClick={() => onSelectTask(null)}
              >
                <span>{t('code.taskOneShot')}</span>
              </button>
              {tasks.map((task) => (
                <div
                  key={task.taskId}
                  className={`code-task-tab ${activeTaskId === task.taskId ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTaskId === task.taskId}
                    className="code-task-tab-select"
                    title={task.command}
                    onClick={() => onSelectTask(task.taskId)}
                  >
                    <span
                      className={`code-task-dot ${
                        task.running
                          ? 'running'
                          : task.stoppedByUser || (task.exitCode ?? 1) !== 0
                          ? 'fail'
                          : 'ok'
                      }`}
                    />
                    <span className="code-task-tab-label">{task.label}</span>
                  </button>
                  {task.running ? (
                    <button
                      type="button"
                      className="code-task-tab-action"
                      aria-label={t('code.taskStop')}
                      onClick={() => onStopTask(task.taskId)}
                    >
                      <Square size={9} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="code-task-tab-action"
                      aria-label={t('code.taskRemove')}
                      onClick={() => onRemoveTask(task.taskId)}
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {activeTask ? (
            <>
              <pre ref={streamEndRef} className="code-terminal-output selectable">
                {taskTruncated && `${t('code.outputTruncated')}\n`}
                {taskLines.length === 0 ? (
                  <span className="code-line-meta">{t('code.taskWaitingOutput')}</span>
                ) : (
                  taskLines.map((line) => (
                    <div key={line.seq} className={`code-task-line stream-${line.stream}`}>
                      {line.stream === 'stdin' ? `> ${line.text}` : line.text}
                    </div>
                  ))
                )}
              </pre>
              {activeTask.running && (
                <div className="code-task-stdin-row">
                  <input
                    type="text"
                    className="form-input code-runner-input"
                    value={stdinInput}
                    placeholder={t('code.stdinPlaceholder')}
                    aria-label={t('code.stdinPlaceholder')}
                    onChange={(e) => setStdinInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        submitStdin();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={!stdinInput}
                    onClick={submitStdin}
                  >
                    <CornerDownLeft size={12} />
                    <span>{t('code.stdinSend')}</span>
                  </button>
                </div>
              )}
            </>
          ) : (
            lastResult && (
              <pre className="code-terminal-output selectable">
                {lastResult.stdout}
                {lastResult.stderr
                  ? `${lastResult.stdout ? '\n' : ''}[stderr]\n${lastResult.stderr}`
                  : ''}
                {!lastResult.stdout && !lastResult.stderr ? t('code.emptyOutput') : ''}
                {lastResult.truncated ? `\n${t('code.outputTruncated')}` : ''}
              </pre>
            )
          )}
        </div>
      )}
    </section>
  );
};
