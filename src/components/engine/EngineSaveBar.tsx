import { Save } from 'lucide-react';
import type { EnginePageProps } from '../../engines/enginePage';
import { ENGINE_PAGES, EnginePageTab, rolesOnPage } from '../../engines/registry';
import { findPortConflict } from '../../utils/portConflict';
import { useT } from '../../utils/useI18n';
import { SettingsActionBar } from '../SettingsActionBar';

/** 引擎設定頁的儲存列；埠號衝突時不可儲存。 */
export const EngineSaveBar: React.FC<{ tab: EnginePageTab; page: EnginePageProps }> = ({
  tab,
  page,
}) => {
  const { t } = useT();
  return (
    <SettingsActionBar>
      <button
        type="button"
        className="btn btn-primary"
        disabled={rolesOnPage(tab).some((role) => findPortConflict(page.form, role))}
        onClick={() => void page.onSave()}
      >
        <Save size={14} />
        <span>
          {page.savedSuccess
            ? t('engine.saved')
            : t('engine.save', { engine: t(ENGINE_PAGES[tab].titleKey) })}
        </span>
      </button>
    </SettingsActionBar>
  );
};
