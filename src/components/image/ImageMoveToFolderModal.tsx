import React, { useMemo, useState } from 'react';
import { FolderPlus, X } from 'lucide-react';
import type { GalleryFolder } from '../../utils/imageEncoding';
import { flattenImageFolderOptions } from '../../utils/imageFolders';
import { useT } from '../../utils/useI18n';
import { ImageFolderModal } from './ImageFolderModal';

interface ImageMoveToFolderModalProps {
  projectId: string | null;
  itemCount: number;
  itemName?: string;
  initialFolderId?: string | null;
  folders: GalleryFolder[];
  onFoldersChanged: (created?: GalleryFolder) => void;
  onConfirm: (folderId: string | null, folderLabel: string) => Promise<void>;
  onClose: () => void;
}

export const ImageMoveToFolderModal: React.FC<ImageMoveToFolderModalProps> = ({
  projectId,
  itemCount,
  itemName,
  initialFolderId = null,
  folders,
  onFoldersChanged,
  onConfirm,
  onClose,
}) => {
  const { t } = useT();
  const [targetFolderId, setTargetFolderId] = useState(initialFolderId ?? '');
  const [extraFolders, setExtraFolders] = useState<GalleryFolder[]>([]);
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [saving, setSaving] = useState(false);

  const mergedFolders = useMemo(() => {
    const map = new Map<string, GalleryFolder>();
    for (const f of folders) map.set(f.id, f);
    for (const f of extraFolders) map.set(f.id, f);
    return Array.from(map.values());
  }, [extraFolders, folders]);

  const folderOptions = useMemo(() => flattenImageFolderOptions(mergedFolders), [mergedFolders]);

  const handleSubmit = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const nextId = targetFolderId || null;
      const label = nextId
        ? folderOptions.find((opt) => opt.id === nextId)?.pathLabel ?? nextId
        : t('image.unclassifiedImages');
      await onConfirm(nextId, label);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('image.moveToFolderTitle')}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal-card image-folder-modal">
        <div className="image-folder-modal-header">
          <h3>{t('image.moveToFolderTitle')}</h3>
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
          <p className="image-folder-modal-desc">
            {itemCount === 1 && itemName
              ? t('image.moveToFolderSingleDesc', { name: itemName })
              : t('image.moveToFolderDesc', { count: itemCount })}
          </p>
          <div className="image-folder-inline-row">
            <select
              aria-label={t('image.moveToFolderTitle')}
              className="form-input"
              value={targetFolderId}
              disabled={saving}
              onChange={(e) => setTargetFolderId(e.target.value)}
            >
              <option value="">{t('image.unclassifiedImages')}</option>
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
              <span>{t('image.newFolderBtn')}</span>
            </button>
          </div>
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
            disabled={saving}
          >
            {t('image.moveToFolderConfirm')}
          </button>
        </div>
      </div>

      {showCreateFolder && (
        <ImageFolderModal
          projectId={projectId}
          folders={mergedFolders}
          defaultParentId={targetFolderId || null}
          onClose={() => setShowCreateFolder(false)}
          onSaved={(created) => {
            setExtraFolders((prev) => [...prev, created]);
            setTargetFolderId(created.id);
            onFoldersChanged(created);
          }}
        />
      )}
    </div>
  );
};
