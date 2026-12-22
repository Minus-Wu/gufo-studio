import { useState } from 'react';
import { Check, Library } from 'lucide-react';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface ApplyToRagButtonProps {
  /** 知識庫目前已使用這座引擎。 */
  linked: boolean;
  onApply: () => Promise<void>;
  /** 套用成功後附加的提醒。 */
  note?: string;
}

/** 把引擎的端點與模型名稱填入知識庫設定並啟用。 */
export const ApplyToRagButton: React.FC<ApplyToRagButtonProps> = ({ linked, onApply, note = '' }) => {
  const { t } = useT();
  const toast = useToast();
  const [applying, setApplying] = useState(false);

  const apply = async () => {
    setApplying(true);
    try {
      await onApply();
      toast.success(`${t('applyToRag.done')}${note}`);
    } catch (err: unknown) {
      toast.error(t('applyToRag.failed', { error: String(err) }));
    } finally {
      setApplying(false);
    }
  };

  const Icon = linked ? Check : Library;
  return (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={applying}
      onClick={() => void apply()}
      title={t('applyToRag.title')}
    >
      <Icon size={12} />
      <span>
        {t(
          applying ? 'applyToRag.applying' : linked ? 'applyToRag.linked' : 'applyToRag.apply',
        )}
      </span>
    </button>
  );
};
