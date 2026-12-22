import { Loader2, Play } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import type { ServerStatus } from '../../types';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface ChatEngineBannerProps {
  status: ServerStatus;
  onOpenModelConfig?: () => void;
}

/** 對話引擎未啟動時的提示，可直接以已儲存的設定啟動。 */
export const ChatEngineBanner: React.FC<ChatEngineBannerProps> = ({
  status,
  onOpenModelConfig,
}) => {
  const { t } = useT();
  const toast = useToast();
  const isStarting = useStudioStore((s) => s.isStarting);
  const isError = status.state === 'error';

  const handleStart = async () => {
    try {
      await useStudioStore.getState().startServer();
    } catch (err) {
      toast.error(t('chat.engineStartFailed', { error: String(err) }));
    }
  };

  return (
    <div className={`chat-engine-banner ${isError ? 'error' : ''}`}>
      <span className="chat-engine-banner-text">
        <span className={`status-dot ${status.state}`} />
        <span>
          {isError
            ? t('chat.engineStartFailed', {
                error: status.error_message || t('chat.engineErrorUnknown'),
              })
            : t('chat.engineStopped')}
        </span>
      </span>
      <span className="chat-engine-banner-actions">
        {onOpenModelConfig && (
          <button type="button" className="chat-rag-link" onClick={onOpenModelConfig}>
            {t('chat.engineOpenSettings')}
          </button>
        )}
        <button
          type="button"
          className="btn btn-emerald"
          onClick={() => void handleStart()}
          disabled={isStarting}
        >
          {isStarting ? <Loader2 size={13} className="spin-icon" /> : <Play size={13} />}
          <span>{isStarting ? t('chat.engineStarting') : t('chat.engineStart')}</span>
        </button>
      </span>
    </div>
  );
};
