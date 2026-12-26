import React, { useEffect, useState } from 'react';
import {
  ArrowRightLeft,
  Globe,
  KeyRound,
  Layers,
  Lock,
  LockOpen,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { PUBLIC_ENVIRONMENT_ID, useWorkspaceStore } from '../../store/useWorkspaceStore';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';
import {
  EnvironmentPasswordModal,
  EnvironmentPasswordModalMode,
} from './EnvironmentPasswordModal';

interface EnvironmentManagerModalProps {
  onClose: () => void;
  /** 由外部呼叫端（例如 Header）處理切換受保護環境時的解鎖視窗。 */
  onRequestSwitch?: (targetId: string) => void;
}

export const EnvironmentManagerModal: React.FC<EnvironmentManagerModalProps> = ({
  onClose,
  onRequestSwitch,
}) => {
  const { t } = useT();
  const toast = useToast();
  const environments = useWorkspaceStore((s) => s.environments);
  const activeEnvironmentId = useWorkspaceStore((s) => s.activeEnvironmentId);
  const createEnvironment = useWorkspaceStore((s) => s.createEnvironment);
  const renameEnvironment = useWorkspaceStore((s) => s.renameEnvironment);
  const deleteEnvironment = useWorkspaceStore((s) => s.deleteEnvironment);
  const switchEnvironment = useWorkspaceStore((s) => s.switchEnvironment);
  const closeCurrentEnvironment = useWorkspaceStore((s) => s.closeCurrentEnvironment);

  /** null 代表新增表單；字串代表正在檢視／編輯的環境 ID。 */
  const [selectedId, setSelectedId] = useState<string | null>(activeEnvironmentId);
  const [nameInput, setNameInput] = useState(() => {
    const found = environments.find((e) => e.id === activeEnvironmentId);
    return found?.name ?? '';
  });
  const [enableNewPassword, setEnableNewPassword] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [newConfirmPassword, setNewConfirmPassword] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pwModal, setPwModal] = useState<{
    mode: EnvironmentPasswordModalMode;
    envId: string;
    envName: string;
    deleteContents?: boolean;
  } | null>(null);

  const selectedEnv = selectedId
    ? environments.find((e) => e.id === selectedId) ?? null
    : null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !pwModal && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, pwModal]);

  const selectEnv = (envId: string | null) => {
    setSelectedId(envId);
    setIsDeleting(false);
    setEnableNewPassword(false);
    setNewPassword('');
    setNewConfirmPassword('');
    if (envId) {
      const target = environments.find((e) => e.id === envId);
      setNameInput(target?.name ?? '');
    } else {
      setNameInput('');
    }
  };

  const handleCreate = async () => {
    if (busy) return;
    const clean = nameInput.trim();
    if (!clean) {
      toast.error(t('env.opFailed', { error: '環境名稱不可為空白' }));
      return;
    }
    if (enableNewPassword) {
      if (newPassword.trim().length < 4) {
        toast.error(t('privacy.passwordTooShort'));
        return;
      }
      if (newPassword.trim() !== newConfirmPassword.trim()) {
        toast.error(t('privacy.passwordMismatch'));
        return;
      }
    }
    setBusy(true);
    try {
      const nextState = await createEnvironment(
        clean,
        enableNewPassword ? newPassword : undefined,
      );
      toast.success(t('env.createdToast', { name: clean }));
      const created = nextState.environments[nextState.environments.length - 1];
      if (created) {
        setSelectedId(created.id);
        setNameInput(created.name);
      }
      setEnableNewPassword(false);
      setNewPassword('');
      setNewConfirmPassword('');
    } catch (err) {
      toast.error(t('env.opFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async () => {
    if (!selectedEnv || selectedEnv.isDefault || busy) return;
    const clean = nameInput.trim();
    if (!clean) return;
    setBusy(true);
    try {
      await renameEnvironment(selectedEnv.id, clean);
      toast.success(t('env.renamedToast'));
    } catch (err) {
      toast.error(t('env.opFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const handleSwitchHere = async () => {
    if (!selectedEnv || selectedEnv.id === activeEnvironmentId || busy) return;
    if (onRequestSwitch) {
      onClose();
      onRequestSwitch(selectedEnv.id);
      return;
    }
    if (selectedEnv.hasPassword) {
      await closeCurrentEnvironment();
      setPwModal({
        mode: 'unlock',
        envId: selectedEnv.id,
        envName: selectedEnv.name,
      });
      return;
    }
    setBusy(true);
    try {
      await switchEnvironment(selectedEnv.id);
      toast.success(t('env.switchedToast', { name: selectedEnv.name }));
      onClose();
    } catch (err) {
      toast.error(t('env.opFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOption = async (deleteContents: boolean) => {
    if (!selectedEnv || selectedEnv.isDefault || busy) return;
    if (selectedEnv.hasPassword) {
      setPwModal({
        mode: 'delete',
        envId: selectedEnv.id,
        envName: selectedEnv.name,
        deleteContents,
      });
      return;
    }
    setBusy(true);
    try {
      await deleteEnvironment(selectedEnv.id, deleteContents);
      toast.success(t('env.deletedToast', { name: selectedEnv.name }));
      selectEnv(PUBLIC_ENVIRONMENT_ID);
    } catch (err) {
      toast.error(t('env.opFailed', { error: String(err) }));
    } finally {
      setBusy(false);
    }
  };

  const canRename = Boolean(
    selectedEnv &&
      !selectedEnv.isDefault &&
      (!selectedEnv.hasPassword || selectedEnv.id === activeEnvironmentId),
  );

  return (
    <div
      className="confirm-modal-backdrop"
      onClick={() => {
        if (!pwModal && !busy) onClose();
      }}
    >
      <div
        className="prompt-modal env-manager-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('env.manage')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="prompt-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Layers size={16} color="var(--text-sky)" />
            <h3>{t('env.manage')}</h3>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            disabled={busy}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="prompt-modal-body">
          <div className="prompt-library-pane">
            <div className="prompt-template-list">
              <button
                type="button"
                className={`prompt-template-card move-target ${selectedId === null ? 'selected' : ''}`}
                onClick={() => selectEnv(null)}
              >
                <Plus size={14} />
                <span>{t('env.create')}</span>
              </button>
              {environments.map((env) => (
                <button
                  key={env.id}
                  type="button"
                  className={`prompt-template-card move-target ${selectedId === env.id ? 'selected' : ''}`}
                  onClick={() => selectEnv(env.id)}
                >
                  {env.isDefault ? (
                    <Globe size={14} />
                  ) : env.hasPassword ? (
                    <Lock size={14} />
                  ) : (
                    <Layers size={14} />
                  )}
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {env.name}
                  </span>
                  {env.id === activeEnvironmentId && (
                    <span className="env-inline-badge is-active">{t('env.currentBadge')}</span>
                  )}
                  {env.hasPassword && env.id !== activeEnvironmentId && (
                    <span className="env-inline-badge is-locked">{t('env.protectedBadge')}</span>
                  )}
                </button>
              ))}
            </div>
          </div>

          <div className="prompt-editor-pane">
            {selectedId === null ? (
              <div className="env-editor-form">
                <label className="project-field">
                  <span>{t('env.nameLabel')}</span>
                  <input
                    type="text"
                    className="form-input"
                    autoFocus
                    placeholder={t('env.namePlaceholder')}
                    value={nameInput}
                    disabled={busy}
                    onChange={(e) => setNameInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        e.preventDefault();
                        void handleCreate();
                      }
                    }}
                  />
                </label>

                <div className="project-toggle-row">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={enableNewPassword}
                    aria-label={t('env.enablePasswordLabel')}
                    title={t('env.enablePasswordTooltip')}
                    className={`project-toggle-btn ${enableNewPassword ? 'is-private-on' : ''}`}
                    disabled={busy}
                    onClick={() => setEnableNewPassword((v) => !v)}
                  >
                    <Lock size={14} />
                    <span>{t('env.enablePasswordLabel')}</span>
                    <span className="project-toggle-track" aria-hidden="true">
                      <span className="project-toggle-thumb" />
                    </span>
                  </button>
                </div>

                {enableNewPassword && (
                  <>
                    <label className="project-field">
                      <span>{t('env.passwordLabel')}</span>
                      <input
                        type="password"
                        className="form-input"
                        autoComplete="new-password"
                        placeholder={t('env.passwordPlaceholder')}
                        value={newPassword}
                        disabled={busy}
                        onChange={(e) => setNewPassword(e.target.value)}
                      />
                    </label>
                    <label className="project-field">
                      <span>{t('env.confirmPasswordLabel')}</span>
                      <input
                        type="password"
                        className="form-input"
                        autoComplete="new-password"
                        placeholder={t('env.passwordPlaceholder')}
                        value={newConfirmPassword}
                        disabled={busy}
                        onChange={(e) => setNewConfirmPassword(e.target.value)}
                      />
                    </label>
                  </>
                )}

                <p className="privacy-prefs-footnote">{t('env.noticeL1')}</p>

                <div className="env-editor-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !nameInput.trim()}
                    onClick={() => void handleCreate()}
                  >
                    <Plus size={14} />
                    <span>{t('env.create')}</span>
                  </button>
                </div>
              </div>
            ) : selectedEnv?.isDefault ? (
              <div className="env-editor-form">
                <div className="env-detail-title">
                  <Globe size={18} color="var(--text-sky)" />
                  <h4>{selectedEnv.name}</h4>
                  <span className="env-inline-badge is-active">{t('env.defaultBadge')}</span>
                </div>
                <p className="env-detail-meta">
                  {t('env.projectCount', { count: selectedEnv.projectCount })}
                </p>
                <p className="privacy-prefs-footnote">{t('env.publicDesc')}</p>
                {selectedEnv.id !== activeEnvironmentId && (
                  <div className="env-editor-actions">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void handleSwitchHere()}
                    >
                      <ArrowRightLeft size={14} />
                      <span>{t('env.switchToThisBtn')}</span>
                    </button>
                  </div>
                )}
              </div>
            ) : selectedEnv ? (
              <div className="env-editor-form">
                <div className="env-detail-title">
                  {selectedEnv.hasPassword ? (
                    <Lock size={16} color="var(--text-amber)" />
                  ) : (
                    <Layers size={16} color="var(--text-sky)" />
                  )}
                  <h4>{selectedEnv.name}</h4>
                  <span
                    className={`env-inline-badge ${
                      selectedEnv.hasPassword ? 'is-locked' : ''
                    }`}
                  >
                    {t(selectedEnv.hasPassword ? 'env.protectedBadge' : 'env.noPasswordBadge')}
                  </span>
                  <span className="env-detail-meta" style={{ marginLeft: 'auto' }}>
                    {t('env.projectCount', { count: selectedEnv.projectCount })}
                  </span>
                </div>

                <label className="project-field">
                  <span>{t('env.nameLabel')}</span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      className="form-input"
                      value={nameInput}
                      disabled={busy || !canRename}
                      onChange={(e) => setNameInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={
                        busy ||
                        !canRename ||
                        !nameInput.trim() ||
                        nameInput.trim() === selectedEnv.name
                      }
                      onClick={() => void handleRename()}
                    >
                      {t('workspace.save')}
                    </button>
                  </div>
                </label>

                {!canRename && (
                  <p className="privacy-prefs-hint">{t('env.protectedRenameHint')}</p>
                )}

                <div className="env-section-box">
                  <div className="env-editor-actions">
                    {selectedEnv.id !== activeEnvironmentId && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={busy}
                        onClick={() => void handleSwitchHere()}
                      >
                        <ArrowRightLeft size={14} />
                        <span>{t('env.switchToThisBtn')}</span>
                      </button>
                    )}

                    {selectedEnv.hasPassword ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={busy}
                          onClick={() =>
                            setPwModal({
                              mode: 'change',
                              envId: selectedEnv.id,
                              envName: selectedEnv.name,
                            })
                          }
                        >
                          <KeyRound size={14} />
                          <span>{t('env.changePasswordBtn')}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={busy}
                          onClick={() =>
                            setPwModal({
                              mode: 'remove',
                              envId: selectedEnv.id,
                              envName: selectedEnv.name,
                            })
                          }
                        >
                          <LockOpen size={14} />
                          <span>{t('env.removePasswordBtn')}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={busy}
                        onClick={() =>
                          setPwModal({
                            mode: 'set',
                            envId: selectedEnv.id,
                            envName: selectedEnv.name,
                          })
                        }
                      >
                        <Lock size={14} />
                        <span>{t('env.setPasswordBtn')}</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="env-delete-box">
                  {!isDeleting ? (
                    <button
                      type="button"
                      className="btn btn-secondary env-delete-trigger"
                      disabled={busy}
                      onClick={() => setIsDeleting(true)}
                    >
                      <Trash2 size={14} />
                      <span>{t('env.deleteTitle')}</span>
                    </button>
                  ) : (
                    <div className="env-delete-confirm">
                      <p>{t('env.deleteMessage', { name: selectedEnv.name })}</p>
                      <div className="env-editor-actions">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={busy}
                          onClick={() => void handleDeleteOption(false)}
                        >
                          {t('env.deleteKeepBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={busy}
                          onClick={() => void handleDeleteOption(true)}
                        >
                          {t('env.deleteAllBtn')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={busy}
                          onClick={() => setIsDeleting(false)}
                        >
                          {t('common.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <p className="privacy-prefs-footnote">
                  {t('env.noticeL1')} {t('env.resetNotice')}
                </p>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {pwModal && (
        <EnvironmentPasswordModal
          mode={pwModal.mode}
          environmentId={pwModal.envId}
          environmentName={pwModal.envName}
          deleteContents={pwModal.deleteContents}
          onSuccess={() => {
            if (pwModal.mode === 'delete') {
              selectEnv(PUBLIC_ENVIRONMENT_ID);
            } else if (pwModal.mode === 'unlock') {
              onClose();
            }
          }}
          onCancel={() => {
            if (pwModal.mode === 'unlock') {
              toast.info(t('env.cancelReturnPublicToast'));
            }
          }}
          onClose={() => setPwModal(null)}
        />
      )}
    </div>
  );
};
