import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type {
  GeneratedImageEntry,
  ImageGalleryItem,
  ImageGallerySettings,
} from '../../utils/imageEncoding';
import { useT } from '../../utils/useI18n';
import { BeforeAfterSlider } from './BeforeAfterSlider';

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

export function invalidateGalleryThumbCache(id?: string) {
  if (id) {
    thumbLruCache.delete(id);
  } else {
    thumbLruCache.clear();
  }
}

export type PreviewGalleryTarget =
  | { kind: 'disk'; item: ImageGalleryItem }
  | { kind: 'session'; entry: GeneratedImageEntry };

interface LazyGalleryThumbProps {
  item: ImageGalleryItem;
  onClick: () => void;
}

export const LazyGalleryThumb: React.FC<LazyGalleryThumbProps> = ({ item, onClick }) => {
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
      invoke<string>('image_gallery_get_thumbnail', { id: item.id })
        .then((src) => {
          if (cancelled) return;
          putThumbCache(item.id, src);
          setLoadedSrc(src);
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
      title="放大預覽"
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
  isLoadingGallery: boolean;
  isGenerating: boolean;
  /** 取消前一個生成後，引擎仍在重新載入；此時尚未開始運算。 */
  isWaitingForEngine: boolean;
  activeFamily: string;
  referencesCount: number;
  elapsedSec: number;
  effectiveSize: string;
  isTurbo: boolean;
  steps: number;
  guidanceScale: number;
  onSearchQueryChange: (val: string) => void;
  onFavoritesOnlyChange: (val: boolean) => void;
  onSelectedModelChange: (val: string) => void;
  onChooseOutputDir: () => void;
  onToggleAutoSave: (enabled: boolean) => void;
  onToggleFavorite: (item: ImageGalleryItem) => void;
  onDeleteDiskItem: (item: ImageGalleryItem) => void;
  onRemoveSessionItem: (id: string) => void;
  onSetPreviewTarget: (target: PreviewGalleryTarget | null) => void;
  onClearGallery: () => void;
  onSaveTargetPng: (target: PreviewGalleryTarget) => void;
  onUseTargetAsReference: (target: PreviewGalleryTarget) => void;
  onApplyTargetParams: (target: PreviewGalleryTarget) => void;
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
  isLoadingGallery,
  isGenerating,
  isWaitingForEngine,
  activeFamily,
  referencesCount,
  elapsedSec,
  effectiveSize,
  isTurbo,
  steps,
  guidanceScale,
  onSearchQueryChange,
  onFavoritesOnlyChange,
  onSelectedModelChange,
  onChooseOutputDir,
  onToggleAutoSave,
  onToggleFavorite,
  onDeleteDiskItem,
  onRemoveSessionItem,
  onSetPreviewTarget,
  onClearGallery,
  onSaveTargetPng,
  onUseTargetAsReference,
  onApplyTargetParams,
}) => {
  const { t } = useT();
  const totalCount = diskItems.length + sessionEntries.length;

  return (
    <section className="image-gallery-panel">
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
              placeholder="搜尋 Prompt、模型或 Seed…"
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
              {activeFamily === 'flux'
                ? 'FLUX.2 '
                : activeFamily === 'z-image'
                  ? 'Z-Image '
                  : activeFamily === 'sd15'
                    ? 'SD1.5 '
                    : 'SDXL '}
              {referencesCount > 0 ? '圖生圖計算中…' : '圖像擴散採樣中…'}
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
            {searchQuery || favoritesOnly || selectedModel
              ? '沒有符合篩選條件的圖片'
              : '準備開始本機 AI 繪圖'}
          </h3>
          <p>
            {searchQuery || favoritesOnly || selectedModel
              ? '嘗試清除搜尋關鍵字、模型篩選或收藏條件。'
              : incognito
              ? t('image.incognitoEmpty')
              : '輸入 Prompt（支援中文與英文）與設定參數，或從上方貼入 / 拖曳 PNG 讀取生成參數，即可在本機生成並永久收藏高畫質圖像。'}
          </p>
        </div>
      ) : (
        <div className="image-gallery-grid">
          {sessionEntries.map((entry) => {
            const target: PreviewGalleryTarget = { kind: 'session', entry };
            return (
              <div key={`session-${entry.id}`} className="image-gallery-card">
                <button
                  type="button"
                  className="image-gallery-thumb-btn"
                  onClick={() => onSetPreviewTarget(target)}
                  title="放大預覽"
                >
                  <img src={entry.dataUrl} alt={entry.prompt} loading="lazy" />
                </button>
                <div className="image-card-badge-row">
                  <span className="image-card-badge">未存檔</span>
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
                  </div>
                  <div className="image-gallery-card-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onSaveTargetPng(target)}
                      title="另存 PNG（含生成參數 Metadata）"
                    >
                      <Download size={12} />
                      存檔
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
                </div>
              </div>
            );
          })}

          {diskItems.map((item) => {
            const target: PreviewGalleryTarget = { kind: 'disk', item };
            return (
              <div key={`disk-${item.id}`} className="image-gallery-card">
                <LazyGalleryThumb
                  item={item}
                  onClick={() => onSetPreviewTarget(target)}
                />
                <button
                  type="button"
                  className={`image-card-fav-btn ${item.favorite ? 'active' : ''}`}
                  onClick={() => onToggleFavorite(item)}
                  title={item.favorite ? '取消收藏' : '加入收藏'}
                >
                  <Star size={14} fill={item.favorite ? 'currentColor' : 'none'} />
                </button>
                <div className="image-gallery-card-meta">
                  <p className="image-gallery-prompt" title={item.prompt}>
                    {item.prompt}
                  </p>
                  <div className="image-gallery-specs">
                    <span>{item.size}</span>
                    <span>·</span>
                    <span>
                      {item.steps}步 / CFG {item.guidanceScale.toFixed(1)}
                    </span>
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
                  </div>
                  <div className="image-gallery-card-actions">
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => onSaveTargetPng(target)}
                      title="另存 PNG（含生成參數 Metadata）"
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
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

interface ImagePreviewModalProps {
  target: PreviewGalleryTarget;
  onClose: () => void;
  onSavePng: (target: PreviewGalleryTarget) => void;
  onUseAsReference: (target: PreviewGalleryTarget) => void;
  onApplyParams: (target: PreviewGalleryTarget) => void;
  onToggleFavorite?: (item: ImageGalleryItem) => void;
  /** 沒有其他專案可以移動時不提供。 */
  onMoveToProject?: (item: ImageGalleryItem) => void;
}

export const ImagePreviewModal: React.FC<ImagePreviewModalProps> = ({
  target,
  onClose,
  onSavePng,
  onUseAsReference,
  onApplyParams,
  onToggleFavorite,
  onMoveToProject,
}) => {
  const { t } = useT();
  const [loadedFullUrl, setLoadedFullUrl] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [compareMode, setCompareMode] = useState(false);

  const diskItemId = target.kind === 'disk' ? target.item.id : null;

  useEffect(() => {
    if (!diskItemId) return;
    let cancelled = false;
    invoke<string>('image_gallery_read_full', { id: diskItemId })
      .then((src) => {
        if (!cancelled) setLoadedFullUrl(src);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [diskItemId]);

  const meta =
    target.kind === 'disk'
      ? {
          prompt: target.item.prompt,
          negativePrompt: target.item.negativePrompt,
          modelName: target.item.modelName,
          size: target.item.size,
          steps: target.item.steps,
          guidanceScale: target.item.guidanceScale,
          strength: target.item.strength,
          seed: target.item.seed,
          loras: target.item.loras,
          sourceRefThumb: target.item.sourceRefThumb,
          favorite: target.item.favorite,
        }
      : {
          prompt: target.entry.prompt,
          negativePrompt: target.entry.negativePrompt,
          modelName: target.entry.modelName,
          size: target.entry.size,
          steps: target.entry.steps,
          guidanceScale: target.entry.guidanceScale,
          strength: target.entry.strength,
          seed: target.entry.seed,
          loras: target.entry.loras ?? [],
          sourceRefThumb: target.entry.sourceRefThumb ?? null,
          favorite: Boolean(target.entry.favorite),
        };

  const displaySrc =
    target.kind === 'session'
      ? target.entry.dataUrl
      : (loadedFullUrl ?? thumbLruCache.get(target.item.id) ?? null);

  return (
    <div className="modal-overlay image-lightbox-overlay" onClick={onClose}>
      <div className="image-lightbox-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="image-lightbox-top">
          <span className="image-lightbox-title">
            {meta.modelName} · {meta.size} · {meta.steps}步 · CFG {meta.guidanceScale.toFixed(1)}
            {meta.seed != null ? ` · Seed ${meta.seed}` : ''}
          </span>
          <div className="image-lightbox-top-actions">
            {meta.sourceRefThumb && displaySrc && (
              <button
                type="button"
                className={`btn-secondary-sm ${compareMode ? 'active' : ''}`}
                onClick={() => setCompareMode((prev) => !prev)}
                title="切換原圖 / 生成結果左右拖曳對比"
              >
                <ExternalLink size={13} />
                {compareMode ? '顯示成品' : '前後對比'}
              </button>
            )}
            {target.kind === 'disk' && onToggleFavorite && (
              <button
                type="button"
                className={`btn-secondary-sm ${meta.favorite ? 'active' : ''}`}
                onClick={() => onToggleFavorite(target.item)}
                title={meta.favorite ? '取消收藏' : '加入收藏'}
              >
                <Star size={13} fill={meta.favorite ? 'currentColor' : 'none'} />
                {meta.favorite ? '已收藏' : '收藏'}
              </button>
            )}
            {target.kind === 'disk' && onMoveToProject && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onMoveToProject(target.item)}
              >
                <FolderInput size={13} />
                {t('workspace.move')}
              </button>
            )}
            <button type="button" className="btn-icon" onClick={onClose} title="關閉預覽">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="image-lightbox-body">
          {displaySrc ? (
            compareMode && meta.sourceRefThumb ? (
              <BeforeAfterSlider
                beforeUrl={meta.sourceRefThumb}
                afterUrl={displaySrc}
                beforeLabel="參考原圖"
                afterLabel="生成結果"
              />
            ) : (
              <img src={displaySrc} alt={meta.prompt} />
            )
          ) : loadFailed ? (
            <div className="image-lightbox-loading">
              <ImageIcon size={28} />
              <span>無法讀取原圖檔案（可能已被移動或刪除）</span>
            </div>
          ) : (
            <div className="image-lightbox-loading">
              <Loader2 size={24} className="spin" />
              <span>載入高解析原圖中…</span>
            </div>
          )}
        </div>

        <div className="image-lightbox-footer">
          <div className="image-lightbox-meta-details">
            <p className="image-lightbox-prompt">{meta.prompt}</p>
            {(meta.negativePrompt || meta.loras.length > 0 || meta.strength != null) && (
              <div className="image-lightbox-submeta">
                {meta.strength != null && <span>Strength: {meta.strength.toFixed(2)}</span>}
                {meta.loras.length > 0 && (
                  <span>
                    LoRA: {meta.loras.map((l) => `${l.name}:${l.scale.toFixed(2)}`).join(', ')}
                  </span>
                )}
                {meta.negativePrompt && <span>Neg: {meta.negativePrompt}</span>}
              </div>
            )}
          </div>
          <div className="image-lightbox-actions">
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => onApplyParams(target)}
            >
              <SlidersHorizontal size={13} />
              套用參數
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => onUseAsReference(target)}
            >
              <Layers size={13} />
              設為參考圖
            </button>
            <button type="button" className="btn-primary-sm" onClick={() => onSavePng(target)}>
              <Download size={13} />
              匯出 PNG
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
