import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  BookmarkPlus,
  Check,
  CheckSquare,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Download,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Image as ImageIcon,
  Layers,
  Loader2,
  Search,
  SlidersHorizontal,
  Sparkles,
  SquareSplitHorizontal,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  GalleryFolder,
  GalleryFolderCounts,
  GeneratedImageEntry,
  ImageGalleryItem,
  ImageGallerySettings,
} from '../../utils/imageEncoding';
import {
  getImageFolderBreadcrumb,
  getImageFolderNameMap,
  hasExternalFilesDrag,
  UNCLASSIFIED_FOLDER_KEY,
  type ImageFolderSelection,
} from '../../utils/imageFolders';
import { previewKey, type PreviewGalleryTarget } from '../../utils/imagePreview';
import { isSharedAcrossProjects } from '../../utils/projectMembers';
import { useT } from '../../utils/useI18n';
import { ImageFolderSidebar, type ImageGalleryDragPayload } from './ImageFolderSidebar';

const SHOW_FOLDER_TREE_KEY = 'gufo.imageGallery.showFolderTree';

function loadShowFolderTree(): boolean {
  try {
    const raw = window.localStorage.getItem(SHOW_FOLDER_TREE_KEY);
    if (raw === '0') return false;
  } catch {
    // 忽略 localStorage 讀取失敗
  }
  return true;
}

function saveShowFolderTree(show: boolean): void {
  try {
    window.localStorage.setItem(SHOW_FOLDER_TREE_KEY, show ? '1' : '0');
  } catch {
    // 忽略 localStorage 寫入失敗
  }
}

const THUMB_LRU_MAX = 60;
const thumbLruCache = new Map<string, string>();

function putThumbCache(id: string, dataUrl: string) {
  if (thumbLruCache.has(id)) {
    thumbLruCache.delete(id);
  } else if (thumbLruCache.size >= THUMB_LRU_MAX) {
    const oldestKey = thumbLruCache.keys().next().value;
    if (oldestKey !== undefined) {
      thumbLruCache.delete(oldestKey);
    }
  }
  thumbLruCache.set(id, dataUrl);
}

export const getCachedThumb = (id: string) => thumbLruCache.get(id);

export async function loadGalleryThumb(id: string): Promise<string> {
  const cached = thumbLruCache.get(id);
  if (cached) return cached;
  const src = await invoke<string>('image_gallery_get_thumbnail', { id });
  putThumbCache(id, src);
  return src;
}

export function invalidateGalleryThumbCache(id?: string) {
  if (id) {
    thumbLruCache.delete(id);
  } else {
    thumbLruCache.clear();
  }
}

interface LazyGalleryThumbProps {
  item: ImageGalleryItem;
  title?: string;
  onClick: () => void;
}

export const LazyGalleryThumb: React.FC<LazyGalleryThumbProps> = ({
  item,
  title = '放大預覽',
  onClick,
}) => {
  const containerRef = useRef<HTMLButtonElement | null>(null);
  const cachedSrc = thumbLruCache.get(item.id);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (thumbLruCache.has(item.id)) return;
    const node = containerRef.current;
    if (!node) return;

    let cancelled = false;
    let started = false;

    const loadThumb = () => {
      if (started || cancelled) return;
      started = true;
      loadGalleryThumb(item.id)
        .then((src) => {
          if (!cancelled) setLoadedSrc(src);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    };

    if (typeof IntersectionObserver === 'undefined') {
      loadThumb();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          loadThumb();
        }
      },
      { rootMargin: '180px' },
    );
    observer.observe(node);

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [item.id]);

  const displaySrc = cachedSrc ?? loadedSrc;

  return (
    <button
      ref={containerRef}
      type="button"
      className="image-gallery-thumb-btn"
      onClick={onClick}
      title={title}
    >
      {displaySrc ? (
        <img src={displaySrc} alt={item.prompt || 'Generated image'} loading="lazy" />
      ) : failed ? (
        <div className="image-thumb-placeholder">
          <ImageIcon size={20} />
          <span>檔案遺失</span>
        </div>
      ) : (
        <div className="image-thumb-placeholder">
          <Loader2 size={18} className="spin" />
        </div>
      )}
    </button>
  );
};

