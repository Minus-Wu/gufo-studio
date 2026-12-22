import { ReactNode } from 'react';
import { FileBox, Package, Sparkles } from 'lucide-react';
import type { OfficialModel } from '../../engines/registry';
import type { HubModel } from '../../types';
import { findLocalModel } from '../../utils/localModels';
import { FieldStatus, modelPathStatus } from '../../utils/modelHub';
import { useLocalCopy } from '../../utils/useLocalCopy';
import { usePathExists } from '../../utils/usePathExists';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';
import { PathField } from './fields';

interface ModelPathFieldProps {
  label?: string;
  value: string;
  placeholder?: string;
  disabled: boolean;
  /** 模型庫清單；尚未讀取時為 null。 */
  hubModels: HubModel[] | null;
  /** 這座引擎的官方模型。 */
  official?: OfficialModel | null;
  hint?: ReactNode;
  browse: 'folder' | 'file';
  onChange: (value: string) => void;
  onBrowse: () => void;
  /** 同時接受資料夾與單一檔案時提供。 */
  onBrowseFile?: () => void;
  onOpenModelHub: () => void;
}

/** 選擇模型的欄位；所有引擎設定頁共用，狀態與按鈕才會一致。 */
export const ModelPathField: React.FC<ModelPathFieldProps> = ({
  label,
  value,
  placeholder,
  disabled,
  hubModels,
  official,
  hint,
  browse,
  onChange,
  onBrowse,
  onBrowseFile,
  onOpenModelHub,
}) => {
  const { t } = useT();
  const toast = useToast();
  const exists = usePathExists(value);
  const hubStatus = modelPathStatus(value, exists, hubModels, t);
  const installable = hubStatus.installable ?? false;
  const localCopy = useLocalCopy(
    installable && official && value.trim() === official.id ? official : null,
  );
  const status: FieldStatus =
    localCopy && official
      ? { tone: 'info', text: t('modelPath.localCopy', { folder: official.folder }) }
      : hubStatus;

  const detect = async ({ folder }: { folder: string }) => {
    const found = await findLocalModel([folder]);
    if (found) {
      onChange(found);
      toast.success(t('modelPath.detected', { path: found }));
    } else {
      toast.info(t('modelPath.notDetected', { folder }));
    }
  };

  return (
    <PathField
      full
      label={label ?? t('modelPath.label')}
      value={value}
      placeholder={placeholder}
      status={status}
      disabled={disabled}
      hint={
        hint ??
        (official && t('modelPath.officialHint', { id: official.id, folder: official.folder }))
      }
      browseLabel={t(browse === 'folder' ? 'modelPath.browseFolder' : 'modelPath.browseFile')}
      onChange={onChange}
      onBrowse={onBrowse}
      actions={
        <>
          {installable && (
            <button
              type="button"
              className={`btn ${localCopy ? 'btn-secondary' : 'btn-primary'}`}
              onClick={onOpenModelHub}
            >
              <Package size={14} />
              <span>{t('modelPath.install')}</span>
            </button>
          )}
          {official && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={disabled}
                title={t('modelPath.detectTitle', { folder: official.folder })}
                onClick={() => void detect(official)}
              >
                <Sparkles size={14} />
                <span>{t('modelPath.detect')}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={disabled || value === official.id}
                title={official.id}
                onClick={() => onChange(official.id)}
              >
                <span>{t('modelPath.useOfficial')}</span>
              </button>
            </>
          )}
          {onBrowseFile && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={disabled}
              onClick={onBrowseFile}
            >
              <FileBox size={14} />
              <span>{t('modelPath.browseFile')}</span>
            </button>
          )}
        </>
      }
    />
  );
};
