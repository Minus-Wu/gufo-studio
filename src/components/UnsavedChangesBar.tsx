import { Pencil, Undo2 } from 'lucide-react';
import { useT } from '../utils/useI18n';

/** 固定在捲動區底部的未儲存提示；離開頁面不會捨棄內容，因此需要明確的捨棄按鈕。 */
export const UnsavedChangesBar: React.FC<{ onDiscard: () => void }> = ({ onDiscard }) => {
  const { t } = useT();
  return (
    <div className="unsaved-bar" role="status">
      <span className="unsaved-bar-text">
        <Pencil size={14} />
        <span>{t('config.unsavedNotice')}</span>
      </span>
      <button type="button" className="btn btn-secondary" onClick={onDiscard}>
        <Undo2 size={14} />
        <span>{t('config.discardChanges')}</span>
      </button>
    </div>
  );
};
