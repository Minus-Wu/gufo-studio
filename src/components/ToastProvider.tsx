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

export interface ChoiceOptions<T extends string> {
  title?: string;
  message: string;
  /** 由左到右排列；最後一個是主要動作，開啟時取得焦點。 */
  choices: Array<{ value: T; label: string; danger?: boolean }>;
  /** 中止時關閉視窗，視為沒有選擇。 */
  signal?: AbortSignal;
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
  choose: <T extends string>(opts: ChoiceOptions<T>) => Promise<T | null>;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useT();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [pendingChoice, setPendingChoice] = useState<{
    opts: ChoiceOptions<string>;
    resolve: (value: string | null) => void;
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

  const choose = useCallback(
    <T extends string>(opts: ChoiceOptions<T>): Promise<T | null> =>
      new Promise((resolve) => {
        if (opts.signal?.aborted) {
          resolve(null);
          return;
        }
        const pending = { opts, resolve: resolve as (value: string | null) => void };
        setPendingChoice((prev) => {
          prev?.resolve(null);
          return pending;
        });
        opts.signal?.addEventListener(
          'abort',
          () => {
            resolve(null);
            setPendingChoice((prev) => (prev === pending ? null : prev));
          },
          { once: true },
        );
      }),
    [],
  );

  const confirm = useCallback(
    async (input: ConfirmOptions | string): Promise<boolean> => {
      const opts: ConfirmOptions = typeof input === 'string' ? { message: input } : input;
      const choice = await choose({
        title: opts.title,
        message: opts.message,
        choices: [
          { value: 'cancel', label: opts.cancelText || t('common.cancel') },
          { value: 'ok', label: opts.confirmText || t('common.confirm'), danger: opts.danger },
        ],
      });
      return choice === 'ok';
    },
    [choose, t],
  );

  const resolveChoice = useCallback((value: string | null) => {
    setPendingChoice((prev) => {
      prev?.resolve(value);
      return null;
    });
  }, []);

  useEffect(() => {
    if (!pendingChoice) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveChoice(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingChoice, resolveChoice]);

  const primaryIndex = (pendingChoice?.opts.choices.length ?? 0) - 1;

  return (
    <ToastContext.Provider value={{ toast, confirm, choose }}>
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

      {pendingChoice && (
        <div
          className="confirm-modal-backdrop"
          onClick={() => resolveChoice(null)}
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
                color={
                  pendingChoice.opts.choices[primaryIndex]?.danger
                    ? 'var(--text-rose)'
                    : 'var(--text-amber)'
                }
              />
              <h3 id="confirm-modal-title">
                {pendingChoice.opts.title || t('common.confirmTitle')}
              </h3>
            </div>
            <p className="confirm-modal-body selectable">
              {pendingChoice.opts.message}
            </p>
            <div className="confirm-modal-actions">
              {pendingChoice.opts.choices.map(({ value, label, danger }, index) => (
                <button
                  key={value}
                  type="button"
                  className={`btn ${
                    index < primaryIndex ? 'btn-secondary' : danger ? 'btn-danger' : 'btn-emerald'
                  }`}
                  autoFocus={index === primaryIndex}
                  onClick={() => resolveChoice(value)}
                >
                  {label}
                </button>
              ))}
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

/** 有兩個以上的選項時使用；沒有選擇就關閉時回傳 null。 */
export function useChoice(): ToastContextValue['choose'] {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useChoice must be used within ToastProvider');
  }
  return ctx.choose;
}