interface ImageGalleryPanelProps {
  /** 只有暫存圖片，不顯示磁碟圖庫的設定與篩選。 */
  incognito: boolean;
  diskItems: ImageGalleryItem[];
  sessionEntries: GeneratedImageEntry[];
  gallerySettings: ImageGallerySettings;
  availableModels: string[];
  searchQuery: string;
  selectedModel: string;
  availableTags?: string[];
  selectedTag?: string;
  folders?: GalleryFolder[];
  folderCounts?: GalleryFolderCounts;
  selectedFolder?: ImageFolderSelection;
  includeSubfolders?: boolean;
  onSelectFolder?: (selection: ImageFolderSelection) => void;
  onIncludeSubfoldersChange?: (val: boolean) => void;
  onCreateFolder?: (parentId: string | null) => void;
  onEditFolder?: (folder: GalleryFolder) => void;
  onDeleteFolder?: (folder: GalleryFolder) => void;
  onMoveFolder?: (folderId: string, parentId: string | null) => void;
  onMoveItemToFolder?: (item: ImageGalleryItem) => void;
  onMoveImageIdsToFolder?: (ids: string[], folderId: string | null) => void;
  onBatchMoveToFolder?: () => void;
  isLoadingGallery: boolean;
  isImportingGallery?: boolean;
  isGenerating: boolean;
  /** 取消前一個生成後，引擎仍在重新載入；此時尚未開始運算。 */
  isWaitingForEngine: boolean;
  modelLabel: string;
  referencesCount: number;
  elapsedSec: number;
  effectiveSize: string;
  isTurbo: boolean;
  steps: number;
  guidanceScale: number;
  onSearchQueryChange: (val: string) => void;
  onSelectedModelChange: (val: string) => void;
  onSelectedTagChange?: (val: string) => void;
  onChooseOutputDir: () => void;
  onToggleAutoSave: (enabled: boolean) => void;
  onEditItemTags?: (item: ImageGalleryItem) => void;
  onManageItemProjects?: (item: ImageGalleryItem) => void;
  onDeleteDiskItem: (item: ImageGalleryItem) => void;
  onRemoveSessionItem: (id: string) => void;
  onOpenPreview: (target: PreviewGalleryTarget) => void;
  onClearGallery: () => void;
  onSaveTargetPng: (target: PreviewGalleryTarget) => void;
  onSaveEntryToGallery?: (entry: GeneratedImageEntry) => void;
  savingEntryIds?: ReadonlySet<string>;
  onImportPngFiles?: (files: FileList) => void;
  onUseTargetAsReference: (target: PreviewGalleryTarget) => void;
  onApplyTargetParams: (target: PreviewGalleryTarget) => void;
  onSendTargetToCode?: (target: PreviewGalleryTarget) => void;
  selectionMode?: boolean;
  selectedKeys?: readonly string[];
  hasProjects?: boolean;
  isBatchBusy?: boolean;
  onToggleSelectionMode?: () => void;
  onToggleSelectTarget?: (target: PreviewGalleryTarget) => void;
  onSelectAll?: () => void;
  onClearSelection?: () => void;
  onBatchCompare?: (layout: 'sideBySide' | 'overlay') => void;
  onBatchMove?: () => void;
  onBatchCopy?: () => void;
  onBatchAddProjects?: () => void;
  onBatchEditTags?: () => void;
  onBatchDelete?: () => void;
}

