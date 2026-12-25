import React, { useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronRight,
  GitCompare,
  History,
  Loader2,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { CodeCheckpointSummary } from '../../types';
import { formatRelativeTime } from '../../utils/formatTime';
import { useT } from '../../utils/useI18n';

interface CodeCheckpointsPaneProps {
  checkpoints: CodeCheckpointSummary[];
  isLoading: boolean;
  isBusy: boolean;
  incognito: boolean;
  canCreateManual: boolean;
  onCreateManual: () => void;
  onPreviewRestore: (checkpoint: CodeCheckpointSummary, filePath?: string) => void;
  onRestore: (checkpoint: CodeCheckpointSummary, filePath?: string) => void;
  onDelete: (checkpoint: CodeCheckpointSummary) => void;
}

/** 程式工作台左側欄的變更快照管理面板。 */
export const CodeCheckpointsPane: React.FC<CodeCheckpointsPaneProps> = ({
  checkpoints,
  isLoading,
  isBusy,
  incognito,
  canCreateManual,
  onCreateManual,
  onPreviewRestore,
  onRestore,
  onDelete,
}) => {
  const { t } = useT();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const sourceLabel = (source: string) => {
    if (source === 'agent') return t('code.cpSourceAgent');
    if (source === 'restore_backup') return t('code.cpSourceBackup');
    return t('code.cpSourceManual');
  };

  return (
    <div className="code-sidebar-pane">
      <div className="code-cp-toolbar">
        <button
          type="button"
          className="btn btn-secondary"
          style={{ width: '100%', fontSize: 12, padding: '6px 10px' }}
          disabled={incognito || isBusy || !canCreateManual}
          title={incognito ? t('code.cpIncognitoDisabled') : t('code.cpCreateManualHint')}
          onClick={onCreateManual}
        >
          {isBusy ? <Loader2 size={13} className="spin-icon" /> : <Camera size={13} />}
          <span>{t('code.cpCreateManual')}</span>
        </button>
        {incognito && (
          <div className="code-sidebar-hint" style={{ padding: '6px 2px 0' }}>
            {t('code.cpIncognitoDisabled')}
          </div>
        )}
      </div>

      <div className="code-tree-list">
        {isLoading ? (
          <div className="code-sidebar-hint">
            <Loader2 size={14} className="spin-icon" /> {t('common.loading')}
          </div>
        ) : checkpoints.length === 0 ? (
          <div className="code-sidebar-hint">
            <History size={14} />
            <span>{t('code.cpEmpty')}</span>
          </div>
        ) : (
          checkpoints.map((cp) => {
            const expanded = expandedId === cp.id;
            return (
              <div key={cp.id} className="code-cp-card">
                <button
                  type="button"
                  className="code-cp-header"
                  onClick={() => setExpandedId(expanded ? null : cp.id)}
                >
                  {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <div className="code-cp-meta">
                    <div className="code-cp-label" title={cp.label}>
                      {cp.label}
                    </div>
                    <div className="code-cp-sub">
                      <span className={`code-cp-badge source-${cp.source}`}>
                        {sourceLabel(cp.source)}
                      </span>
                      <span>{t('code.cpFileCount', { count: cp.fileCount })}</span>
                      <span>{formatRelativeTime(cp.createdAt)}</span>
                    </div>
                  </div>
                </button>

                <div className="code-cp-actions">
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={isBusy}
                    onClick={() => onPreviewRestore(cp)}
                  >
                    <GitCompare size={11} />
                    <span>{t('code.cpPreview')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={isBusy || incognito}
                    onClick={() => onRestore(cp)}
                  >
                    <RotateCcw size={11} />
                    <span>{t('code.cpRestoreAll')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary-sm danger"
                    disabled={isBusy}
                    aria-label={t('code.cpDelete')}
                    title={t('code.cpDelete')}
                    onClick={() => onDelete(cp)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>

                {expanded && (
                  <div className="code-cp-files">
                    {cp.files.map((file) => (
                      <div key={file.path} className="code-cp-file-row">
                        <span className="code-cp-file-path" title={file.path}>
                          {file.path}
                        </span>
                        <span className="code-cp-file-tag">
                          {file.existed ? t('code.cpExisted') : t('code.cpNewFile')}
                        </span>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={isBusy}
                          title={t('code.cpPreview')}
                          onClick={() => onPreviewRestore(cp, file.path)}
                        >
                          <GitCompare size={10} />
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={isBusy || incognito}
                          title={t('code.cpRestoreFile')}
                          onClick={() => onRestore(cp, file.path)}
                        >
                          <RotateCcw size={10} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
