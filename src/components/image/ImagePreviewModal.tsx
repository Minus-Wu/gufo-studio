import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  ExternalLink,
  FolderInput,
  Image as ImageIcon,
  Layers,
  Loader2,
  SlidersHorizontal,
  Star,
  X,
} from 'lucide-react';
import type { ImageGalleryItem } from '../../utils/imageEncoding';
import {
  activeTarget,
  FullImageCache,
  ImagePreview,
  isSideBySide,
  PreviewGalleryTarget,
  previewIndex,
  showInPane,
  sideBySidePartner,
  stepTarget,
  toggleBeforeAfter,
  toggleSideBySide,
} from '../../utils/imagePreview';
import { useStableCallback } from '../../utils/useStableCallback';
import { useT } from '../../utils/useI18n';
import { BeforeAfterSlider } from './BeforeAfterSlider';
import { getCachedThumb } from './ImageGalleryPanel';

const detailsOf = (target: PreviewGalleryTarget) => {
  const source = target.kind === 'disk' ? target.item : target.entry;
  return {
    prompt: source.prompt,
    negativePrompt: source.negativePrompt,
    modelName: source.modelName,
    size: source.size,
    steps: source.steps,
    guidanceScale: source.guidanceScale,
    strength: source.strength,
    seed: source.seed,
    loras: source.loras ?? [],
    sourceRefThumb: source.sourceRefThumb ?? null,
    favorite: Boolean(source.favorite),
  };
};

/** 圖庫圖片先顯示縮圖，讀到原圖後再換上。 */
function useFullImage(target: PreviewGalleryTarget, cache: FullImageCache) {
  const diskId = target.kind === 'disk' ? target.item.id : null;
  const [result, setResult] = useState<{ id: string; src: string | null } | null>(null);

  useEffect(() => {
    if (!diskId) return;
    let cancelled = false;
    const finish = (src: string | null) => {
      if (!cancelled) setResult({ id: diskId, src });
    };
    cache.load(diskId).then(finish, () => finish(null));
    return () => {
      cancelled = true;
    };
  }, [cache, diskId]);

  if (target.kind === 'session') return { src: target.entry.dataUrl, failed: false };
  // 切換後，結果仍可能是前一張的
  const current = result?.id === target.item.id ? result : null;
  return {
    src: current?.src ?? cache.peek(target.item.id) ?? getCachedThumb(target.item.id) ?? null,
    failed: current !== null && current.src === null,
  };
}

interface PreviewImageProps {
  target: PreviewGalleryTarget;
  cache: FullImageCache;
  beforeAfter?: boolean;
}

const PreviewImage: React.FC<PreviewImageProps> = ({ target, cache, beforeAfter = false }) => {
  const { src, failed } = useFullImage(target, cache);
  const { prompt, sourceRefThumb } = detailsOf(target);

  if (src && beforeAfter && sourceRefThumb) {
    return (
      <BeforeAfterSlider
        beforeUrl={sourceRefThumb}
        afterUrl={src}
        beforeLabel="參考原圖"
        afterLabel="生成結果"
      />
    );
  }
  if (src) return <img className="image-lightbox-img" src={src} alt={prompt} />;
  return failed ? (
    <div className="image-lightbox-loading">
      <ImageIcon size={28} />
      <span>無法讀取原圖檔案（可能已被移動或刪除）</span>
    </div>
  ) : (
    <div className="image-lightbox-loading">
      <Loader2 size={24} className="spin" />
      <span>載入高解析原圖中…</span>
    </div>
  );
};

interface ImagePreviewModalProps {
  preview: ImagePreview;
  /** 可以切換的圖片，順序與圖庫相同。 */
  targets: PreviewGalleryTarget[];
  /** 工作台切到背景或上方還有其他視窗時為 false，不可攔截按鍵。 */
  keyboardEnabled: boolean;
  onChange: (preview: ImagePreview) => void;
  onClose: () => void;
  onSavePng: (target: PreviewGalleryTarget) => void;
  onUseAsReference: (target: PreviewGalleryTarget) => void;
  onApplyParams: (target: PreviewGalleryTarget) => void;
  onToggleFavorite?: (item: ImageGalleryItem) => void;
  /** 沒有其他專案可以移動時不提供。 */
  onMoveToProject?: (item: ImageGalleryItem) => void;
}

