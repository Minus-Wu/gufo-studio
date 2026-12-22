import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Info, AlertTriangle, X } from 'lucide-react';
import { useT } from '../utils/useI18n';

export type ToastKind = 'success' | 'error' | 'warning' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface ToastApi {
  success: (message: string, durationMs?: number) => void;
  error: (message: string, durationMs?: number) => void;
  warning: (message: string, durationMs?: number) => void;
  info: (message: string, durationMs?: number) => void;
}

interface ToastContextValue {
  toast: ToastApi;
  confirm: (opts: ConfirmOptions | string) => Promise<boolean>;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useT();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<{
    opts: ConfirmOptions;
    resolve: (ok: boolean) => void;
  } | null>(null);

  const nextIdRef = useRef(1);
  const timersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = timersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const pushToast = useCallback(
    (kind: ToastKind, message: string, durationMs = 4500) => {
      const id = nextIdRef.current++;
      setToasts((prev) => [...prev.slice(-4), { id, kind, message }]);
      if (durationMs > 0) {
        const timer = window.setTimeout(() => dismissToast(id), durationMs);
        timersRef.current.set(id, timer);
      }
    },
    [dismissToast]
  );

  const toast = useMemo<ToastApi>(
    () => ({
      success: (msg, ms) => pushToast('success', msg, ms ?? 3200),
      error: (msg, ms) => pushToast('error', msg, ms ?? 6000),
      warning: (msg, ms) => pushToast('warning', msg, ms ?? 5000),
      info: (msg, ms) => pushToast('info', msg, ms ?? 4000),
    }),
    [pushToast]
  );

  const confirm = useCallback((input: ConfirmOptions | string): Promise<boolean> => {
    const opts: ConfirmOptions =
      typeof input === 'string' ? { message: input } : input;
    return new Promise((resolve) => {
      setPendingConfirm((prev) => {
        if (prev) {
          prev.resolve(false);
        }
        return { opts, resolve };
      });
    });
  }, []);

  const resolveConfirm = useCallback((ok: boolean) => {
    setPendingConfirm((prev) => {
      if (prev) {
        prev.resolve(ok);
      }
      return null;
    });
  }, []);

  useEffect(() => {
    if (!pendingConfirm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveConfirm(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingConfirm, resolveConfirm]);

  return (
    <ToastContext.Provider value={{ toast, confirm }}>
      {children}

      {toasts.length > 0 && (
        <div className="toast-viewport" role="region" aria-label={t('common.notificationsAria')}>
          {toasts.map((item) => (
            <div key={item.id} className={`toast-item toast-${item.kind}`} role="status">
              <span className="toast-icon">
                {item.kind === 'success' ? (
                  <CheckCircle2 size={16} />
                ) : item.kind === 'error' ? (
                  <AlertCircle size={16} />
                ) : item.kind === 'warning' ? (
                  <AlertTriangle size={16} />
                ) : (
                  <Info size={16} />
                )}
              </span>
              <span className="toast-msg selectable">{item.message}</span>
              <button
                type="button"
                className="toast-close-btn"
                aria-label={t('common.closeNotification')}
                onClick={() => dismissToast(item.id)}
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {pendingConfirm && (
        <div
          className="confirm-modal-backdrop"
          onClick={() => resolveConfirm(false)}
        >
          <div
            className="confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="confirm-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="confirm-modal-header">
              <AlertTriangle
                size={18}
                color={pendingConfirm.opts.danger ? 'var(--text-rose)' : 'var(--text-amber)'}
              />
              <h3 id="confirm-modal-title">
                {pendingConfirm.opts.title || t('common.confirmTitle')}
              </h3>
            </div>
            <p className="confirm-modal-body selectable">
              {pendingConfirm.opts.message}
            </p>
            <div className="confirm-modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => resolveConfirm(false)}
              >
                {pendingConfirm.opts.cancelText || t('common.cancel')}
              </button>
              <button
                type="button"
                className={`btn ${pendingConfirm.opts.danger ? 'btn-danger' : 'btn-emerald'}`}
                autoFocus
                onClick={() => resolveConfirm(true)}
              >
                {pendingConfirm.opts.confirmText || t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </ToastContext.Provider>
  );
};

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx.toast;
}

export function useConfirm(): (opts: ConfirmOptions | string) => Promise<boolean> {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useConfirm must be used within ToastProvider');
  }
  return ctx.confirm;
}
