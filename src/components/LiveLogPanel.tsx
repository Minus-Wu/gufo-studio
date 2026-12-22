import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownCircle, Check, Copy, Download, Search, Trash2, X } from 'lucide-react';
import { useStudioStore } from '../store/useStudioStore';
import { Locale, translate } from '../utils/i18n';
import {
  LogFilterOptions,
  LogLevel,
  LogSource,
  classifyLogLevel,
  classifyLogSource,
  filterLogs,
  triggerTextDownload,
} from '../utils/observabilityHelpers';
import { copyText } from './CopyButton';

interface LiveLogPanelProps {
  locale: Locale;
  filter: LogFilterOptions;
  onFilterChange: (filter: LogFilterOptions) => void;
  autoScroll: boolean;
  onAutoScrollChange: (enabled: boolean) => void;
  /** 顯示在工具列與篩選列之間，不隨日誌更新重繪。 */
  children?: React.ReactNode;
}

const LogLine = React.memo(function LogLine({ text }: { text: string }) {
  const level = classifyLogLevel(text);
  return (
    <div
      className={`log-line ${classifyLogSource(text) === 'system' ? 'system' : ''} ${
        level === 'error' ? 'error' : level === 'warn' ? 'warn' : ''
      }`}
    >
      {text}
    </div>
  );
});

/** 即時日誌。只有這個元件訂閱 `logs`，新增日誌時不會重繪其他部分。 */
export const LiveLogPanel: React.FC<LiveLogPanelProps> = ({
  locale,
  filter,
  onFilterChange,
  autoScroll,
  onAutoScrollChange,
  children,
}) => {
  const logs = useStudioStore((s) => s.logs);
  const clearLogs = useStudioStore((s) => s.clearLogs);
  const terminalRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  const filteredLogs = useMemo(() => filterLogs(logs, filter), [logs, filter]);
  const filteredText = () => filteredLogs.map((entry) => entry.text).join('\n');

  useEffect(() => {
    // 不用平滑捲動：日誌達上限後移除最舊的行會中斷動畫，畫面停在中途
    const terminal = terminalRef.current;
    if (autoScroll && terminal) terminal.scrollTop = terminal.scrollHeight;
  }, [filteredLogs, autoScroll]);

  const handleCopy = async () => {
    if (await copyText(filteredText())) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleExportLog = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    triggerTextDownload(
      `gufo-studio-logs-${stamp}.log`,
      filteredText(),
      'text/plain;charset=utf-8',
    );
  };

  return (
    <>
      <div className="logs-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--text-secondary)' }}>
          <span>
            {translate(locale, 'logs.matchedCount', {
              matched: filteredLogs.length,
              total: logs.length,
            })}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`btn btn-secondary ${autoScroll ? 'active' : ''}`}
            onClick={() => onAutoScrollChange(!autoScroll)}
            style={{ fontSize: 12, padding: '4px 10px' }}
          >
            <ArrowDownCircle size={13} color={autoScroll ? 'var(--text-green)' : 'var(--text-muted)'} />
            <span>自動滾動：{autoScroll ? '開啟' : '關閉'}</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleCopy}
            style={{ fontSize: 12, padding: '4px 10px' }}
          >
            {copied ? <Check size={13} color="var(--text-green)" /> : <Copy size={13} />}
            <span>{copied ? '已複製！' : '複製篩選結果'}</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={handleExportLog}
            disabled={filteredLogs.length === 0}
            style={{ fontSize: 12, padding: '4px 10px' }}
          >
            <Download size={13} />
            <span>{translate(locale, 'logs.exportLog')}</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={clearLogs}
            style={{ fontSize: 12, padding: '4px 10px' }}
          >
            <Trash2 size={13} />
            <span>{translate(locale, 'logs.clear')}</span>
          </button>
        </div>
      </div>

      {children}

      <div className="logs-filter-bar">
        <div className="logs-search-wrap">
          <Search size={14} className="logs-search-icon" />
          <input
            type="text"
            className="form-input logs-search-input"
            value={filter.query}
            onChange={(e) => onFilterChange({ ...filter, query: e.target.value })}
            placeholder={translate(locale, 'logs.searchPlaceholder')}
            aria-label={translate(locale, 'logs.searchAria')}
          />
          {filter.query && (
            <button
              type="button"
              className="logs-search-clear"
              onClick={() => onFilterChange({ ...filter, query: '' })}
              aria-label={translate(locale, 'logs.clearSearch')}
            >
              <X size={13} />
            </button>
          )}
        </div>

        <select
          className="form-input logs-filter-select"
          value={filter.source}
          onChange={(e) =>
            onFilterChange({ ...filter, source: e.target.value as LogSource })
          }
          aria-label={translate(locale, 'logs.sourceAria')}
        >
          <option value="all">{translate(locale, 'logs.sourceAll')}</option>
          <option value="primary">{translate(locale, 'logs.sourcePrimary')}</option>
          <option value="image">{translate(locale, 'logs.sourceImage')}</option>
          <option value="rerank">{translate(locale, 'logs.sourceRerank')}</option>
          <option value="embedding">{translate(locale, 'logs.sourceEmbedding')}</option>
          <option value="asr">{translate(locale, 'logs.sourceAsr')}</option>
          <option value="tts">{translate(locale, 'logs.sourceTts')}</option>
          <option value="music">{translate(locale, 'logs.sourceMusic')}</option>
          <option value="proxy">{translate(locale, 'logs.sourceProxy')}</option>
          <option value="system">{translate(locale, 'logs.sourceSystem')}</option>
        </select>

        <select
          className="form-input logs-filter-select"
          value={filter.level}
          onChange={(e) => onFilterChange({ ...filter, level: e.target.value as LogLevel })}
          aria-label={translate(locale, 'logs.levelAria')}
        >
          <option value="all">{translate(locale, 'logs.levelAll')}</option>
          <option value="error">{translate(locale, 'logs.levelError')}</option>
          <option value="warn">{translate(locale, 'logs.levelWarn')}</option>
          <option value="info">{translate(locale, 'logs.levelInfo')}</option>
        </select>
      </div>

      <div ref={terminalRef} className="terminal-window" role="log" aria-live="polite">
        {logs.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', fontStyle: 'italic', padding: 20 }}>
            暫無日誌輸出。當伺服器啟動時，Gufo 的 ROCm 與推論引擎日誌將即時顯示在此。
          </div>
        ) : filteredLogs.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', fontStyle: 'italic', padding: 20 }}>
            {translate(locale, 'logs.noMatches')}
          </div>
        ) : (
          filteredLogs.map((entry) => <LogLine key={entry.id} text={entry.text} />)
        )}
      </div>
    </>
  );
};
