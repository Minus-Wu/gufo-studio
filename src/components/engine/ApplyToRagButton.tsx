import { useState } from 'react';
import { Check, Library } from 'lucide-react';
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
  const toast = useToast();
  const [applying, setApplying] = useState(false);

  const apply = async () => {
    setApplying(true);
    try {
      await onApply();
      toast.success(`已套用至知識庫。${note}`);
    } catch (err: unknown) {
      toast.error(`套用至知識庫失敗：${err}`);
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
      title="把端點與模型名稱填入知識庫設定並啟用"
    >
      <Icon size={12} />
      <span>{applying ? '套用中…' : linked ? '知識庫使用中' : '套用至知識庫'}</span>
    </button>
  );
};
