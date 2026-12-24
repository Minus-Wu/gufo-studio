import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquarePlus,
  Play,
  Terminal,
} from 'lucide-react';
import { CodeCommandResult } from '../../types';
import { CommandPreset } from '../../utils/codeTree';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';

interface CodeCommandRunnerProps {
  presets: CommandPreset[];
  isRunning: boolean;
  lastResult: CodeCommandResult | null;
  onRun: (command: string, timeoutSecs: number) => void;
  onAskAiToFix: (command: string, result: CodeCommandResult) => void;
}

/** 底部可折疊指令執行列，僅在綁定的工作區目錄內執行。 */
export const CodeCommandRunner: React.FC<CodeCommandRunnerProps> = ({
  presets,
  isRunning,
  lastResult,
  onRun,
  onAskAiToFix,
}) => {
  const { t } = useT();
  const [expanded, setExpanded] = useState(true);
  const [command, setCommand] = useState('');
  const [timeoutSecs, setTimeoutSecs] = useState(30);

  const runNow = (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || isRunning) return;
    setCommand(trimmed);
    setExpanded(true);
    onRun(trimmed, timeoutSecs);
  };

  return (
    <section className={`code-runner ${expanded ? 'expanded' : 'collapsed'}`} aria-label={t('code.runnerAria')}>
      <div className="code-runner-header">
        <button
          type="button"
          className="code-runner-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          <Terminal size={13} color="var(--text-cyan)" />
          <span>{t('code.runnerTitle')}</span>
          {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
        </button>

        {lastResult && (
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
            <span className="code-line-meta">{lastResult.elapsedMs}ms</span>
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
      </div>

      {expanded && (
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
              className="btn btn-primary"
              style={{ fontSize: 12, padding: '6px 12px', flexShrink: 0 }}
              disabled={isRunning || !command.trim()}
              onClick={() => runNow(command)}
            >
              {isRunning ? <Loader2 size={13} className="spin-icon" /> : <Play size={13} />}
              <span>{t('code.run')}</span>
            </button>
          </div>

          {lastResult && (
            <pre className="code-terminal-output selectable">
              {lastResult.stdout}
              {lastResult.stderr ? `${lastResult.stdout ? '\n' : ''}[stderr]\n${lastResult.stderr}` : ''}
              {!lastResult.stdout && !lastResult.stderr ? t('code.emptyOutput') : ''}
              {lastResult.truncated ? `\n${t('code.outputTruncated')}` : ''}
            </pre>
          )}
        </div>
      )}
    </section>
  );
};