export const ImagePreviewModal: React.FC<ImagePreviewModalProps> = ({
  preview,
  targets,
  keyboardEnabled,
  onChange,
  onClose,
  onSavePng,
  onUseAsReference,
  onApplyParams,
  onToggleFavorite,
  onMoveToProject,
}) => {
  const { t } = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [cache] = useState(
    () => new FullImageCache((id) => invoke<string>('image_gallery_read_full', { id })),
  );

  const target = activeTarget(preview);
  const sideBySide = isSideBySide(preview);
  const meta = detailsOf(target);
  // Seed 通常是同一批圖片唯一的差異，放在最前面，視窗較窄時才不會被截掉
  const specs = [
    meta.seed != null && `Seed ${meta.seed}`,
    meta.modelName,
    meta.size,
    `${meta.steps}步`,
    `CFG ${meta.guidanceScale.toFixed(1)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const previous = useMemo(() => stepTarget(preview, targets, -1), [preview, targets]);
  const next = useMemo(() => stepTarget(preview, targets, 1), [preview, targets]);
  const canCompare = sideBySide || sideBySidePartner(targets, target) !== null;

  // 焦點若留在背後的縮圖，按空白鍵會重新開啟那一張
  useEffect(() => dialogRef.current?.focus(), []);

  // 先讀取前後兩張，切換時才能直接看到原圖
  const nextId = next?.kind === 'disk' ? next.item.id : null;
  const previousId = previous?.kind === 'disk' ? previous.item.id : null;
  useEffect(() => {
    for (const id of [nextId, previousId]) {
      if (id) cache.load(id).catch(() => {});
    }
  }, [cache, nextId, previousId]);

  const handleKeyDown = useStableCallback((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const input = e.target instanceof Element ? e.target.closest('input, textarea, select') : null;
    const isSlider = input instanceof HTMLInputElement && input.type === 'range';
    if (input && !(isSlider && e.key === 'Escape')) return;

    if (e.key === 'Escape') {
      onClose();
      return;
    }
    const step = e.key === 'ArrowLeft' ? previous : e.key === 'ArrowRight' ? next : null;
    if (!step || e.repeat) return;
    e.preventDefault();
    onChange(showInPane(preview, preview.active, step));
  });
  useEffect(() => {
    if (!keyboardEnabled) return;
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown, keyboardEnabled]);

  const positionOf = (shown: PreviewGalleryTarget) => {
    const index = previewIndex(targets, shown);
    return index < 0 ? null : (
      <span
        className="image-lightbox-position"
        aria-label={t('image.position', { index: index + 1, total: targets.length })}
      >
        {index + 1} / {targets.length}
      </span>
    );
  };

  const stepButton = (step: -1 | 1, side: 0 | 1, className: string) => {
    const destination = stepTarget(preview, targets, step, side);
    const label = t(step === -1 ? 'image.previous' : 'image.next');
    const Icon = step === -1 ? ChevronLeft : ChevronRight;
    return (
      <button
        type="button"
        className={className}
        disabled={!destination}
        onClick={() => destination && onChange(showInPane(preview, side, destination))}
        title={label}
        aria-label={label}
      >
        <Icon size={sideBySide ? 18 : 26} />
      </button>
    );
  };

  return (
    <div className="modal-overlay image-lightbox-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className={`image-lightbox-dialog ${sideBySide ? 'side-by-side' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('image.preview')}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="image-lightbox-top">
          {!sideBySide && positionOf(target)}
          <span className="image-lightbox-title" title={specs}>
            {specs}
          </span>
          <div className="image-lightbox-top-actions">
            <button
              type="button"
              className={`btn-secondary-sm ${sideBySide ? 'active' : ''}`}
              onClick={() => onChange(toggleSideBySide(preview, targets))}
              disabled={!canCompare}
              aria-pressed={sideBySide}
              title={t('image.sideBySideHint')}
            >
              <Columns2 size={13} />
              {t('image.sideBySide')}
            </button>
            {meta.sourceRefThumb && (
              <button
                type="button"
                className={`btn-secondary-sm ${preview.beforeAfter ? 'active' : ''}`}
                onClick={() => onChange(toggleBeforeAfter(preview))}
                title="切換原圖 / 生成結果左右拖曳對比"
              >
                <ExternalLink size={13} />
                {preview.beforeAfter ? '顯示成品' : '前後對比'}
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
          {sideBySide ? (
            preview.shown.map((shown, index) => {
              const side = index as 0 | 1;
              const { seed } = detailsOf(shown);
              return (
                <div
                  key={side}
                  className={`image-lightbox-pane ${preview.active === side ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className="image-lightbox-pane-select"
                    aria-pressed={preview.active === side}
                    onClick={() => onChange({ ...preview, active: side })}
                    title={t('image.selectPane')}
                  >
                    <PreviewImage target={shown} cache={cache} />
                  </button>
                  <div className="image-lightbox-pane-bar">
                    {stepButton(-1, side, 'btn-icon')}
                    <span className="image-lightbox-pane-info">
                      {positionOf(shown)}
                      {seed != null && <span>Seed {seed}</span>}
                    </span>
                    {stepButton(1, side, 'btn-icon')}
                  </div>
                </div>
              );
            })
          ) : (
            <>
              {stepButton(-1, 0, 'image-lightbox-step')}
              <div className="image-lightbox-stage">
                <PreviewImage target={target} cache={cache} beforeAfter={preview.beforeAfter} />
              </div>
              {stepButton(1, 0, 'image-lightbox-step')}
            </>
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
