import React, { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { Eye, EyeOff, Loader2, Lock } from 'lucide-react';
import { selectActiveEnvironment, useWorkspaceStore } from '../../store/useWorkspaceStore';
import { hasEnvironmentWork, subscribeEnvironmentWork } from '../../utils/environmentWork';
import { useT } from '../../utils/useI18n';

interface EnvironmentCoverProps {
  /** 放棄進行中的工作並退回「公開」。 */
  onLeave: () => void;
}

/**
 * 自動上鎖時若有工作進行中，以不透明的密碼畫面遮住全部內容，環境與工作台維持開啟。
 * 同時向後端回報是否有工作，讓視窗最小化時由後端決定要遮住或關閉環境。
 */
export const EnvironmentCover: React.FC<EnvironmentCoverProps> = ({ onLeave }) => {
  const covered = useWorkspaceStore((s) => s.environmentCovered);

  useEffect(() => {
    // 逐一送出，避免後送出的狀態先抵達
    let queue: Promise<unknown> = Promise.resolve();
    const report = () => {
      const busy = hasEnvironmentWork();
      queue = queue
        .then(() => invoke('environment_set_busy', { busy }))
        .catch((err: unknown) => console.error('回報工作狀態失敗:', err));
    };
    report();
    return subscribeEnvironmentWork(report);
  }, []);

  return covered ? createPortal(<CoverScreen onLeave={onLeave} />, document.body) : null;
};

const CoverScreen: React.FC<EnvironmentCoverProps> = ({ onLeave }) => {
  const { t } = useT();
  const name = useWorkspaceStore((s) => selectActiveEnvironment(s).name);
  const uncoverEnvironment = useWorkspaceStore((s) => s.uncoverEnvironment);
  const working = useSyncExternalStore(subscribeEnvironmentWork, hasEnvironmentWork);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    document.body.classList.add('environment-covered');
    // 底下的快捷鍵與對話框都在 window 監聽，不可在遮住時觸發
    const blockKeys = (e: KeyboardEvent) => e.stopPropagation();
    // 生成完成後可能自動播放語音，遮住時不可播出內容
    const pause = (e: Event) => {
      if (e.target instanceof HTMLMediaElement) e.target.pause();
    };
    document.querySelectorAll<HTMLMediaElement>('audio, video').forEach((el) => el.pause());
    window.addEventListener('keydown', blockKeys, true);
    document.addEventListener('play', pause, true);
    return () => {
      document.body.classList.remove('environment-covered');
      window.removeEventListener('keydown', blockKeys, true);
      document.removeEventListener('play', pause, true);
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !password.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await uncoverEnvironment(password);
    } catch (err: unknown) {
      setError(String(err));
      setPassword('');
      setBusy(false);
    }
  };

  const title = t('env.coverTitle', { name });

  return (
    <div className="environment-cover">
      <div
        className="confirm-modal privacy-lock-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="confirm-modal-header privacy-lock-header">
          <Lock size={18} color="var(--text-amber)" />
          <h3>{title}</h3>
        </div>
        <form className="privacy-lock-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="environment-cover-status" role="status">
            {working && <Loader2 size={14} className="spin" />}
            <span>{t(working ? 'env.coverWorking' : 'env.coverDone')}</span>
          </div>
          <label className="project-field">
            <span>{t('env.passwordLabel')}</span>
            <div className="privacy-password-row">
              <input
                type={showPassword ? 'text' : 'password'}
                className="form-input"
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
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
          {error && (
            <p className="media-error" role="alert">
              {error}
            </p>
          )}
          <div className="confirm-modal-actions">
            <button type="button" className="btn btn-secondary" onClick={onLeave}>
              {t(working ? 'env.coverStopAndLeave' : 'env.coverLeave')}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy || !password.trim()}>
              {t('env.coverSubmit')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
