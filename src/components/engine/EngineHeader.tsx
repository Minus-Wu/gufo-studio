import { ReactNode } from 'react';
import { AlertCircle, Info, LucideIcon, Play, Square } from 'lucide-react';
import type { ServerState } from '../../types';
import type { EngineVisualState } from '../../utils/idleSchedule';
import type { TranslationKey } from '../../utils/i18n';
import { useT } from '../../utils/useI18n';
import { CopyButton } from '../CopyButton';

const STATE_TEXT: Record<Exclude<EngineVisualState, 'running'>, TranslationKey> = {
  starting: 'engine.stateStarting',
  error: 'engine.stateError',
  stopped: 'engine.stateStopped',
  standby: 'uma.standby',
};

interface EngineHeaderProps {
  icon: LucideIcon;
  name: string;
  state: ServerState | EngineVisualState;
  /** 運行中使用的埠號；停止時端點依設定的埠號組成。 */
  port: number;
  endpoint: string;
  description: ReactNode;
  errorMessage?: string | null;
  isStarting: boolean;
  startDisabled?: boolean;
  onStart: () => void;
  onStop: () => void;
  /** 排在啟動按鈕前面的其他按鈕。 */
  actions?: ReactNode;
}

/** 每座引擎設定頁最上方的狀態、端點與啟停按鈕。 */
export const EngineHeader: React.FC<EngineHeaderProps> = ({
  icon: Icon,
  name,
  state,
  port,
  endpoint,
  description,
  errorMessage,
  isStarting,
  startDisabled,
  onStart,
  onStop,
  actions,
}) => {
  const { t } = useT();
  const isRunning = state === 'running' || state === 'starting';
  return (
    <>
      <div>
        <div className="engine-header">
          <div className="engine-header-title">
            <Icon size={18} color="var(--text-sky)" />
            <span>{name}</span>
            <span className="engine-state">
              <span className={`status-dot ${state}`} />
              {state === 'running' ? t('engine.stateRunning', { port }) : t(STATE_TEXT[state])}
            </span>
          </div>
          <div className="engine-header-actions">
            {actions}
            <CopyButton text={endpoint} label={t('engine.copyEndpoint')} title={endpoint} />
            {isRunning ? (
              <button type="button" className="btn btn-danger" onClick={onStop}>
                <Square size={12} />
                <span>{t('engine.stop', { engine: name })}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                disabled={isStarting || startDisabled}
                onClick={onStart}
              >
                <Play size={12} />
                <span>
                  {isStarting ? t('engine.starting') : t('engine.saveAndStart', { engine: name })}
                </span>
              </button>
            )}
          </div>
        </div>
        <div className="card-subtitle" style={{ marginBottom: 0 }}>
          {description}
        </div>
      </div>

      {isRunning && (
        <div className="server-running-banner">
          <Info size={16} style={{ flexShrink: 0 }} />
          <span>{t('engine.lockedHint', { engine: name })}</span>
        </div>
      )}
      {state === 'error' && errorMessage && (
        <div className="rag-banner error">
          <AlertCircle size={15} style={{ flexShrink: 0 }} />
          <span className="selectable">{errorMessage}</span>
        </div>
      )}
    </>
  );
};
