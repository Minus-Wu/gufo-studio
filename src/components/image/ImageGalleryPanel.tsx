import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  BookmarkPlus,
  Check,
  CheckSquare,
  Columns2,
  Copy,
  Download,
  FolderInput,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Search,
  SlidersHorizontal,
  Sparkles,
  SquareSplitHorizontal,
  Star,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  GeneratedImageEntry,
  ImageGalleryItem,
  ImageGallerySettings,
} from '../../utils/imageEncoding';
import { previewKey, type PreviewGalleryTarget } from '../../utils/imagePreview';
import { useT } from '../../utils/useI18n';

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
  favoritesOnly: boolean;
  selectedModel: string;
  availableTags?: string[];
  selectedTag?: string;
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
  onFavoritesOnlyChange: (val: boolean) => void;
  onSelectedModelChange: (val: string) => void;
  onSelectedTagChange?: (val: string) => void;
  onChooseOutputDir: () => void;
  onToggleAutoSave: (enabled: boolean) => void;
  onToggleFavorite: (item: ImageGalleryItem) => void;
  onEditItemTags?: (item: ImageGalleryItem) => void;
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
  favoritesOnly,
  selectedModel,
  availableTags = [],
  selectedTag = '',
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
  onFavoritesOnlyChange,
  onSelectedModelChange,
  onSelectedTagChange,
  onChooseOutputDir,
  onToggleAutoSave,
  onToggleFavorite,
  onEditItemTags,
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
  onBatchEditTags,
  onBatchDelete,
}) => {
  const { t } = useT();
  const importInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const totalCount = diskItems.length + sessionEntries.length;
  const canImport = !incognito && Boolean(onImportPngFiles);
  const selectedOrderMap = new Map(selectedKeys.map((key, idx) => [key, idx + 1]));
  const selectedCount = selectedKeys.length;
  const allSelected = totalCount > 0 && selectedCount >= totalCount;
  const selectedDiskCount = diskItems.filter((item) =>
    selectedOrderMap.has(previewKey({ kind: 'disk', item })),
  ).length;
  const compareDisabled = isBatchBusy || selectedCount !== 2;

  return (
    <section
      className={`image-gallery-panel ${isDragOver ? 'is-drag-over' : ''}`}
      onDragEnter={
        canImport
          ? (e) => {
              e.preventDefault();
              dragDepthRef.current += 1;
              setIsDragOver(true);
            }
          : undefined
      }
      onDragOver={
        canImport
          ? (e) => {
              e.preventDefault();
            }
          : undefined
      }
      onDragLeave={
        canImport
          ? () => {
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setIsDragOver(false);
            }
          : undefined
      }
      onDrop={
        canImport
          ? (e) => {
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

          <button
            type="button"
            className={`btn-secondary-sm ${favoritesOnly ? 'active' : ''}`}
            onClick={() => onFavoritesOnlyChange(!favoritesOnly)}
            title="只顯示已收藏的圖片"
          >
            <Star size={13} fill={favoritesOnly ? 'currentColor' : 'none'} />
            收藏
          </button>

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

      {totalCount === 0 && !isGenerating ? (
        <div className="image-gallery-empty">
          <Sparkles size={32} />
          <h3>
            {searchQuery || favoritesOnly || selectedModel || selectedTag
              ? '沒有符合篩選條件的圖片'
              : '準備開始本機 AI 繪圖'}
          </h3>
          <p>
            {searchQuery || favoritesOnly || selectedModel || selectedTag
              ? '嘗試清除搜尋關鍵字、模型篩選、標籤或收藏條件。'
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
                          className="btn-secondary-sm"
                          disabled={entry.savedToGallery || isSaving}
                          onClick={() => onSaveEntryToGallery(entry)}
                          title={t(
                            incognito
                              ? 'workspace.saveToLibraryHint'
                              : 'image.saveToLocalGallery',
                          )}
                        >
                          {isSaving ? (
                            <Loader2 size={12} className="spin" />
                          ) : entry.savedToGallery ? (
                            <Check size={12} />
                          ) : (
                            <BookmarkPlus size={12} />
                          )}
                          {t(
                            entry.savedToGallery
                              ? 'workspace.savedBadge'
                              : 'workspace.saveToLibrary',
                          )}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => onUseTargetAsReference(target)}
                          title="將此圖設為圖生圖參考圖"
                        >
                          <Layers size={12} />
                          參考
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => onSaveTargetPng(target)}
                          title="單純匯出 PNG（不含 Prompt 與參數）"
                          aria-label="匯出 PNG"
                        >
                          <Download size={12} />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => onSaveTargetPng(target)}
                          title="單純匯出 PNG（不含 Prompt 與參數）"
                        >
                          <Download size={12} />
                          匯出
                        </button>
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() => onUseTargetAsReference(target)}
                          title="將此圖設為圖生圖參考圖"
                        >
                          <Layers size={12} />
                          參考
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onApplyTargetParams(target)}
                      title="將此圖的 Prompt 與參數套用回左側表單"
                    >
                      <SlidersHorizontal size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm danger"
                      onClick={() => onRemoveSessionItem(entry.id)}
                      title="移除此圖片"
                    >
                      <Trash2 size={12} />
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
            return (
              <div
                key={`disk-${item.id}`}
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
                {selectionMode ? (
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
                ) : (
                  <button
                    type="button"
                    className={`image-card-fav-btn ${item.favorite ? 'active' : ''}`}
                    onClick={() => onToggleFavorite(item)}
                    title={item.favorite ? '取消收藏' : '加入收藏'}
                  >
                    <Star size={14} fill={item.favorite ? 'currentColor' : 'none'} />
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
                  {(item.tags?.length ?? 0) > 0 && (
                    <div className="image-card-tags">
                      {item.tags!.map((tag) => {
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
                      className="btn-secondary-sm"
                      onClick={() => onSaveTargetPng(target)}
                      title="單純匯出 PNG（不含 Prompt 與參數）"
                    >
                      <Download size={12} />
                      匯出
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onUseTargetAsReference(target)}
                      title="將此圖設為圖生圖參考圖"
                    >
                      <Layers size={12} />
                      參考
                    </button>
                    {onEditItemTags && (
                      <button
                        type="button"
                        className="btn-secondary-sm"
                        onClick={() => onEditItemTags(item)}
                        title={t('image.editTags')}
                        aria-label={t('image.editTags')}
                      >
                        <Tag size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onApplyTargetParams(target)}
                      title="將此圖的 Prompt 與參數套用回左側表單"
                    >
                      <SlidersHorizontal size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm danger"
                      onClick={() => onDeleteDiskItem(item)}
                      title="刪除圖片與本機檔案"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