export const ImageGalleryPanel: React.FC<ImageGalleryPanelProps> = ({
  incognito,
  diskItems,
  sessionEntries,
  gallerySettings,
  availableModels,
  searchQuery,
  selectedModel,
  availableTags = [],
  selectedTag = '',
  folders = [],
  folderCounts,
  selectedFolder = null,
  includeSubfolders = true,
  onSelectFolder,
  onIncludeSubfoldersChange,
  onCreateFolder,
  onEditFolder,
  onDeleteFolder,
  onMoveFolder,
  onMoveItemToFolder,
  onMoveImageIdsToFolder,
  onBatchMoveToFolder,
  isLoadingGallery,
  isImportingGallery = false,
  isGenerating,
  isWaitingForEngine,
  modelLabel,
  referencesCount,
  elapsedSec,
  effectiveSize,
  isTurbo,
  steps,
  guidanceScale,
  onSearchQueryChange,
  onSelectedModelChange,
  onSelectedTagChange,
  onChooseOutputDir,
  onToggleAutoSave,
  onEditItemTags,
  onManageItemProjects,
  onDeleteDiskItem,
  onRemoveSessionItem,
  onOpenPreview,
  onClearGallery,
  onSaveTargetPng,
  onSaveEntryToGallery,
  savingEntryIds,
  onImportPngFiles,
  onUseTargetAsReference,
  onApplyTargetParams,
  onSendTargetToCode,
  selectionMode = false,
  selectedKeys = [],
  hasProjects = false,
  isBatchBusy = false,
  onToggleSelectionMode,
  onToggleSelectTarget,
  onSelectAll,
  onClearSelection,
  onBatchCompare,
  onBatchMove,
  onBatchCopy,
  onBatchAddProjects,
  onBatchEditTags,
  onBatchDelete,
}) => {
  const { t } = useT();
  const importInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const [showFolderTree, setShowFolderTree] = useState<boolean>(() => loadShowFolderTree());
  const [dragPayload, setDragPayload] = useState<ImageGalleryDragPayload | null>(null);
  const totalCount = diskItems.length + sessionEntries.length;
  const canImport = !incognito && Boolean(onImportPngFiles);
  const canManageFolders = !incognito && Boolean(onSelectFolder);
  const folderSidebarVisible = canManageFolders && showFolderTree;
  const effectiveFolderCounts = useMemo<GalleryFolderCounts>(
    () => folderCounts ?? { total: diskItems.length, unclassified: 0, byFolder: {} },
    [diskItems.length, folderCounts],
  );
  const folderNameMap = useMemo(() => getImageFolderNameMap(folders), [folders]);
  const breadcrumb = useMemo(
    () => getImageFolderBreadcrumb(folders, selectedFolder),
    [folders, selectedFolder],
  );
  const activeFolderObj = breadcrumb.length > 0 ? breadcrumb[breadcrumb.length - 1] : null;
  const activeFolderHasChildren = useMemo(
    () =>
      activeFolderObj !== null &&
      folders.some((f) => f.parentId === activeFolderObj.id),
    [activeFolderObj, folders],
  );
  const selectedOrderMap = new Map(selectedKeys.map((key, idx) => [key, idx + 1]));
  const selectedCount = selectedKeys.length;
  const allSelected = totalCount > 0 && selectedCount >= totalCount;
  const selectedDiskItems = diskItems.filter((item) =>
    selectedOrderMap.has(previewKey({ kind: 'disk', item })),
  );
  const selectedDiskCount = selectedDiskItems.length;
  const compareDisabled = isBatchBusy || selectedCount !== 2;
  const hasFilterActive = Boolean(searchQuery || selectedModel || selectedTag);
  const toggleFolderTree = () => {
    setShowFolderTree((prev) => {
      const next = !prev;
      saveShowFolderTree(next);
      return next;
    });
  };
  const handleDropOnFolder = (targetFolderId: string | null) => {
    const payload = dragPayload;
    setDragPayload(null);
    if (!payload) return;
    if (payload.kind === 'image') {
      const idsToMove = payload.ids.filter((id) => {
        const current = diskItems.find((item) => item.id === id);
        return !current || (current.folderId ?? null) !== targetFolderId;
      });
      if (idsToMove.length > 0) {
        onMoveImageIdsToFolder?.(idsToMove, targetFolderId);
      }
    } else if (payload.kind === 'folder') {
      const current = folders.find((f) => f.id === payload.id);
      if (current && (current.parentId ?? null) === targetFolderId) return;
      onMoveFolder?.(payload.id, targetFolderId);
    }
  };

  return (
    <section
      className={`image-gallery-panel ${isDragOver ? 'is-drag-over' : ''}`}
      onDragEnter={
        canImport
          ? (e) => {
              if (dragPayload || !hasExternalFilesDrag(e.dataTransfer)) return;
              e.preventDefault();
              dragDepthRef.current += 1;
              setIsDragOver(true);
            }
          : undefined
      }
      onDragOver={
        canImport
          ? (e) => {
              if (dragPayload || !hasExternalFilesDrag(e.dataTransfer)) return;
              e.preventDefault();
            }
          : undefined
      }
      onDragLeave={
        canImport
          ? () => {
              if (dragDepthRef.current === 0) return;
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setIsDragOver(false);
            }
          : undefined
      }
      onDrop={
        canImport
          ? (e) => {
              const hasFiles =
                hasExternalFilesDrag(e.dataTransfer) ||
                (e.dataTransfer.files?.length ?? 0) > 0;
              if (dragPayload || !hasFiles) return;
              e.preventDefault();
              dragDepthRef.current = 0;
              setIsDragOver(false);
              if (e.dataTransfer.files?.length) {
                onImportPngFiles?.(e.dataTransfer.files);
              }
            }
          : undefined
      }
    >
      <div className="image-gallery-header">
        <div className="image-gallery-title-group">
          <h2>{t(incognito ? 'image.incognitoGallery' : 'image.gallery')}</h2>
          <span className="image-gallery-count">
            {totalCount} 張{isLoadingGallery ? ' (載入中…)' : ''}
          </span>
        </div>

        <div className="image-gallery-header-actions">
          {canManageFolders && (
            <button
              type="button"
              className={`btn-secondary-sm ${showFolderTree ? 'active' : ''}`}
              aria-pressed={showFolderTree}
              onClick={toggleFolderTree}
              title={t('image.toggleFolderTree')}
            >
              <FolderTree size={13} />
              {t('image.folders')}
            </button>
          )}
          {!incognito && (
            <>
              {onImportPngFiles && (
                <>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept=".png,.gufopkg,image/png"
                    multiple
                    aria-label={t('image.importPngTitle')}
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        onImportPngFiles(e.target.files);
                      }
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    disabled={isImportingGallery}
                    onClick={() => importInputRef.current?.click()}
                    title={t('image.importPngTitle')}
                  >
                    {isImportingGallery ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      <Upload size={13} />
                    )}
                    {t('image.importPng')}
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={onChooseOutputDir}
                title={gallerySettings.outputDir || '設定輸出目錄'}
              >
                <FolderOpen size={13} />
                目錄
              </button>
              <label
                className="image-autosave-toggle"
                title={`自動存檔至：${gallerySettings.outputDir}`}
              >
                <input
                  type="checkbox"
                  checked={gallerySettings.autoSave}
                  onChange={(e) => onToggleAutoSave(e.target.checked)}
                />
                <span>自動存檔</span>
              </label>
            </>
          )}
          {onToggleSelectionMode && (totalCount > 0 || selectionMode) && (
            <button
              type="button"
              className={`btn-secondary-sm ${selectionMode ? 'active' : ''}`}
              aria-pressed={selectionMode}
              onClick={onToggleSelectionMode}
              title={t('image.batchManageHint')}
            >
              <CheckSquare size={13} />
              {t(selectionMode ? 'image.batchDone' : 'image.batchManage')}
            </button>
          )}
          {totalCount > 0 && (
            <button type="button" className="btn-secondary-sm" onClick={onClearGallery}>
              <Trash2 size={13} />
              清空
            </button>
          )}
        </div>
      </div>

      {!incognito && gallerySettings.outputDir && (
        <div className="image-gallery-path-bar" title={gallerySettings.outputDir}>
          <span>輸出位置：{gallerySettings.outputDir}</span>
        </div>
      )}

      {!incognito && (
        <div className="image-gallery-filter-bar">
          <div className="image-gallery-search-wrap">
            <Search size={13} />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="搜尋 Prompt、標籤、模型或 Seed…"
            />
            {searchQuery && (
              <button
                type="button"
                className="image-gallery-search-clear"
                onClick={() => onSearchQueryChange('')}
                title="清除搜尋"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {availableModels.length > 0 && (
            <select
              className="image-gallery-model-filter"
              value={selectedModel}
              onChange={(e) => onSelectedModelChange(e.target.value)}
              title="依模型篩選"
            >
              <option value="">全部模型</option>
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {!incognito && availableTags.length > 0 && onSelectedTagChange && (
        <div className="image-gallery-tag-bar" role="group" aria-label={t('image.tags')}>
          <button
            type="button"
            className={`image-tag-filter-chip ${!selectedTag ? 'active' : ''}`}
            aria-pressed={!selectedTag}
            onClick={() => onSelectedTagChange('')}
          >
            {t('image.allTags')}
          </button>
          {availableTags.map((tag) => {
            const isActive = selectedTag.toLowerCase() === tag.toLowerCase();
            return (
              <button
                key={tag}
                type="button"
                className={`image-tag-filter-chip ${isActive ? 'active' : ''}`}
                aria-pressed={isActive}
                title={t('image.tagFilterHint', { tag })}
                onClick={() => onSelectedTagChange(isActive ? '' : tag)}
              >
                #{tag}
              </button>
            );
          })}
        </div>
      )}

      {selectionMode && (
        <div className="image-batch-bar" role="toolbar" aria-label={t('image.batchManage')}>
          <div className="image-batch-bar-info">
            <span className="image-batch-count">
              {t('image.batchSelectedCount', { count: selectedCount })}
            </span>
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={isBatchBusy || totalCount === 0}
              onClick={allSelected ? onClearSelection : onSelectAll}
            >
              {t(allSelected ? 'image.batchClearSelection' : 'image.batchSelectAll')}
            </button>
          </div>
          <div className="image-batch-bar-actions">
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={compareDisabled}
              onClick={() => onBatchCompare?.('sideBySide')}
              title={
                selectedCount !== 2 ? t('image.batchCompareNeedTwo') : t('image.sideBySideHint')
              }
            >
              <Columns2 size={13} />
              {t('image.batchCompareSideBySide')}
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={compareDisabled}
              onClick={() => onBatchCompare?.('overlay')}
              title={
                selectedCount !== 2 ? t('image.batchCompareNeedTwo') : t('image.overlayHint')
              }
            >
              <SquareSplitHorizontal size={13} />
              {t('image.batchCompareOverlay')}
            </button>
            {!incognito && onBatchMoveToFolder && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBatchBusy || selectedDiskCount === 0}
                onClick={onBatchMoveToFolder}
                title={
                  selectedDiskCount === 0
                    ? t('image.batchMoveFolderNeedSaved')
                    : t('image.moveToFolder')
                }
              >
                <Folder size={13} />
                {t('image.batchMoveFolder')}
              </button>
            )}
            {!incognito && hasProjects && onBatchMove && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBatchBusy || selectedDiskCount === 0}
                onClick={onBatchMove}
                title={
                  selectedDiskCount === 0 ? t('image.batchMoveNeedSaved') : t('workspace.moveTitle')
                }
              >
                <FolderInput size={13} />
                {t('image.batchMove')}
              </button>
            )}
            {!incognito && hasProjects && onBatchAddProjects && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBatchBusy || selectedDiskCount === 0}
                onClick={onBatchAddProjects}
                title={
                  selectedDiskCount === 0
                    ? t('image.batchAddProjectsNeedSaved')
                    : t('image.batchAddProjectsTitle')
                }
              >
                <FolderPlus size={13} />
                {t('image.batchAddProjects')}
              </button>
            )}
            {!incognito && hasProjects && onBatchCopy && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBatchBusy || selectedDiskCount === 0}
                onClick={onBatchCopy}
                title={
                  selectedDiskCount === 0 ? t('image.batchCopyNeedSaved') : t('workspace.copyTitle')
                }
              >
                <Copy size={13} />
                {t('image.batchCopy')}
              </button>
            )}
            {!incognito && onBatchEditTags && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={isBatchBusy || selectedDiskCount === 0}
                onClick={onBatchEditTags}
                title={
                  selectedDiskCount === 0 ? t('image.batchTagsNeedSaved') : t('image.batchTagsTitle')
                }
              >
                <Tag size={13} />
                {t('image.batchTags')}
              </button>
            )}
            <button
              type="button"
              className="btn-secondary-sm danger"
              disabled={isBatchBusy || selectedCount === 0}
              onClick={onBatchDelete}
            >
              <Trash2 size={13} />
              {t('image.batchDelete')}
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={isBatchBusy}
              onClick={onToggleSelectionMode}
            >
              <X size={13} />
              {t('image.batchDone')}
            </button>
          </div>
        </div>
      )}

      {isGenerating && isWaitingForEngine && (
        <div className="image-generating-banner">
          <Loader2 size={18} className="spin" />
          <strong>{t('image.waitingForRestart')}</strong>
        </div>
      )}
      {isGenerating && !isWaitingForEngine && (
        <div className="image-generating-banner">
          <Loader2 size={18} className="spin" />
          <div>
            <strong>
              {modelLabel} {referencesCount > 0 ? '圖生圖計算中…' : '圖像擴散採樣中…'}
            </strong>
            <span>
              已耗時 {elapsedSec} 秒 · 尺寸 {effectiveSize} · {isTurbo ? 'Turbo ' : ''}
              {steps} 步 · CFG {guidanceScale.toFixed(1)}
            </span>
          </div>
        </div>
      )}

      <div className={`image-gallery-body ${folderSidebarVisible ? 'has-folder-sidebar' : ''}`}>
        {folderSidebarVisible && onSelectFolder && (
          <ImageFolderSidebar
            folders={folders}
            counts={effectiveFolderCounts}
            selectedFolder={selectedFolder}
            dragPayload={dragPayload}
            onSelectFolder={onSelectFolder}
            onCreateFolder={(parentId) => onCreateFolder?.(parentId)}
            onEditFolder={(folder) => onEditFolder?.(folder)}
            onDeleteFolder={(folder) => onDeleteFolder?.(folder)}
            onStartFolderDrag={(folderId) => setDragPayload({ kind: 'folder', id: folderId })}
            onEndDrag={() => setDragPayload(null)}
            onDropOnFolder={handleDropOnFolder}
          />
        )}

        <div className="image-gallery-content">
          {canManageFolders && selectedFolder !== null && (
            <div className="image-folder-breadcrumb">
              <div className="image-folder-breadcrumb-trail">
                <button
                  type="button"
                  className="image-folder-crumb-btn"
                  onClick={() => onSelectFolder?.(null)}
                >
                  {t('image.allImages')}
                </button>
                {selectedFolder === UNCLASSIFIED_FOLDER_KEY ? (
                  <>
                    <ChevronRight size={12} className="image-folder-crumb-sep" />
                    <span className="image-folder-crumb-current">
                      {t('image.unclassifiedImages')}
                    </span>
                  </>
                ) : (
                  breadcrumb.map((crumb, idx) => {
                    const isLast = idx === breadcrumb.length - 1;
                    return (
                      <React.Fragment key={crumb.id}>
                        <ChevronRight size={12} className="image-folder-crumb-sep" />
                        {isLast ? (
                          <span className="image-folder-crumb-current">{crumb.name}</span>
                        ) : (
                          <button
                            type="button"
                            className="image-folder-crumb-btn"
                            onClick={() => onSelectFolder?.(crumb.id)}
                          >
                            {crumb.name}
                          </button>
                        )}
                      </React.Fragment>
                    );
                  })
                )}
              </div>
              <div className="image-folder-breadcrumb-actions">
                {activeFolderObj && (
                  <span className="image-folder-save-hint">{t('image.folderActiveSaveHint')}</span>
                )}
                {activeFolderObj && activeFolderHasChildren && onIncludeSubfoldersChange && (
                  <label className="image-folder-sub-toggle">
                    <input
                      type="checkbox"
                      checked={includeSubfolders}
                      onChange={(e) => onIncludeSubfoldersChange(e.target.checked)}
                    />
                    <span>{t('image.includeSubfolders')}</span>
                  </label>
                )}
                {activeFolderObj && onCreateFolder && (
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => onCreateFolder(activeFolderObj.id)}
                    title={t('image.createSubfolderTitle')}
                  >
                    <FolderPlus size={12} />
                    {t('image.createSubfolderTitle')}
                  </button>
                )}
              </div>
            </div>
          )}

          {totalCount === 0 && !isGenerating ? (
            <div className="image-gallery-empty">
              <Sparkles size={32} />
              <h3>
                {hasFilterActive
                  ? '沒有符合篩選條件的圖片'
                  : selectedFolder !== null
                  ? t('image.folderEmptyTitle')
                  : '準備開始本機 AI 繪圖'}
              </h3>
              <p>
                {hasFilterActive
                  ? '嘗試清除搜尋關鍵字、模型篩選或標籤條件。'
                  : selectedFolder !== null
                  ? t('image.folderEmptyHint')
                  : incognito
                  ? t('image.incognitoEmpty')
                  : '輸入 Prompt（支援中文與英文）與設定參數，或從上方貼入 / 拖曳 PNG 讀取生成參數，即可在本機生成並永久收藏高畫質圖像。'}
              </p>
            </div>
          ) : (
        <div className="image-gallery-grid">
          {sessionEntries.map((entry) => {
            const target: PreviewGalleryTarget = { kind: 'session', entry };
            const isSaving = savingEntryIds?.has(entry.id) ?? false;
            const selectionOrder = selectedOrderMap.get(previewKey(target));
            const isSelected = selectionOrder !== undefined;
            return (
              <div
                key={`session-${entry.id}`}
                className={`image-gallery-card ${selectionMode ? 'is-selectable' : ''} ${
                  isSelected ? 'is-selected' : ''
                }`}
              >
                <button
                  type="button"
                  className="image-gallery-thumb-btn"
                  onClick={() =>
                    selectionMode ? onToggleSelectTarget?.(target) : onOpenPreview(target)
                  }
                  title={
                    selectionMode
                      ? t(isSelected ? 'image.batchDeselectCard' : 'image.batchSelectCard')
                      : '放大預覽'
                  }
                >
                  <img src={entry.dataUrl} alt={entry.prompt} loading="lazy" />
                </button>
                {selectionMode && (
                  <button
                    type="button"
                    className={`image-card-select-btn ${isSelected ? 'is-selected' : ''}`}
                    aria-pressed={isSelected}
                    aria-label={t(
                      isSelected ? 'image.batchDeselectCard' : 'image.batchSelectCard',
                    )}
                    onClick={() => onToggleSelectTarget?.(target)}
                  >
                    {isSelected ? selectionOrder : null}
                  </button>
                )}
                <div className="image-card-badge-row">
                  {entry.savedToGallery ? (
                    <span className="image-card-badge is-saved">
                      {t('workspace.savedBadge')}
                    </span>
                  ) : (
                    <span className="image-card-badge">未存檔</span>
                  )}
                  {entry.seed != null && (
                    <span className="image-card-badge">Seed {entry.seed}</span>
                  )}
                </div>
                <div className="image-gallery-card-meta">
                  <p className="image-gallery-prompt" title={entry.prompt}>
                    {entry.prompt}
                  </p>
                  <div className="image-gallery-specs">
                    <span>{entry.size}</span>
                    <span>·</span>
                    <span>
                      {entry.steps}步 / CFG {entry.guidanceScale.toFixed(1)}
                    </span>
                    {entry.mode === 'edit' && (
                      <>
                        <span>·</span>
                        <span>i2i</span>
                      </>
                    )}
                    {(entry.references?.length ?? 0) > 0 && (
                      <>
                        <span>·</span>
                        <span>{entry.references!.length} 張參考</span>
                      </>
                    )}
                  </div>
                  {!selectionMode && (
                  <div className="image-gallery-card-actions">
                    {onSaveEntryToGallery ? (
                      <>
                        <button
                          type="button"
                          className="btn-secondary-sm image-card-action-icon"
                          disabled={entry.savedToGallery || isSaving}
                          onClick={() => onSaveEntryToGallery(entry)}
                          aria-label={t(
                            entry.savedToGallery
                              ? 'workspace.savedBadge'
                              : 'workspace.saveToLibrary',
                          )}
                          title={t(
                            entry.savedToGallery
                              ? 'workspace.savedBadge'
                              : incognito
                              ? 'workspace.saveToLibraryHint'
                              : 'image.saveToLocalGallery',
                          )}
                        >
                          {isSaving ? (
                            <Loader2 size={13} className="spin" />
                          ) : entry.savedToGallery ? (
                            <Check size={13} />
                          ) : (
                            <BookmarkPlus size={13} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm image-card-action-icon"
                          onClick={() => onUseTargetAsReference(target)}
                          aria-label="設為參考圖"
                          title="將此圖設為圖生圖參考圖"
                        >
                          <Layers size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm image-card-action-icon"
                          onClick={() => onSaveTargetPng(target)}
                          aria-label="匯出 PNG"
                          title="單純匯出 PNG（不含 Prompt 與參數）"
                        >
                          <Download size={13} />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-secondary-sm image-card-action-icon"
                          onClick={() => onSaveTargetPng(target)}
                          aria-label="匯出 PNG"
                          title="單純匯出 PNG（不含 Prompt 與參數）"
                        >
                          <Download size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm image-card-action-icon"
                          onClick={() => onUseTargetAsReference(target)}
                          aria-label="設為參考圖"
                          title="將此圖設為圖生圖參考圖"
                        >
                          <Layers size={13} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon"
                      onClick={() => onApplyTargetParams(target)}
                      aria-label="套用參數"
                      title="將此圖的 Prompt 與參數套用回左側表單"
                    >
                      <SlidersHorizontal size={13} />
                    </button>
                    {onSendTargetToCode && (
                      <button
                        type="button"
                        className="btn-secondary-sm image-card-action-icon"
                        onClick={() => onSendTargetToCode(target)}
                        aria-label={t('image.sendToCode')}
                        title={t('image.sendToCodeHint')}
                      >
                        <Code2 size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon danger"
                      onClick={() => onRemoveSessionItem(entry.id)}
                      aria-label="移除圖片"
                      title="移除此圖片"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  )}
                </div>
              </div>
            );
          })}

          {diskItems.map((item) => {
            const target: PreviewGalleryTarget = { kind: 'disk', item };
            const selectionOrder = selectedOrderMap.get(previewKey(target));
            const isSelected = selectionOrder !== undefined;
            const folderInfo = item.folderId ? folderNameMap.get(item.folderId) : undefined;
            const showFolderPill =
              canManageFolders &&
              folderInfo !== undefined &&
              selectedFolder !== item.folderId;
            return (
              <div
                key={`disk-${item.id}`}
                draggable={canManageFolders}
                onDragStart={
                  canManageFolders
                    ? (e) => {
                        const dragIds =
                          selectionMode && isSelected
                            ? selectedDiskItems.map((selected) => selected.id)
                            : [item.id];
                        setDragPayload({ kind: 'image', ids: dragIds });
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', `image:${item.id}`);
                      }
                    : undefined
                }
                onDragEnd={canManageFolders ? () => setDragPayload(null) : undefined}
                className={`image-gallery-card ${selectionMode ? 'is-selectable' : ''} ${
                  isSelected ? 'is-selected' : ''
                }`}
              >
                <LazyGalleryThumb
                  item={item}
                  title={
                    selectionMode
                      ? t(isSelected ? 'image.batchDeselectCard' : 'image.batchSelectCard')
                      : '放大預覽'
                  }
                  onClick={() =>
                    selectionMode ? onToggleSelectTarget?.(target) : onOpenPreview(target)
                  }
                />
                {selectionMode && (
                  <button
                    type="button"
                    className={`image-card-select-btn ${isSelected ? 'is-selected' : ''}`}
                    aria-pressed={isSelected}
                    aria-label={t(
                      isSelected ? 'image.batchDeselectCard' : 'image.batchSelectCard',
                    )}
                    onClick={() => onToggleSelectTarget?.(target)}
                  >
                    {isSelected ? selectionOrder : null}
                  </button>
                )}
                <div className="image-gallery-card-meta">
                  <p className="image-gallery-prompt" title={item.prompt || item.fileName}>
                    {item.prompt || item.fileName}
                  </p>
                  <div className="image-gallery-specs">
                    <span>{item.size}</span>
                    {item.steps > 0 && (
                      <>
                        <span>·</span>
                        <span>
                          {item.steps}步 / CFG {item.guidanceScale.toFixed(1)}
                        </span>
                      </>
                    )}
                    {item.seed != null && (
                      <>
                        <span>·</span>
                        <span>Seed {item.seed}</span>
                      </>
                    )}
                    {item.sourceRefThumb && (
                      <>
                        <span>·</span>
                        <span>對比</span>
                      </>
                    )}
                    {(item.referenceCount ?? 0) > 0 && (
                      <>
                        <span>·</span>
                        <span>{item.referenceCount} 張參考</span>
                      </>
                    )}
                  </div>
                  {(showFolderPill ||
                    isSharedAcrossProjects(item.projectIds) ||
                    (item.tags?.length ?? 0) > 0) && (
                    <div className="image-card-tags">
                      {showFolderPill && folderInfo && (
                        <button
                          type="button"
                          className="image-card-folder-pill"
                          title={folderInfo.pathLabel}
                          onClick={() => onSelectFolder?.(item.folderId!)}
                        >
                          <Folder size={10} />
                          <span>{folderInfo.name}</span>
                        </button>
                      )}
                      {isSharedAcrossProjects(item.projectIds) && (
                        <button
                          type="button"
                          className="image-card-project-pill"
                          title={t('workspace.sharedBadgeTooltip', {
                            count: item.projectIds!.length,
                          })}
                          onClick={() => onManageItemProjects?.(item)}
                        >
                          <FolderPlus size={10} />
                          <span>
                            {t('workspace.sharedBadge', { count: item.projectIds!.length })}
                          </span>
                        </button>
                      )}
                      {item.tags?.map((tag) => {
                        const isActive = selectedTag.toLowerCase() === tag.toLowerCase();
                        return onSelectedTagChange && !selectionMode ? (
                          <button
                            key={tag}
                            type="button"
                            className={`image-card-tag-pill ${isActive ? 'active' : ''}`}
                            title={t('image.tagFilterHint', { tag })}
                            onClick={() => onSelectedTagChange(isActive ? '' : tag)}
                          >
                            #{tag}
                          </button>
                        ) : (
                          <span key={tag} className="image-card-tag-pill">
                            #{tag}
                          </span>
                        );
                      })}
                    </div>
                  )}
                  {!selectionMode && (
                  <div className="image-gallery-card-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon"
                      onClick={() => onSaveTargetPng(target)}
                      aria-label="匯出 PNG"
                      title="單純匯出 PNG（不含 Prompt 與參數）"
                    >
                      <Download size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon"
                      onClick={() => onUseTargetAsReference(target)}
                      aria-label="設為參考圖"
                      title="將此圖設為圖生圖參考圖"
                    >
                      <Layers size={13} />
                    </button>
                    {onMoveItemToFolder && !incognito && (
                      <button
                        type="button"
                        className="btn-secondary-sm image-card-action-icon"
                        onClick={() => onMoveItemToFolder(item)}
                        title={t('image.moveToFolder')}
                        aria-label={t('image.moveToFolder')}
                      >
                        <Folder size={13} />
                      </button>
                    )}
                    {onManageItemProjects && hasProjects && !incognito && (
                      <button
                        type="button"
                        className="btn-secondary-sm image-card-action-icon"
                        onClick={() => onManageItemProjects(item)}
                        title={t('workspace.addToProjects')}
                        aria-label={t('workspace.addToProjects')}
                      >
                        <FolderPlus size={13} />
                      </button>
                    )}
                    {onEditItemTags && (
                      <button
                        type="button"
                        className="btn-secondary-sm image-card-action-icon"
                        onClick={() => onEditItemTags(item)}
                        title={t('image.editTags')}
                        aria-label={t('image.editTags')}
                      >
                        <Tag size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon"
                      onClick={() => onApplyTargetParams(target)}
                      aria-label="套用參數"
                      title="將此圖的 Prompt 與參數套用回左側表單"
                    >
                      <SlidersHorizontal size={13} />
                    </button>
                    {onSendTargetToCode && (
                      <button
                        type="button"
                        className="btn-secondary-sm image-card-action-icon"
                        onClick={() => onSendTargetToCode(target)}
                        aria-label={t('image.sendToCode')}
                        title={t('image.sendToCodeHint')}
                      >
                        <Code2 size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm image-card-action-icon danger"
                      onClick={() => onDeleteDiskItem(item)}
                      aria-label="刪除圖片"
                      title="刪除圖片與本機檔案"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
        </div>
      </div>
    </section>
  );
};
