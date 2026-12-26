import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, Info, KeyRound, Lock, ShieldAlert, Trash2, X } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

export type EnvironmentPasswordModalMode = 'unlock' | 'set' | 'change' | 'remove' | 'delete';

interface EnvironmentPasswordModalProps {
  mode: EnvironmentPasswordModalMode;
  environmentId: string;
  environmentName: string;
  deleteContents?: boolean;
  onSuccess?: () => void;
  onCancel?: () => void;
  onClose: () => void;
}

/** 單一環境的密碼解鎖、設定、變更、移除與刪除驗證視窗。 */
export const EnvironmentPasswordModal: React.FC<EnvironmentPasswordModalProps> = ({
  mode,
  environmentId,
  environmentName,
  deleteContents = false,
  onSuccess,
  onCancel,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const switchEnvironment = useWorkspaceStore((s) => s.switchEnvironment);
  const setEnvironmentPassword = useWorkspaceStore((s) => s.setEnvironmentPassword);
  const changeEnvironmentPassword = useWorkspaceStore((s) => s.changeEnvironmentPassword);
  const removeEnvironmentPassword = useWorkspaceStore((s) => s.removeEnvironmentPassword);
  const deleteEnvironment = useWorkspaceStore((s) => s.deleteEnvironment);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [oldPassword, setOldPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showForgot, setShowForgot] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleCancel = () => {
    if (busy) return;
    onCancel?.();
    onClose();
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onCancel?.();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onCancel, onClose]);

  const title = (() => {
    switch (mode) {
      case 'unlock':
        return t('env.modalUnlockTitle', { name: environmentName });
      case 'set':
        return t('env.modalSetTitle', { name: environmentName });
      case 'change':
        return t('env.modalChangeTitle', { name: environmentName });
      case 'remove':
        return t('env.modalRemoveTitle', { name: environmentName });
      case 'delete':
        return t('env.modalDeleteTitle', { name: environmentName });
    }
  })();

  const submitLabel = (() => {
    switch (mode) {
      case 'unlock':
        return t('env.modalUnlockSubmit');
      case 'set':
        return t('env.modalSetSubmit');
      case 'change':
        return t('env.modalChangeSubmit');
      case 'remove':
        return t('env.modalRemoveSubmit');
      case 'delete':
        return t('env.modalDeleteSubmit');
    }
  })();

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setError(null);

    if (mode === 'set' || mode === 'change') {
      if (mode === 'change' && !oldPassword.trim()) {
        setError(t('privacy.passwordTooShort'));
        return;
      }
      if (password.trim().length < 4) {
        setError(t('privacy.passwordTooShort'));
        return;
      }
      if (password.trim() !== confirmPassword.trim()) {
        setError(t('privacy.passwordMismatch'));
        return;
      }
    } else if (!password.trim()) {
      setError(t('privacy.passwordTooShort'));
      return;
    }

    setBusy(true);
    try {
      if (mode === 'unlock') {
        await switchEnvironment(environmentId, password);
        toast.success(t('env.switchedToast', { name: environmentName }));
      } else if (mode === 'set') {
        await setEnvironmentPassword(environmentId, password);
        toast.success(t('env.passwordSetToast', { name: environmentName }));
      } else if (mode === 'change') {
        await changeEnvironmentPassword(environmentId, oldPassword, password);
        toast.success(t('env.passwordChangedToast', { name: environmentName }));
      } else if (mode === 'remove') {
        await removeEnvironmentPassword(environmentId, password);
        toast.success(t('env.passwordRemovedToast', { name: environmentName }));
      } else {
        await deleteEnvironment(environmentId, deleteContents, password);
        toast.success(t('env.deletedToast', { name: environmentName }));
      }
      onSuccess?.();
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !isImeComposing(e)) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const inputType = showPassword ? 'text' : 'password';

  return (
    <div
      className="confirm-modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        handleCancel();
      }}
    >
      <div
        className="confirm-modal privacy-lock-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header privacy-lock-header">
          {mode === 'delete' ? (
            <Trash2 size={18} color="var(--text-red)" />
          ) : mode === 'change' ? (
            <KeyRound size={18} color="var(--text-sky)" />
          ) : (
            <Lock size={18} color="var(--text-amber)" />
          )}
          <h3>{title}</h3>
          <button
            type="button"
            className="toast-close-btn privacy-lock-close"
            disabled={busy}
            onClick={handleCancel}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <form className="privacy-lock-form" onSubmit={(e) => void handleSubmit(e)}>
          {mode === 'unlock' && (
            <div className="privacy-notice-box" role="note">
              <Info size={15} className="privacy-notice-icon" />
              <div className="privacy-notice-text">
                <p>{t('env.modalUnlockHint', { name: environmentName })}</p>
              </div>
            </div>
          )}

          {mode === 'set' && (
            <div className="privacy-notice-box" role="note">
              <ShieldAlert size={15} className="privacy-notice-icon" />
              <div className="privacy-notice-text">
                <p>{t('env.noticeL1')}</p>
                <p>{t('env.resetNotice')}</p>
              </div>
            </div>
          )}

          {mode === 'change' && (
            <label className="project-field">
              <span>{t('env.oldPasswordLabel')}</span>
              <input
                type={inputType}
                className="form-input"
                autoFocus
                autoComplete="current-password"
                value={oldPassword}
                disabled={busy}
                onChange={(e) => setOldPassword(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </label>
          )}

          <label className="project-field">
            <span>{t(mode === 'change' ? 'env.newPasswordLabel' : 'env.passwordLabel')}</span>
            <div className="privacy-password-row">
              <input
                type={inputType}
                className="form-input"
                autoFocus={mode !== 'change'}
                autoComplete={mode === 'set' || mode === 'change' ? 'new-password' : 'current-password'}
                placeholder={mode === 'set' || mode === 'change' ? t('env.passwordPlaceholder') : undefined}
                value={password}
                disabled={busy}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
              <button
                type="button"
                className="btn btn-secondary privacy-toggle-vis"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={t(showPassword ? 'privacy.hidePassword' : 'privacy.showPassword')}
                title={t(showPassword ? 'privacy.hidePassword' : 'privacy.showPassword')}
              >
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </label>

          {(mode === 'set' || mode === 'change') && (
            <label className="project-field">
              <span>
                {t(mode === 'change' ? 'env.confirmNewPasswordLabel' : 'env.confirmPasswordLabel')}
              </span>
              <input
                type={inputType}
                className="form-input"
                autoComplete="new-password"
                placeholder={t('env.passwordPlaceholder')}
                value={confirmPassword}
                disabled={busy}
                onChange={(e) => setConfirmPassword(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </label>
          )}

          {error && (
            <p className="media-error" role="alert">
              {error}
            </p>
          )}

          {(mode === 'unlock' || mode === 'change' || mode === 'remove' || mode === 'delete') && (
            <div className="privacy-forgot-wrap">
              <button
                type="button"
                className="privacy-forgot-btn"
                onClick={() => setShowForgot((v) => !v)}
              >
                <Info size={13} />
                <span>{t('privacy.forgotPassword')}</span>
              </button>
              {showForgot && <p className="privacy-forgot-tip">{t('env.resetNotice')}</p>}
            </div>
          )}

          <div className="confirm-modal-actions">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={handleCancel}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className={`btn ${mode === 'delete' ? 'btn-danger' : 'btn-primary'}`}
              disabled={busy}
            >
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
