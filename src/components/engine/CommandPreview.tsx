import { useT } from '../../utils/useI18n';
import { CopyButton } from '../CopyButton';

/** 啟動指令預覽；內容可直接貼到 PowerShell 執行。 */
export const CommandPreview: React.FC<{ command: string }> = ({ command }) => {
  const { t } = useT();
  return (
    <div className="form-group">
      <div className="form-label">
        <span>{t('engine.commandPreview')}</span>
        <CopyButton text={command} label={t('engine.copyCommand')} title={t('engine.copyCommand')} />
      </div>
      <div className="cli-preview-box">{command}</div>
    </div>
  );
};
