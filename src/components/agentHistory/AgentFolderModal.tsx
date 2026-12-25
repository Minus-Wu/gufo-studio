import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { X } from 'lucide-react';
import type { AgentFolder } from '../../types';
import { flattenFolderOptions } from '../../utils/agentHistory';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface AgentFolderModalProps {
  folders: AgentFolder[];
  editingFolder?: AgentFolder | null;
  defaultParentId?: string | null;
  onClose: () => void;
  onSaved: (folder: AgentFolder) => void;
}

export const AgentFolderModal: React.FC<AgentFolderModalProps> = ({
  folders,
  editingFolder = null,
  defaultParentId = null,
  onClose,
  onSaved,
}) => {
  const { t } = useT();
  const toast = useToast();
  const isEdit = editingFolder !== null;
  const [name, setName] = useState(editingFolder?.name ?? '');
  const [parentId, setParentId] = useState(
    editingFolder ? editingFolder.parentId ?? '' : defaultParentId ?? '',
  );
  const [saving, setSaving] = useState(false);

  const options = flattenFolderOptions(folders, editingFolder?.id ?? null);

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      let result: AgentFolder;
      if (isEdit && editingFolder) {
        result = editingFolder;
        if (trimmed !== editingFolder.name) {
          result = await invoke<AgentFolder>('agent_folder_rename', {
            id: editingFolder.id,
            name: trimmed,
          });
        }
        const nextParent = parentId || null;
        if (nextParent !== (editingFolder.parentId ?? null)) {
          result = await invoke<AgentFolder>('agent_folder_move', {
            id: editingFolder.id,
            parentId: nextParent,
          });
        }
        toast.success(t('agentHistory.folderUpdateSuccess'));
      } else {
        result = await invoke<AgentFolder>('agent_folder_create', {
          name: trimmed,
          parentId: parentId || null,
        });
        toast.success(t('agentHistory.folderCreateSuccess', { name: result.name }));
      }
      onSaved(result);
      onClose();
    } catch (err) {
      toast.error(t('agentHistory.folderSaveFailed', { error: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay agent-history-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? t('agentHistory.folderEditTitle') : t('agentHistory.folderCreateTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-card agent-history-modal agent-history-modal-sm">
        <div className="agent-history-modal-header">
          <h3>{isEdit ? t('agentHistory.folderEditTitle') : t('agentHistory.folderCreateTitle')}</h3>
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
          <label className="agent-history-field-label" htmlFor="agent-folder-name-input">
            {t('agentHistory.folderNameLabel')}
          </label>
          <input
            id="agent-folder-name-input"
            type="text"
            className="agent-history-input"
            value={name}
            placeholder={t('agentHistory.folderNamePlaceholder')}
            autoFocus
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeComposing(e)) {
                void handleSubmit();
              }
            }}
          />

          <label className="agent-history-field-label" htmlFor="agent-folder-parent-select">
            {t('agentHistory.folderParentLabel')}
          </label>
          <select
            id="agent-folder-parent-select"
            className="agent-history-input"
            value={parentId}
            disabled={saving}
            onChange={(e) => setParentId(e.target.value)}
          >
            <option value="">{t('agentHistory.folderRootOption')}</option>
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.pathLabel}
              </option>
            ))}
          </select>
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
              disabled={!name.trim() || saving}
            >
              {isEdit ? t('agentHistory.folderSaveBtn') : t('agentHistory.folderCreateBtn')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
