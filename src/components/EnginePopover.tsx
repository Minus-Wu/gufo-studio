import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Play, Settings, Square } from 'lucide-react';
import { engineNameKey } from '../engines/registry';
import { useEngine } from '../engines/useEngine';
import { useStudioStore } from '../store/useStudioStore';
import type { ServerStatus, SidecarRole } from '../types';
import { Locale, translate } from '../utils/i18n';
import {
  engineVisualState,
  EngineVisualState,
  formatIdleRemaining,
} from '../utils/idleSchedule';
import { useToast } from './ToastProvider';

export function getEngineStateLabel(locale: Locale, state: EngineVisualState): string {
  switch (state) {
    case 'running':
      return translate(locale, 'header.engineRunning');
    case 'starting':
      return translate(locale, 'audio.stateStarting');
    case 'standby':
      return translate(locale, 'uma.standby');
    case 'error':
      return translate(locale, 'audio.stateError');
    default:
      return translate(locale, 'audio.stateStopped');
  }
}

interface EngineRowViewProps {
  name: string;
  state: EngineVisualState;
  isStarting: boolean;
  servedModelName?: string;
  port?: number;
  idleText?: string | null;
  errorMessage?: string | null;
  locale: Locale;
  onStart: () => void;
  onStop: () => void;
}

const EngineRowView: React.FC<EngineRowViewProps> = ({
  name,
  state,
  isStarting,
  servedModelName,
  port,
  idleText,
  errorMessage,
  locale,
  onStart,
  onStop,
}) => {
  const starting = state === 'starting' || isStarting;
  const running = state === 'running';
  const startLabel = translate(locale, 'header.engineStart');
  const stopLabel = translate(locale, 'header.engineStop');
  const startingLabel = translate(locale, 'header.engineStarting');

  const metaParts = [
    servedModelName || null,
    port ? `Port ${port}` : null,
    idleText || null,
  ].filter(Boolean);

  return (
    <div className="engine-popover-row">
      <div className="engine-popover-info">
        <div className="engine-popover-title">
          <span className={`status-dot header-engine-dot ${state}`} />
          <span className="engine-popover-name">{name}</span>
          <span className={`engine-popover-state is-${state}`}>
            {getEngineStateLabel(locale, state)}
          </span>
        </div>
        {metaParts.length > 0 && (
          <div className="engine-popover-meta">{metaParts.join(' · ')}</div>
        )}
        {state === 'error' && errorMessage && (
          <div className="engine-popover-error">{errorMessage}</div>
        )}
      </div>

      <div className="engine-popover-action">
        {starting ? (
          <button
            type="button"
            className="btn btn-emerald"
            disabled
            aria-label={`${startingLabel} ${name}`}
          >
            <Loader2 size={12} className="spin-icon" />
            <span>{startingLabel}</span>
          </button>
        ) : running ? (
          <button
            type="button"
            className="btn btn-danger"
            aria-label={`${stopLabel} ${name}`}
            onClick={onStop}
          >
            <Square size={11} />
            <span>{stopLabel}</span>
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-emerald"
            aria-label={`${startLabel} ${name}`}
            onClick={onStart}
          >
            <Play size={11} />
            <span>{startLabel}</span>
          </button>
        )}
      </div>
    </div>
  );
};

const SidecarEngineRow: React.FC<{ role: SidecarRole; locale: Locale }> = ({ role, locale }) => {
  const engine = useEngine(role);
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const idleUnloadMinutes = useStudioStore((s) => s.config.sidecar_idle_unload_minutes ?? 0);

  const st = engine.status;
  const visualState = engineVisualState(st, sidecarOnDemandWake);
  const idleText =
    st.state === 'running'
      ? formatIdleRemaining(st.idle_secs, idleUnloadMinutes, st.in_flight_requests, locale)
      : null;

  return (
    <EngineRowView
      name={translate(locale, engineNameKey(role))}
      state={visualState}
      isStarting={engine.isStarting}
      servedModelName={st.served_model_name}
      port={st.port}
      idleText={idleText}
      errorMessage={st.error_message}
      locale={locale}
      onStart={() => void engine.start()}
      onStop={() => void engine.stop()}
    />
  );
};

const ChatEngineRow: React.FC<{ status: ServerStatus; locale: Locale }> = ({ status, locale }) => {
  const toast = useToast();
  const isStarting = useStudioStore((s) => s.isStarting);
  const name = translate(locale, 'configNavShort.model');

  const handleStart = () => {
    void useStudioStore
      .getState()
      .startServer()
      .catch((err) => {
        toast.error(
          translate(locale, 'engine.startFailed', { engine: name, error: String(err) }),
        );
      });
  };

  const handleStop = () => {
    void useStudioStore
      .getState()
      .stopServer()
      .catch((err) => {
        toast.error(
          translate(locale, 'engine.stopFailed', { engine: name, error: String(err) }),
        );
      });
  };

  return (
    <EngineRowView
      name={name}
      state={status.state}
      isStarting={isStarting}
      servedModelName={status.served_model_name}
      port={status.port}
      errorMessage={status.error_message}
      locale={locale}
      onStart={handleStart}
      onStop={handleStop}
    />
  );
};

interface EnginePopoverProps {
  anchor: HTMLElement;
  label: string;
  roles: SidecarRole[] | 'chat';
  chatStatus: ServerStatus;
  locale: Locale;
  onOpenSettings: () => void;
  onClose: () => void;
}

export const EnginePopover: React.FC<EnginePopoverProps> = ({
  anchor,
  label,
  roles,
  chatStatus,
  locale,
  onOpenSettings,
  onClose,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        anchor.focus();
      }
    };

    const handleViewportChange = () => onClose();

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);

    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [anchor, onClose]);

  const rect = anchor.getBoundingClientRect();
  const top = rect.bottom + 6;
  const right = Math.max(8, window.innerWidth - rect.right);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={translate(locale, 'header.enginePanelAria', { engine: label })}
      className="engine-popover"
      style={{ top, right }}
    >
      <div className="engine-popover-rows">
        {roles === 'chat' ? (
          <ChatEngineRow status={chatStatus} locale={locale} />
        ) : (
          roles.map((role) => <SidecarEngineRow key={role} role={role} locale={locale} />)
        )}
      </div>
      <div className="engine-popover-footer">
        <button
          type="button"
          className="btn btn-secondary engine-popover-settings-btn"
          onClick={() => {
            onOpenSettings();
            onClose();
          }}
        >
          <Settings size={13} />
          <span>{translate(locale, 'header.engineSettings')}</span>
        </button>
      </div>
    </div>,
    document.body,
  );
};
