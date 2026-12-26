import {
  Archive,
  Check,
  CheckCircle2,
  Download,
  Keyboard,
  Laptop,
  Lock,
  LockOpen,
  Monitor,
  Moon,
  Palette,
  SlidersHorizontal,
  Sun,
  Upload,
  Zap,
} from 'lucide-react';
import React, { useState } from 'react';
import { GufoServerConfig } from '../types';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { ThemeMode, translate } from '../utils/i18n';
import { IDLE_UNLOAD_PRESETS } from '../utils/idleSchedule';
import { resolveFallbackProjectTab } from '../utils/workspaceTabPrefs';
import { useToast } from './ToastProvider';
import { BackupModalTab, BackupRestoreModal } from './workspace/BackupRestoreModal';
import { PrivacyLockModal, PrivacyLockModalMode } from './workspace/PrivacyLockModal';

const PRIVACY_AUTO_LOCK_PRESETS = [0, 5, 15, 30, 60] as const;

type PreferenceField =
  | 'auto_open_gui'
  | 'auto_start_server'
  | 'sidecar_on_demand_wake'
  | 'sidecar_idle_unload_minutes';

interface PreferencesViewProps {
  form: GufoServerConfig;
  prefSaved: boolean;
  onPreferenceChange: <K extends PreferenceField>(field: K, value: GufoServerConfig[K]) => void;
}

const THEME_OPTIONS: Array<{ mode: ThemeMode; labelKey: 'prefs.themeDark' | 'prefs.themeLight' | 'prefs.themeSystem'; icon: React.ReactNode }> = [
  { mode: 'dark', labelKey: 'prefs.themeDark', icon: <Moon size={15} /> },
  { mode: 'light', labelKey: 'prefs.themeLight', icon: <Sun size={15} /> },
  { mode: 'system', labelKey: 'prefs.themeSystem', icon: <Monitor size={15} /> },
];

