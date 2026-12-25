import React from 'react';
import { History, Loader2, RotateCcw } from 'lucide-react';
import { CodeCheckpointRestorePreview, CodeCheckpointSummary } from '../../types';
import { useT } from '../../utils/useI18n';
import { CodeDiffView } from './CodeDiffView';

interface CodeRestorePreviewPaneProps {
  checkpoint: CodeCheckpointSummary;
  filePath?: string;
  previews: CodeCheckpointRestorePreview[];
  isBusy: boolean;
  incognito: boolean;
  onConfirmRestore: () => void;
  onClose: () => void;
}

/** 在程式工作台主區域顯示快照回復的逐檔 Diff 預覽。 */
export const CodeRestorePreviewPane: React.FC<CodeRestorePreviewPaneProps> = ({
  checkpoint,
  filePath,
  previews,
  isBusy,
  incognito,
  onConfirmRestore,
  onClose,
}) => {
  const { t } = useT();
  const hasChanges = previews.some((p) => p.action !== 'unchanged');

  const actionLabel = (action: CodeCheckpointRestorePreview['action']) => {
    if (action === 'restore') return t('code.cpActionRestore');
    if (action === 'delete') return t('code.cpActionDelete');
    return t('code.cpActionUnchanged');
  };

  return (
    <div className="code-viewer-panel">
      <div className="code-viewer-toolbar">
        <div className="code-viewer-title">
          <History size={14} color="var(--text-cyan)" />
          <span className="code-viewer-path">
            {t('code.cpPreviewTitle', {
              label: filePath ? `${checkpoint.label} · ${filePath}` : checkpoint.label,
            })}
          </span>
        </div>
        <div className="code-viewer-actions">
          <button type="button" className="btn-secondary-sm" onClick={onClose}>
            {t('code.backToFile')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            style={{ fontSize: 12, padding: '4px 10px' }}
            disabled={isBusy || incognito || !hasChanges}
            onClick={onConfirmRestore}
          >
            {isBusy ? <Loader2 size={12} className="spin-icon" /> : <RotateCcw size={12} />}
            <span>{t('code.cpConfirmRestore')}</span>
          </button>
        </div>
      </div>

      <div className="code-restore-preview-list">
        {previews.map((item) => (
          <div key={item.path} className="code-restore-preview-item">
            <div className="code-restore-preview-head">
              <code className="code-viewer-path">{item.path}</code>
              <span className={`code-restore-badge action-${item.action}`}>
                {actionLabel(item.action)}
              </span>
            </div>
            {item.action === 'unchanged' ? (
              <div className="code-sidebar-hint" style={{ padding: '8px 10px' }}>
                {t('code.cpNoDiff')}
              </div>
            ) : (
              <CodeDiffView
                path={item.path}
                diff={item.diff}
                addedLines={item.addedLines}
                removedLines={item.removedLines}
                maxHeight={260}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
