import React, { useMemo, useState } from 'react';
import { FolderPlus, X } from 'lucide-react';
import type { AgentFolder } from '../../types';
import { flattenFolderOptions } from '../../utils/agentHistory';
import { useT } from '../../utils/useI18n';
import { AgentFolderModal } from './AgentFolderModal';

interface AgentBatchMoveModalProps {
  count: number;
  folders: AgentFolder[];
  onFoldersChanged: () => void;
  onConfirm: (folderId: string | null) => Promise<void>;
  onClose: () => void;
}

export const AgentBatchMoveModal: React.FC<AgentBatchMoveModalProps> = ({
  count,
  folders,
  onFoldersChanged,
  onConfirm,
  onClose,
}) => {
  const { t } = useT();
  const [targetFolderId, setTargetFolderId] = useState('');
  const [extraFolders, setExtraFolders] = useState<AgentFolder[]>([]);
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [saving, setSaving] = useState(false);

  const mergedFolders = useMemo(() => {
    const map = new Map<string, AgentFolder>();
    for (const f of folders) map.set(f.id, f);
    for (const f of extraFolders) map.set(f.id, f);
    return Array.from(map.values());
  }, [extraFolders, folders]);

  const folderOptions = useMemo(() => flattenFolderOptions(mergedFolders), [mergedFolders]);

  const handleSubmit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await onConfirm(targetFolderId || null);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay agent-history-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('agentHistory.batchMoveTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-card agent-history-modal agent-history-modal-sm">
        <div className="agent-history-modal-header">
          <h3>{t('agentHistory.batchMoveTitle')}</h3>
          <button
            type="button"
            className="btn-icon"
            aria-label={t('common.close')}
            disabled={saving}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="agent-history-modal-body">
          <p className="agent-history-modal-desc">
            {t('agentHistory.batchMoveDesc', { count })}
          </p>
          <div className="agent-history-source-row">
            <select
              aria-label={t('agentHistory.batchMoveTitle')}
              className="agent-history-input"
              value={targetFolderId}
              disabled={saving}
              onChange={(e) => setTargetFolderId(e.target.value)}
            >
              <option value="">{t('agentHistory.unclassifiedOption')}</option>
              {folderOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.pathLabel}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={saving}
              onClick={() => setShowCreateFolder(true)}
            >
              <FolderPlus size={14} />
              <span>{t('agentHistory.newFolderBtn')}</span>
            </button>
          </div>
        </div>

        <div className="agent-history-modal-footer">
          <div className="agent-history-modal-footer-right">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
              disabled={saving}
            >
              {t('agentHistory.cancelBtn')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSubmit()}
              disabled={saving}
            >
              {t('agentHistory.batchMoveConfirm')}
            </button>
          </div>
        </div>
      </div>

      {showCreateFolder && (
        <AgentFolderModal
          folders={mergedFolders}
          defaultParentId={targetFolderId || null}
          onClose={() => setShowCreateFolder(false)}
          onSaved={(created) => {
            setExtraFolders((prev) => [...prev, created]);
            setTargetFolderId(created.id);
            onFoldersChanged();
          }}
        />
      )}
    </div>
  );
};