export const PreferencesView: React.FC<PreferencesViewProps> = ({
  form,
  prefSaved,
  onPreferenceChange,
}) => {
  const themeMode = useStudioStore((s) => s.themeMode);
  const setThemeMode = useStudioStore((s) => s.setThemeMode);
  const locale = useStudioStore((s) => s.locale);
  const toast = useToast();
  const privacyStatus = useWorkspaceStore((s) => s.privacyStatus);
  const lockPrivacy = useWorkspaceStore((s) => s.lockPrivacy);
  const updatePrivacySettings = useWorkspaceStore((s) => s.updatePrivacySettings);
  const [privacyModalMode, setPrivacyModalMode] = useState<PrivacyLockModalMode | null>(null);
  const [privacySaving, setPrivacySaving] = useState(false);
  const [backupModalTab, setBackupModalTab] = useState<BackupModalTab | null>(null);

  const handlePrivacySettingChange = async (autoLockMinutes: number, lockOnMinimize: boolean) => {
    setPrivacySaving(true);
    try {
      await updatePrivacySettings(autoLockMinutes, lockOnMinimize);
      toast.success(translate(locale, 'privacy.settingsSaved'));
    } catch (err: unknown) {
      toast.error(translate(locale, 'privacy.settingsSaveFailed', { error: String(err) }));
    } finally {
      setPrivacySaving(false);
    }
  };

  const handleLockNow = () => {
    void lockPrivacy().then(() => {
      const st = useStudioStore.getState();
      const fallback = resolveFallbackProjectTab(
        st.activeTab,
        useWorkspaceStore.getState().generalTabPrefs,
      );
      if (fallback !== st.activeTab) st.setActiveTab(fallback);
      toast.info(translate(locale, 'privacy.lockedToast'));
    });
  };

  return (
    <>
      <div className="config-card">
        <div className="card-title">
          <Palette size={18} color="var(--text-sky)" />
          <span>{translate(locale, 'prefs.appearanceTitle')}</span>
        </div>
        <div className="card-subtitle">{translate(locale, 'prefs.appearanceDesc')}</div>

        <div className="form-grid" style={{ gap: 18 }}>
          <div>
            <div className="form-label" style={{ marginBottom: 8 }}>
              {translate(locale, 'prefs.themeLabel')}
            </div>
            <div className="prefs-segmented-group" role="group" aria-label={translate(locale, 'prefs.themeLabel')}>
              {THEME_OPTIONS.map((opt) => {
                const active = themeMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    className={`prefs-segmented-btn ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() => setThemeMode(opt.mode)}
                  >
                    {opt.icon}
                    <span>{translate(locale, opt.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <SlidersHorizontal size={18} color="var(--text-green)" />
          <span>系統啟動偏好設定 (Startup Preferences)</span>
          {prefSaved && (
            <span
              style={{
                fontSize: 12,
                color: 'var(--text-green)',
                fontWeight: 500,
                marginLeft: 'auto',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <Check size={14} /> 已自動儲存偏好
            </span>
          )}
        </div>
        <div className="card-subtitle">
          這些偏好設定隨時皆可直接切換（開關變更時立即自動儲存生效，無須停止伺服器）。
        </div>

        <div className="form-grid single-col" style={{ gap: 14 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '14px 18px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-color)',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                啟動後自動顯示主視窗 (Open GUI on Startup)
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                預設開啟。若關閉，應用程式啟動時將自動縮小隱藏於系統匣 (Tray)，點擊右下角系統匣圖示即可隨時喚出主視窗。
              </div>
            </div>
            <input
              type="checkbox"
              style={{ width: 20, height: 20, cursor: 'pointer', accentColor: 'var(--accent-emerald)', marginLeft: 16 }}
              checked={form.auto_open_gui}
              onChange={(e) => onPreferenceChange('auto_open_gui', e.target.checked)}
            />
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '14px 18px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-color)',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                啟動後自動開啟推論伺服器 (Auto-start Server on Startup)
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                應用程式啟動完成後，立即自動加載指定模型並在背景運行 Gufo 推理引擎 (預設 Port {form.port})。
              </div>
            </div>
            <input
              type="checkbox"
              style={{ width: 20, height: 20, cursor: 'pointer', accentColor: 'var(--accent-emerald)', marginLeft: 16 }}
              checked={form.auto_start_server}
              onChange={(e) => onPreferenceChange('auto_start_server', e.target.checked)}
            />
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Zap size={18} color="var(--text-sky)" />
          <span>{translate(locale, 'uma.title')}</span>
        </div>
        <div className="card-subtitle">{translate(locale, 'uma.desc')}</div>

        <div className="form-grid single-col" style={{ gap: 14 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '14px 18px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-color)',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                {translate(locale, 'uma.wakeLabel')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                {translate(locale, 'uma.wakeDesc')}
              </div>
            </div>
            <input
              type="checkbox"
              aria-label={translate(locale, 'uma.wakeLabel')}
              style={{ width: 20, height: 20, cursor: 'pointer', accentColor: 'var(--accent-cyan)', marginLeft: 16 }}
              checked={form.sidecar_on_demand_wake ?? true}
              onChange={(e) => onPreferenceChange('sidecar_on_demand_wake', e.target.checked)}
            />
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: '14px 18px',
              backgroundColor: 'var(--bg-primary)',
              borderRadius: 'var(--radius-sm)',
              border: '1px solid var(--border-color)',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                {translate(locale, 'uma.idleLabel')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                {translate(locale, 'uma.idleDesc')}
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              {IDLE_UNLOAD_PRESETS.map((minutes) => {
                const current = form.sidecar_idle_unload_minutes ?? 0;
                const active = current === minutes;
                return (
                  <button
                    key={minutes}
                    type="button"
                    className={`btn ${active ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ fontSize: 12, padding: '5px 12px' }}
                    aria-pressed={active}
                    onClick={() => onPreferenceChange('sidecar_idle_unload_minutes', minutes)}
                  >
                    {minutes === 0 ? translate(locale, 'uma.presetOff') : `${minutes}m`}
                  </button>
                );
              })}
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  marginLeft: 'auto',
                  fontSize: 12,
                  color: 'var(--text-muted)',
                }}
              >
                <span>{translate(locale, 'uma.customMinutes')}</span>
                <input
                  type="number"
                  className="form-input"
                  aria-label={translate(locale, 'uma.customMinutes')}
                  min={0}
                  max={1440}
                  step={1}
                  style={{ width: 84, padding: '4px 8px', fontSize: 12.5 }}
                  value={form.sidecar_idle_unload_minutes ?? 0}
                  onChange={(e) => {
                    const parsed = parseInt(e.target.value, 10);
                    const clamped = Number.isFinite(parsed)
                      ? Math.max(0, Math.min(1440, parsed))
                      : 0;
                    onPreferenceChange('sidecar_idle_unload_minutes', clamped);
                  }}
                />
              </label>
            </div>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          {privacyStatus.unlocked ? (
            <LockOpen size={18} color="var(--text-amber)" />
          ) : (
            <Lock size={18} color="var(--text-sky)" />
          )}
          <span>{translate(locale, 'privacy.prefsTitle')}</span>
          <span
            className="privacy-status-pill"
            data-unlocked={privacyStatus.unlocked ? 'true' : 'false'}
          >
            {translate(
              locale,
              privacyStatus.unlocked
                ? 'privacy.statusUnlocked'
                : privacyStatus.configured
                ? 'privacy.statusLocked'
                : 'privacy.statusUnconfigured',
            )}
          </span>
        </div>
        <div className="card-subtitle">{translate(locale, 'privacy.prefsDesc')}</div>

        <div className="form-grid single-col" style={{ gap: 14 }}>
          <div className="privacy-prefs-actions">
            {privacyStatus.unlocked ? (
              <>
                <button type="button" className="btn btn-secondary" onClick={handleLockNow}>
                  <Lock size={14} />
                  <span>{translate(locale, 'privacy.lockNowButton')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setPrivacyModalMode('change')}
                >
                  <span>{translate(locale, 'privacy.changePasswordBtn')}</span>
                </button>
              </>
            ) : privacyStatus.configured ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setPrivacyModalMode('unlock')}
              >
                <LockOpen size={14} />
                <span>{translate(locale, 'privacy.unlockButton')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setPrivacyModalMode('setup')}
              >
                <Lock size={14} />
                <span>{translate(locale, 'privacy.setupButton')}</span>
              </button>
            )}
          </div>

          {!privacyStatus.unlocked && (
            <p className="privacy-prefs-hint">{translate(locale, 'privacy.unlockToAdjustHint')}</p>
          )}

          {privacyStatus.unlocked && (
            <>
              <div className="privacy-prefs-row privacy-prefs-row-col">
                <div>
                  <div className="privacy-prefs-row-title">
                    {translate(locale, 'privacy.autoLockLabel')}
                  </div>
                  <div className="privacy-prefs-row-desc">
                    {translate(locale, 'privacy.autoLockDesc')}
                  </div>
                </div>
                <div className="privacy-preset-group">
                  {PRIVACY_AUTO_LOCK_PRESETS.map((minutes) => {
                    const active = privacyStatus.autoLockMinutes === minutes;
                    return (
                      <button
                        key={minutes}
                        type="button"
                        disabled={privacySaving}
                        className={`btn ${active ? 'btn-primary' : 'btn-secondary'}`}
                        style={{ fontSize: 12, padding: '5px 12px' }}
                        aria-pressed={active}
                        onClick={() =>
                          void handlePrivacySettingChange(minutes, privacyStatus.lockOnMinimize)
                        }
                      >
                        {minutes === 0 ? translate(locale, 'uma.presetOff') : `${minutes}m`}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="privacy-prefs-row">
                <div>
                  <div className="privacy-prefs-row-title">
                    {translate(locale, 'privacy.lockOnMinimizeLabel')}
                  </div>
                  <div className="privacy-prefs-row-desc">
                    {translate(locale, 'privacy.lockOnMinimizeDesc')}
                  </div>
                </div>
                <input
                  type="checkbox"
                  aria-label={translate(locale, 'privacy.lockOnMinimizeLabel')}
                  disabled={privacySaving}
                  style={{ width: 20, height: 20, cursor: 'pointer', accentColor: 'var(--accent-amber)', marginLeft: 16 }}
                  checked={privacyStatus.lockOnMinimize}
                  onChange={(e) =>
                    void handlePrivacySettingChange(
                      privacyStatus.autoLockMinutes,
                      e.target.checked,
                    )
                  }
                />
              </div>
            </>
          )}

          <p className="privacy-prefs-footnote">
            {translate(locale, 'privacy.l1Notice')} {translate(locale, 'privacy.resetNotice')}
          </p>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Archive size={18} color="var(--text-sky)" />
          <span>{translate(locale, 'backup.prefsTitle')}</span>
        </div>
        <div className="card-subtitle">{translate(locale, 'backup.prefsDesc')}</div>

        <div className="privacy-prefs-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setBackupModalTab('export')}
          >
            <Download size={14} />
            <span>{translate(locale, 'backup.prefsExportBtn')}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setBackupModalTab('restore')}
          >
            <Upload size={14} />
            <span>{translate(locale, 'backup.prefsRestoreBtn')}</span>
          </button>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Keyboard size={18} color="var(--text-purple)" />
          <span>{translate(locale, 'prefs.shortcutsTitle')}</span>
        </div>
        <div className="card-subtitle">{translate(locale, 'prefs.shortcutsDesc')}</div>

        <div className="prefs-shortcut-grid">
          <div className="prefs-shortcut-item">
            <kbd className="cmd-palette-kbd">Ctrl + K</kbd>
            <span>{translate(locale, 'header.commandPalette')}</span>
          </div>
          <div className="prefs-shortcut-item">
            <kbd className="cmd-palette-kbd">Ctrl + Shift + L</kbd>
            <span>{translate(locale, 'privacy.shortcutLabel')}</span>
          </div>
          <div className="prefs-shortcut-item">
            <kbd className="cmd-palette-kbd">Alt + 0 ~ 9</kbd>
            <span>
              {locale === 'en'
                ? 'Switch tabs (Project overview / Chat / Image / Audio / Music / Code / Writing / RAG / Config / Logs)'
                : '快速切換分頁（專案總覽 / 對話 / 生圖 / 語音 / 音樂 / 程式 / 文本 / 知識庫 / 配置 / 日誌）'}
            </span>
          </div>
          <div className="prefs-shortcut-item">
            <kbd className="cmd-palette-kbd">Ctrl + \</kbd>
            <span>
              {locale === 'en'
                ? 'Toggle Chat / Code split view'
                : '切換對話與程式工作台雙欄並排模式'}
            </span>
          </div>
          <div className="prefs-shortcut-item">
            <kbd className="cmd-palette-kbd">Esc</kbd>
            <span>{locale === 'en' ? 'Close open dialogs or Command Palette' : '關閉開啟中的對話框或命令面板'}</span>
          </div>
        </div>
      </div>

      <div className="config-card">
        <div className="card-title">
          <Laptop size={18} color="var(--text-sky)" />
          <span>視窗位置與便攜環境 (Window &amp; Environment)</span>
        </div>
        <div className="card-subtitle">
          Gufo Studio 已啟用視窗狀態智慧記憶與免安裝便攜架構。
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, color: 'var(--text-secondary)' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <CheckCircle2 size={16} color="var(--text-green)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>多螢幕智慧還原</strong>：系統會自動記住上次關閉或隱藏至系統匣時的視窗座標與大小；若偵測到外接螢幕拔除或座標超出顯示範圍，會自動安全回退至第一個螢幕（主螢幕）中央。
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
            <CheckCircle2 size={16} color="var(--text-green)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>
              <strong>綠色便攜設計</strong>：所有配置檔案（<code>gufo-studio.config.json</code> 與 <code>gufo-studio.window.json</code>）皆存放於執行檔同層工作目錄（若安裝目錄唯讀則自動改存使用者資料目錄），複製資料夾即可隨身攜帶使用。
            </div>
          </div>
        </div>
      </div>

      {privacyModalMode && (
        <PrivacyLockModal mode={privacyModalMode} onClose={() => setPrivacyModalMode(null)} />
      )}

      <BackupRestoreModal
        open={backupModalTab !== null}
        initialTab={backupModalTab ?? 'export'}
        initialScope="all"
        onClose={() => setBackupModalTab(null)}
      />
    </>
  );
};
