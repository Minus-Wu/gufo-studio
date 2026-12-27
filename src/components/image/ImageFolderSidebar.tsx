import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  FolderPlus,
  Images,
  Inbox,
  Pencil,
  Trash2,
} from 'lucide-react';
import type { GalleryFolder, GalleryFolderCounts } from '../../utils/imageEncoding';
import {
  buildImageFolderTree,
  isDescendantImageFolder,
  UNCLASSIFIED_FOLDER_KEY,
  type ImageFolderSelection,
  type ImageFolderTreeNode,
} from '../../utils/imageFolders';
import { useT } from '../../utils/useI18n';

const COLLAPSED_STORAGE_KEY = 'gufo.imageGallery.collapsedFolders';
const ALL_DROP_ID = '__all__';

export type ImageGalleryDragPayload =
  | { kind: 'image'; ids: string[] }
  | { kind: 'folder'; id: string };

function loadCollapsedIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch {
    // 忽略 localStorage 讀取失敗
  }
  return new Set();
}

function saveCollapsedIds(ids: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // 忽略 localStorage 寫入失敗
  }
}

interface ImageFolderSidebarProps {
  folders: GalleryFolder[];
  counts: GalleryFolderCounts;
  selectedFolder: ImageFolderSelection;
  dragPayload: ImageGalleryDragPayload | null;
  onSelectFolder: (selection: ImageFolderSelection) => void;
  onCreateFolder: (parentId: string | null) => void;
  onEditFolder: (folder: GalleryFolder) => void;
  onDeleteFolder: (folder: GalleryFolder) => void;
  onStartFolderDrag: (folderId: string) => void;
  onEndDrag: () => void;
  onDropOnFolder: (targetFolderId: string | null) => void;
}

