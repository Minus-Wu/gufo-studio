import type { ReactNode } from 'react';
import { Pencil, Undo2 } from 'lucide-react';
import { useSettingsPage } from '../utils/settingsPage';
import { useT } from '../utils/useI18n';

/**
 * 固定在捲動區底部的儲存列，`children` 放該頁的儲存按鈕。
 * sticky 只在父元素範圍內有效，因此要放在整頁內容的最後，不可放進卡片裡。
 */
export const SettingsActionBar: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { t } = useT();
  const { isDirty, onDiscard } = useSettingsPage();
  return (
    <div className={`settings-bar ${isDirty ? 'dirty' : ''}`}>
      <span className="settings-bar-text" role="status">
        {isDirty && (
          <>
            <Pencil size={14} />
            <span>{t('config.unsavedNotice')}</span>
          </>
        )}
      </span>
      <div className="settings-bar-actions">
        {isDirty && (
          <button type="button" className="btn btn-secondary" onClick={onDiscard}>
            <Undo2 size={14} />
            <span>{t('config.discardChanges')}</span>
          </button>
        )}
        {children}
      </div>
    </div>
  );
};
