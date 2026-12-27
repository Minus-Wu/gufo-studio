import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { X } from 'lucide-react';
import type { GalleryFolder } from '../../utils/imageEncoding';
import { flattenImageFolderOptions } from '../../utils/imageFolders';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';

interface ImageFolderModalProps {
  projectId: string | null;
  folders: GalleryFolder[];
  editingFolder?: GalleryFolder | null;
  defaultParentId?: string | null;
  onClose: () => void;
  onSaved: (folder: GalleryFolder) => void;
}

export const ImageFolderModal: React.FC<ImageFolderModalProps> = ({
  projectId,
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

  const options = flattenImageFolderOptions(folders, editingFolder?.id ?? null);

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      let result: GalleryFolder;
      if (isEdit && editingFolder) {
        result = editingFolder;
        if (trimmed !== editingFolder.name) {
          result = await invoke<GalleryFolder>('image_gallery_folder_rename', {
            id: editingFolder.id,
            name: trimmed,
          });
        }
        const nextParent = parentId || null;
        if (nextParent !== (editingFolder.parentId ?? null)) {
          result = await invoke<GalleryFolder>('image_gallery_folder_move', {
            id: editingFolder.id,
            parentId: nextParent,
          });
        }
        toast.success(t('image.folderUpdateSuccess'));
      } else {
        result = await invoke<GalleryFolder>('image_gallery_folder_create', {
          projectId,
          name: trimmed,
          parentId: parentId || null,
        });
        toast.success(t('image.folderCreateSuccess', { name: result.name }));
      }
      onSaved(result);
      onClose();
    } catch (err) {
      toast.error(t('image.folderSaveFailed', { error: String(err) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? t('image.folderEditTitle') : t('image.folderCreateTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-card image-folder-modal">
        <div className="image-folder-modal-header">
          <h3>{isEdit ? t('image.folderEditTitle') : t('image.folderCreateTitle')}</h3>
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

        <div className="image-folder-modal-body">
          <label className="image-folder-field-label" htmlFor="image-folder-name-input">
            {t('image.folderNameLabel')}
          </label>
          <input
            id="image-folder-name-input"
            type="text"
            className="form-input"
            value={name}
            placeholder={t('image.folderNamePlaceholder')}
            autoFocus
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeComposing(e)) {
                void handleSubmit();
              }
            }}
          />

          <label className="image-folder-field-label" htmlFor="image-folder-parent-select">
            {t('image.folderParentLabel')}
          </label>
          <select
            id="image-folder-parent-select"
            className="form-input"
            value={parentId}
            disabled={saving}
            onChange={(e) => setParentId(e.target.value)}
          >
            <option value="">{t('image.folderRootOption')}</option>
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.pathLabel}
              </option>
            ))}
          </select>
        </div>

        <div className="image-folder-modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={saving}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleSubmit()}
            disabled={!name.trim() || saving}
          >
            {isEdit ? t('image.folderSaveBtn') : t('image.folderCreateBtn')}
          </button>
        </div>
      </div>
    </div>
  );
};