export const ImageFolderSidebar: React.FC<ImageFolderSidebarProps> = ({
  folders,
  counts,
  selectedFolder,
  dragPayload,
  onSelectFolder,
  onCreateFolder,
  onEditFolder,
  onDeleteFolder,
  onStartFolderDrag,
  onEndDrag,
  onDropOnFolder,
}) => {
  const { t } = useT();
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => loadCollapsedIds());
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const treeRoots = useMemo(() => buildImageFolderTree(folders, counts), [folders, counts]);
  const allExpanded = folders.length > 0 && folders.every((f) => !collapsedIds.has(f.id));

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedIds(next);
      return next;
    });
  };

  const toggleExpandAll = () => {
    const next = allExpanded ? new Set(folders.map((f) => f.id)) : new Set<string>();
    setCollapsedIds(next);
    saveCollapsedIds(next);
  };

  const canDropFolder = (targetFolderId: string | null): boolean => {
    if (!dragPayload) return false;
    if (dragPayload.kind === 'image') return true;
    if (targetFolderId === null) return true;
    return !isDescendantImageFolder(folders, targetFolderId, dragPayload.id);
  };

  const renderNode = (node: ImageFolderTreeNode, depth: number): React.ReactNode => {
    const isSelected = selectedFolder === node.folder.id;
    const isCollapsed = collapsedIds.has(node.folder.id);
    const hasChildren = node.children.length > 0;
    const isDropOver = dropTargetId === node.folder.id;

    return (
      <div key={node.folder.id} className="image-folder-tree-group">
        <div
          draggable
          style={{ paddingLeft: `${6 + depth * 12}px` }}
          className={`image-folder-row ${isSelected ? 'active' : ''} ${
            isDropOver ? 'is-drop-target' : ''
          }`}
          onDragStart={(e) => {
            onStartFolderDrag(node.folder.id);
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', `folder:${node.folder.id}`);
          }}
          onDragEnd={() => {
            setDropTargetId(null);
            onEndDrag();
          }}
          onDragOver={(e) => {
            if (!canDropFolder(node.folder.id)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dropTargetId !== node.folder.id) setDropTargetId(node.folder.id);
          }}
          onDragLeave={() => {
            if (dropTargetId === node.folder.id) setDropTargetId(null);
          }}
          onDrop={(e) => {
            if (!canDropFolder(node.folder.id)) return;
            e.preventDefault();
            e.stopPropagation();
            setDropTargetId(null);
            onDropOnFolder(node.folder.id);
          }}
        >
          {hasChildren ? (
            <button
              type="button"
              className="image-folder-chevron"
              aria-expanded={!isCollapsed}
              aria-label={node.folder.name}
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapse(node.folder.id);
              }}
            >
              {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
            </button>
          ) : (
            <span className="image-folder-chevron-spacer" aria-hidden="true" />
          )}

          <button
            type="button"
            className="image-folder-select-btn"
            aria-current={isSelected ? 'true' : undefined}
            title={node.folder.name}
            onClick={() => onSelectFolder(node.folder.id)}
          >
            {isSelected || (hasChildren && !isCollapsed) ? (
              <FolderOpen size={13} />
            ) : (
              <Folder size={13} />
            )}
            <span className="image-folder-name">{node.folder.name}</span>
            <span className="image-folder-count">{node.totalCount}</span>
          </button>

          <div className="image-folder-actions">
            <button
              type="button"
              className="image-folder-act-btn"
              title={t('image.createSubfolderTitle')}
              aria-label={`${t('image.createSubfolderTitle')}：${node.folder.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onCreateFolder(node.folder.id);
              }}
            >
              <FolderPlus size={12} />
            </button>
            <button
              type="button"
              className="image-folder-act-btn"
              title={t('image.folderEditTitle')}
              aria-label={`${t('image.folderEditTitle')}：${node.folder.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onEditFolder(node.folder);
              }}
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              className="image-folder-act-btn is-danger"
              title={t('image.folderDeleteTitle')}
              aria-label={`${t('image.folderDeleteTitle')}：${node.folder.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onDeleteFolder(node.folder);
              }}
            >
              <Trash2 size={12} />
            </button>
          </div>
        </div>

        {hasChildren && !isCollapsed && (
          <div className="image-folder-tree-children">
            {node.children.map((child) => renderNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="image-folder-sidebar" aria-label={t('image.folders')}>
      <div className="image-folder-sidebar-header">
        <span className="image-folder-sidebar-title">{t('image.folders')}</span>
        <div className="image-folder-sidebar-header-actions">
          {folders.length > 0 && (
            <button
              type="button"
              className="image-folder-act-btn"
              title={t(allExpanded ? 'image.collapseAllFolders' : 'image.expandAllFolders')}
              aria-label={t(allExpanded ? 'image.collapseAllFolders' : 'image.expandAllFolders')}
              onClick={toggleExpandAll}
            >
              {allExpanded ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
            </button>
          )}
          <button
            type="button"
            className="image-folder-act-btn"
            title={t('image.newFolderBtn')}
            aria-label={t('image.newFolderBtn')}
            onClick={() => onCreateFolder(null)}
          >
            <FolderPlus size={13} />
          </button>
        </div>
      </div>

      <div className="image-folder-tree-list">
        <div
          className={`image-folder-row ${selectedFolder === null ? 'active' : ''} ${
            dropTargetId === ALL_DROP_ID ? 'is-drop-target' : ''
          }`}
          onDragOver={(e) => {
            if (dragPayload?.kind !== 'folder') return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dropTargetId !== ALL_DROP_ID) setDropTargetId(ALL_DROP_ID);
          }}
          onDragLeave={() => {
            if (dropTargetId === ALL_DROP_ID) setDropTargetId(null);
          }}
          onDrop={(e) => {
            if (dragPayload?.kind !== 'folder') return;
            e.preventDefault();
            e.stopPropagation();
            setDropTargetId(null);
            onDropOnFolder(null);
          }}
        >
          <button
            type="button"
            className="image-folder-select-btn"
            aria-current={selectedFolder === null ? 'true' : undefined}
            onClick={() => onSelectFolder(null)}
          >
            <Images size={13} />
            <span className="image-folder-name">{t('image.allImages')}</span>
            <span className="image-folder-count">{counts.total}</span>
          </button>
        </div>

        <div
          className={`image-folder-row ${
            selectedFolder === UNCLASSIFIED_FOLDER_KEY ? 'active' : ''
          } ${dropTargetId === UNCLASSIFIED_FOLDER_KEY ? 'is-drop-target' : ''}`}
          onDragOver={(e) => {
            if (!dragPayload) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (dropTargetId !== UNCLASSIFIED_FOLDER_KEY) {
              setDropTargetId(UNCLASSIFIED_FOLDER_KEY);
            }
          }}
          onDragLeave={() => {
            if (dropTargetId === UNCLASSIFIED_FOLDER_KEY) setDropTargetId(null);
          }}
          onDrop={(e) => {
            if (!dragPayload) return;
            e.preventDefault();
            e.stopPropagation();
            setDropTargetId(null);
            onDropOnFolder(null);
          }}
        >
          <button
            type="button"
            className="image-folder-select-btn"
            aria-current={selectedFolder === UNCLASSIFIED_FOLDER_KEY ? 'true' : undefined}
            onClick={() => onSelectFolder(UNCLASSIFIED_FOLDER_KEY)}
          >
            <Inbox size={13} />
            <span className="image-folder-name">{t('image.unclassifiedImages')}</span>
            <span className="image-folder-count">{counts.unclassified}</span>
          </button>
        </div>

        {treeRoots.length > 0 && <div className="image-folder-divider" role="separator" />}

        {treeRoots.map((node) => renderNode(node, 0))}
      </div>
    </aside>
  );
};
