import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, Info, KeyRound, Lock, ShieldAlert, X } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

export type PrivacyLockModalMode = 'setup' | 'unlock' | 'change';

interface PrivacyLockModalProps {
  mode: PrivacyLockModalMode;
  onSuccess?: () => void;
  onClose: () => void;
}

/** 隱私專案（L1）統一主密碼設定、解鎖與變更視窗。 */
export const PrivacyLockModal: React.FC<PrivacyLockModalProps> = ({
  mode,
  onSuccess,
  onClose,
}) => {
  const { t } = useT();
  const toast = useToast();
  const hasPrivateProjects = useWorkspaceStore((s) => s.privacyStatus.hasPrivateProjects);
  const setupPrivacyPassword = useWorkspaceStore((s) => s.setupPrivacyPassword);
  const unlockPrivacy = useWorkspaceStore((s) => s.unlockPrivacy);
  const changePrivacyPassword = useWorkspaceStore((s) => s.changePrivacyPassword);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [oldPassword, setOldPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showForgot, setShowForgot] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const titleKey =
    mode === 'setup'
      ? 'privacy.modalSetupTitle'
      : mode === 'change'
      ? 'privacy.modalChangeTitle'
      : 'privacy.modalUnlockTitle';

  const submitKey =
    mode === 'setup'
      ? 'privacy.setupSubmit'
      : mode === 'change'
      ? 'privacy.changeSubmit'
      : 'privacy.unlockSubmit';

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setError(null);

    if (mode === 'setup') {
      if (password.trim().length < 4) {
        setError(t('privacy.passwordTooShort'));
        return;
      }
      if (password.trim() !== confirmPassword.trim()) {
        setError(t('privacy.passwordMismatch'));
        return;
      }
    } else if (mode === 'change') {
      if (!oldPassword.trim()) {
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
      if (mode === 'setup') {
        await setupPrivacyPassword(password);
        toast.success(t('privacy.setupSuccess'));
      } else if (mode === 'change') {
        await changePrivacyPassword(oldPassword, password);
        toast.success(t('privacy.changeSuccess'));
      } else {
        await unlockPrivacy(password);
        toast.success(t('privacy.unlockSuccess'));
      }
      onSuccess?.();
      onClose();
    } catch (err: unknown) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') {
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
        if (!busy) onClose();
      }}
    >
      <div
        className="confirm-modal privacy-lock-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t(titleKey)}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header privacy-lock-header">
          {mode === 'change' ? (
            <KeyRound size={18} color="var(--text-sky)" />
          ) : (
            <Lock size={18} color="var(--text-amber)" />
          )}
          <h3>{t(titleKey)}</h3>
          <button
            type="button"
            className="toast-close-btn privacy-lock-close"
            disabled={busy}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <form className="privacy-lock-form" onSubmit={(e) => void handleSubmit(e)}>
          {mode === 'setup' && (
            <div className="privacy-notice-box" role="note">
              <ShieldAlert size={15} className="privacy-notice-icon" />
              <div className="privacy-notice-text">
                {hasPrivateProjects && (
                  <p className="privacy-reconfigure-line">{t('privacy.reconfigureNotice')}</p>
                )}
                <p>{t('privacy.l1Notice')}</p>
                <p>{t('privacy.resetNotice')}</p>
              </div>
            </div>
          )}

          {mode === 'change' && (
            <label className="project-field">
              <span>{t('privacy.oldPasswordLabel')}</span>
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
            <span>{t(mode === 'change' ? 'privacy.newPasswordLabel' : 'privacy.passwordLabel')}</span>
            <div className="privacy-password-row">
              <input
                type={inputType}
                className="form-input"
                autoFocus={mode !== 'change'}
                autoComplete={mode === 'unlock' ? 'current-password' : 'new-password'}
                placeholder={mode === 'unlock' ? undefined : t('privacy.passwordPlaceholder')}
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

          {(mode === 'setup' || mode === 'change') && (
            <label className="project-field">
              <span>
                {t(
                  mode === 'change'
                    ? 'privacy.confirmNewPasswordLabel'
                    : 'privacy.confirmPasswordLabel',
                )}
              </span>
              <input
                type={inputType}
                className="form-input"
                autoComplete="new-password"
                placeholder={t('privacy.passwordPlaceholder')}
                value={confirmPassword}
                disabled={busy}
                onChange={(e) => setConfirmPassword(e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
            </label>
          )}

          {error && (
            <p className="privacy-lock-error" role="alert">
              {error}
            </p>
          )}

          {mode === 'unlock' && (
            <div className="privacy-forgot-area">
              <button
                type="button"
                className="privacy-forgot-link"
                onClick={() => setShowForgot((v) => !v)}
              >
                <Info size={13} />
                <span>{t('privacy.forgotPassword')}</span>
              </button>
              {showForgot && (
                <div className="privacy-notice-box" role="note">
                  <p>{t('privacy.resetNotice')}</p>
                </div>
              )}
            </div>
          )}

          <div className="confirm-modal-actions">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {t(submitKey)}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
