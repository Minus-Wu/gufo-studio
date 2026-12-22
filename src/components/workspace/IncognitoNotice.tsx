import React from 'react';
import { EyeOff } from 'lucide-react';
import { useT } from '../../utils/useI18n';
import { TranslationKey } from '../../utils/i18n';
import { useWorkspaceActions } from './useWorkspaceActions';
import { WorkspaceTab } from './workspaceTabs';

/** 無痕模式管不到的部分，要在使用當下說明。 */
const LIMIT_KEYS: Partial<Record<WorkspaceTab, TranslationKey>> = {
  chat: 'workspace.incognitoLimitChat',
  image: 'workspace.incognitoLimitImage',
  music: 'workspace.incognitoLimitMusic',
};

export const IncognitoNotice: React.FC<{ tab: WorkspaceTab }> = ({ tab }) => {
  const { t } = useT();
  const { toggleIncognito } = useWorkspaceActions();
  const limitKey = LIMIT_KEYS[tab];
  return (
    <div className="incognito-notice" role="note">
      <EyeOff size={14} />
      <span>
        <strong>{t('workspace.incognitoNotice')}</strong>
        {limitKey && ` ${t(limitKey)}`}
      </span>
      <button type="button" className="workspace-btn" onClick={() => void toggleIncognito()}>
        {t('workspace.incognitoOff')}
      </button>
    </div>
  );
};
