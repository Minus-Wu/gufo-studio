import { ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Info, Package, RefreshCw } from 'lucide-react';
import type { RequiredExtension } from '../../engines/registry';
import type { GufoBinaryInfo } from '../../types';
import { isOlderVersion } from '../../utils/modelHelpers';
import { useT } from '../../utils/useI18n';

interface SupportBannerProps {
  /** 要檢查的引擎或模型名稱。 */
  name: string;
  /** 任一項可用就視為支援。 */
  extensions: readonly RequiredExtension[];
  /** 開始支援的 gufo 版本。 */
  since?: string;
  gufoInfo: GufoBinaryInfo | null;
  loading: boolean;
  onRefresh: () => void;
  onOpenModelHub: () => void;
  note?: ReactNode;
  actions?: ReactNode;
}

/** 目前的 gufo.exe 是否支援這座引擎；所有引擎設定頁共用。 */
export const SupportBanner: React.FC<SupportBannerProps> = ({
  name,
  extensions,
  since,
  gufoInfo,
  loading,
  onRefresh,
  onOpenModelHub,
  note,
  actions,
}) => {
  const { t, locale } = useT();
  const supported = gufoInfo ? extensions.some(({ flag }) => gufoInfo[flag]) : null;
  const tone = supported === null ? 'neutral' : supported ? 'ready' : 'warn';
  const Icon = supported === null ? Info : supported ? CheckCircle2 : AlertCircle;
  // 中文句子接英文名稱時補上空格
  const spacedName = locale === 'zh-TW' && /^[A-Za-z]/.test(name) ? ` ${name}` : name;
  const version = gufoInfo?.version ? `v${gufoInfo.version}` : t('engine.unknownVersion');

  return (
    <div className={`gufo-compat-banner ${tone}`}>
      <div className="gufo-compat-body">
        <Icon size={16} />
        <div>
          {gufoInfo ? (
            <>
              <strong>
                {t(supported ? 'engine.supportReady' : 'engine.supportMissing', {
                  version,
                  name: spacedName,
                })}
              </strong>
              {!supported && (
                <div>
                  {since && isOlderVersion(gufoInfo.version, since)
                    ? t('engine.supportSince', { since })
                    : t('engine.supportUpdate')}
                </div>
              )}
              <div className="image-ext-chip-row">
                {extensions.map((ext) => (
                  <span key={ext.name} className={`image-ext-chip ${gufoInfo[ext.flag] ? 'ok' : 'off'}`}>
                    {ext.name} ·{' '}
                    {t(gufoInfo[ext.flag] ? 'engine.extensionReady' : 'engine.extensionMissing')}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <span>{t(loading ? 'engine.supportChecking' : 'engine.supportUnknown')}</span>
          )}
          {note && <div className="gufo-compat-note">{note}</div>}
        </div>
      </div>
      <div className="gufo-compat-actions">
        {actions}
        <button type="button" className="btn btn-secondary" onClick={onOpenModelHub}>
          <Package size={12} />
          <span>{t('engine.openHub')}</span>
        </button>
        <button type="button" className="btn btn-secondary" disabled={loading} onClick={onRefresh}>
          <RefreshCw size={12} className={loading ? 'spin-icon' : ''} />
          <span>{t('engine.recheck')}</span>
        </button>
      </div>
    </div>
  );
};
