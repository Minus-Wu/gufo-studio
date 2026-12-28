import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  BookmarkPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Download,
  FileCode,
  Folder,
  FolderInput,
  FolderPlus,
  History,
  Image as ImageIcon,
  Layers,
  Loader2,
  Package,
  SlidersHorizontal,
  SquareSplitHorizontal,
  Tag,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { GeneratedImageEntry, ImageGalleryItem } from '../../utils/imageEncoding';
import {
  activeTarget,
  CompareLayout,
  comparePartner,
  FullImageCache,
  ImagePreview,
  isPaired,
  isSameBatch,
  pickTarget,
  PreviewGalleryTarget,
  previewIndex,
  showInPane,
  stepTarget,
  toggleLayout,
} from '../../utils/imagePreview';
import { FIT_ZOOM, ImageZoom, ZOOM_STEP, zoomAt } from '../../utils/imageZoom';
import { useStableCallback } from '../../utils/useStableCallback';
import { useT } from '../../utils/useI18n';
import { BatchStrip } from './BatchStrip';
import { CompareSlider } from './CompareSlider';
import { getCachedThumb } from './ImageGalleryPanel';
import { measureZoomArea, UpdateZoom, ZoomLayer, ZoomPane } from './ZoomPane';

const SIDE_NAMES = ['A', 'B'] as const;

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
  zoom: ImageZoom;
  onZoom: UpdateZoom;
}

const PreviewImage: React.FC<PreviewImageProps> = ({ target, cache, zoom, onZoom }) => {
  const { src, failed } = useFullImage(target, cache);
  const { prompt, size } = detailsOf(target);

  if (src) return <ZoomLayer src={src} alt={prompt} size={size} zoom={zoom} onZoom={onZoom} />;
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
  onSavePng: (target: PreviewGalleryTarget, options?: { stripMetadata?: boolean }) => void;
  onExportBundle?: (target: PreviewGalleryTarget) => void;
  onSaveToGallery?: (entry: GeneratedImageEntry) => void;
  savingEntryIds?: ReadonlySet<string>;
  onUseAsReference: (target: PreviewGalleryTarget) => void;
  onApplyParams: (target: PreviewGalleryTarget) => void;
  onSendToCode?: (target: PreviewGalleryTarget) => void;
  onEditTags?: (item: ImageGalleryItem) => void;
  onMoveToFolder?: (item: ImageGalleryItem) => void;
  /** 沒有其他專案可以移動時不提供。 */
  onMoveToProject?: (item: ImageGalleryItem) => void;
  /** 沒有其他專案可以複製時不提供。 */
  onCopyToProject?: (item: ImageGalleryItem) => void;
  /** 沒有其他專案可以共享時不提供。 */
  onManageProjects?: (item: ImageGalleryItem) => void;
}

export const ImagePreviewModal: React.FC<ImagePreviewModalProps> = ({
  preview,
  targets,
  keyboardEnabled,
  onChange,
  onClose,
  onSavePng,
  onExportBundle,
  onSaveToGallery,
  savingEntryIds,
  onUseAsReference,
  onApplyParams,
  onSendToCode,
  onEditTags,
  onMoveToFolder,
  onMoveToProject,
  onCopyToProject,
  onManageProjects,
}) => {
  const { t } = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const pressedBackdropRef = useRef(false);
  const [cache] = useState(
    () => new FullImageCache((id) => invoke<string>('image_gallery_read_full', { id })),
  );

  const target = activeTarget(preview);
  const paired = isPaired(preview);
  const batch = useMemo(
    () => targets.filter((candidate) => isSameBatch(candidate, target)),
    [targets, target],
  );

  // 同一次生成的圖片之間保留縮放，才能來回比較同一處；換到其他圖片時還原
  const [zoom, setZoom] = useState(FIT_ZOOM);
  const [zoomedTarget, setZoomedTarget] = useState(target);
  if (zoomedTarget !== target) {
    setZoomedTarget(target);
    if (!paired && !isSameBatch(zoomedTarget, target)) setZoom(FIT_ZOOM);
  }
  const zoomBy = (factor: number) => {
    const area = measureZoomArea(dialogRef.current?.querySelector('.image-zoom-pane'));
    setZoom((current) => zoomAt(current, factor, { x: 0, y: 0 }, area));
  };

  const meta = detailsOf(target);
  // Seed 通常是同一批圖片唯一的差異，放在最前面，視窗較窄時才不會被截掉
  const specs = [
    meta.seed != null && `Seed ${meta.seed}`,
    meta.modelName,
    meta.size,
    meta.steps > 0 && `${meta.steps}步`,
    meta.steps > 0 && `CFG ${meta.guidanceScale.toFixed(1)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const previous = useMemo(() => stepTarget(preview, targets, -1), [preview, targets]);
  const next = useMemo(() => stepTarget(preview, targets, 1), [preview, targets]);
  const canPair = paired || comparePartner(targets, target) !== null;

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
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
    // 部分鍵盤要按 Shift 才能輸入加號
    if (e.key === '+' || e.key === '=') {
      zoomBy(ZOOM_STEP);
      return;
    }
    if (e.shiftKey) return;
    if (e.key === '-') {
      zoomBy(1 / ZOOM_STEP);
      return;
    }
    if (e.key === '0') {
      setZoom(FIT_ZOOM);
      return;
    }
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

  const layoutButton = (layout: CompareLayout, Icon: typeof Columns2, enabled = true) => (
    <button
      type="button"
      className={`btn-secondary-sm ${preview.layout === layout ? 'active' : ''}`}
      onClick={() => onChange(toggleLayout(preview, layout, targets))}
      disabled={!enabled}
      aria-pressed={preview.layout === layout}
      title={t(`image.${layout}Hint`)}
    >
      <Icon size={13} />
      {t(`image.${layout}`)}
    </button>
  );

  const seedLabel = (side: 0 | 1) => {
    const seed = preview.shown[side] && detailsOf(preview.shown[side]).seed;
    return seed == null ? SIDE_NAMES[side] : `${SIDE_NAMES[side]} · Seed ${seed}`;
  };

  /** 比較兩張時，各側的切換按鈕；點選名稱可指定要操作哪一側。 */
  const sideBar = (side: 0 | 1) => (
    <div className={`image-lightbox-side ${preview.active === side ? 'active' : ''}`}>
      {stepButton(-1, side, 'btn-icon')}
      <button
        type="button"
        className="image-lightbox-side-select"
        aria-pressed={preview.active === side}
        onClick={() => onChange({ ...preview, active: side })}
        title={t('image.selectSide')}
      >
        <span>{seedLabel(side)}</span>
        {positionOf(preview.shown[side]!)}
      </button>
      {stepButton(1, side, 'btn-icon')}
    </div>
  );

  const renderView = () => {
    if (preview.layout === 'sideBySide') {
      return preview.shown.map((shown, index) => {
        const side = index as 0 | 1;
        return (
          <div
            key={side}
            className={`image-lightbox-pane ${preview.active === side ? 'active' : ''}`}
          >
            <ZoomPane
              zoom={zoom}
              onZoom={setZoom}
              onPress={() => onChange({ ...preview, active: side })}
            >
              <PreviewImage target={shown} cache={cache} zoom={zoom} onZoom={setZoom} />
            </ZoomPane>
          </div>
        );
      });
    }
    if (preview.layout === 'overlay' && preview.shown.length === 2) {
      const [left, right] = preview.shown;
      return (
        <CompareSlider
          left={<PreviewImage target={left} cache={cache} zoom={zoom} onZoom={setZoom} />}
          right={<PreviewImage target={right} cache={cache} zoom={zoom} onZoom={setZoom} />}
          leftLabel={seedLabel(0)}
          rightLabel={seedLabel(1)}
          zoom={zoom}
          onZoom={setZoom}
        />
      );
    }
    return (
      <>
        {stepButton(-1, 0, 'image-lightbox-step')}
        {preview.layout === 'beforeAfter' && meta.sourceRefThumb ? (
          <CompareSlider
            left={
              <ZoomLayer
                src={meta.sourceRefThumb}
                alt={t('image.reference')}
                zoom={zoom}
                onZoom={setZoom}
              />
            }
            right={<PreviewImage target={target} cache={cache} zoom={zoom} onZoom={setZoom} />}
            leftLabel={t('image.reference')}
            rightLabel={t('image.result')}
            zoom={zoom}
            onZoom={setZoom}
          />
        ) : (
          <ZoomPane zoom={zoom} onZoom={setZoom}>
            <PreviewImage target={target} cache={cache} zoom={zoom} onZoom={setZoom} />
          </ZoomPane>
        )}
        {stepButton(1, 0, 'image-lightbox-step')}
      </>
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
        <Icon size={paired ? 18 : 26} />
      </button>
    );
  };

  const refCount =
    target.kind === 'disk'
      ? (target.item.referenceCount ?? 0)
      : (target.entry.references?.length ?? 0);

  return (
    <div
      className="modal-overlay image-lightbox-overlay"
      onPointerDown={(e) => {
        pressedBackdropRef.current = e.target === e.currentTarget;
      }}
      // 從視窗內拖曳到外面放開時也會觸發 click，此時不可關閉
      onClick={() => pressedBackdropRef.current && onClose()}
    >
      <div
        ref={dialogRef}
        className={`image-lightbox-dialog ${paired ? 'paired' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={t('image.preview')}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="image-lightbox-top">
          {!paired && positionOf(target)}
          <span className="image-lightbox-title" title={specs}>
            {specs}
          </span>
          <div className="image-lightbox-top-actions">
            {layoutButton('sideBySide', Columns2, canPair)}
            {layoutButton('overlay', SquareSplitHorizontal, canPair)}
            {meta.sourceRefThumb && layoutButton('beforeAfter', History)}
            {target.kind === 'session' && onSaveToGallery && (
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={target.entry.savedToGallery || savingEntryIds?.has(target.entry.id)}
                onClick={() => onSaveToGallery(target.entry)}
                title={t('workspace.saveToLibraryHint')}
              >
                {savingEntryIds?.has(target.entry.id) ? (
                  <Loader2 size={13} className="spin" />
                ) : target.entry.savedToGallery ? (
                  <Check size={13} />
                ) : (
                  <BookmarkPlus size={13} />
                )}
                {t(
                  target.entry.savedToGallery
                    ? 'workspace.savedBadge'
                    : 'workspace.saveToLibrary',
                )}
              </button>
            )}
            {target.kind === 'disk' && onEditTags && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onEditTags(target.item)}
                title={t('image.editTags')}
              >
                <Tag size={13} />
                {t('image.tags')}
              </button>
            )}
            {target.kind === 'disk' && onMoveToFolder && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onMoveToFolder(target.item)}
                title={t('image.moveToFolder')}
              >
                <Folder size={13} />
                {t('image.moveToFolder')}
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
            {target.kind === 'disk' && onManageProjects && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onManageProjects(target.item)}
              >
                <FolderPlus size={13} />
                {t('workspace.addToProjects')}
              </button>
            )}
            {target.kind === 'disk' && onCopyToProject && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onCopyToProject(target.item)}
              >
                <Copy size={13} />
                {t('workspace.copy')}
              </button>
            )}
            <button type="button" className="btn-icon" onClick={onClose} title="關閉預覽">
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="image-lightbox-body">
          {batch.length > 1 && (
            <BatchStrip
              batch={batch}
              preview={preview}
              onPick={(picked) => onChange(pickTarget(preview, picked))}
            />
          )}
          <div className="image-lightbox-main">
            <div className="image-lightbox-view">{renderView()}</div>
            <div className="image-lightbox-controls">
              {paired && sideBar(0)}
              <div className="image-lightbox-zoom">
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => zoomBy(1 / ZOOM_STEP)}
                  title={t('image.zoomOut')}
                  aria-label={t('image.zoomOut')}
                >
                  <ZoomOut size={16} />
                </button>
                <button
                  type="button"
                  className="image-lightbox-zoom-value"
                  onClick={() => setZoom(FIT_ZOOM)}
                  title={t('image.zoomReset')}
                >
                  {Math.round(zoom.scale * 100)}%
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => zoomBy(ZOOM_STEP)}
                  title={t('image.zoomIn')}
                  aria-label={t('image.zoomIn')}
                >
                  <ZoomIn size={16} />
                </button>
              </div>
              {paired ? (
                sideBar(1)
              ) : (
                <span className="image-lightbox-zoom-hint">{t('image.zoomHint')}</span>
              )}
            </div>
          </div>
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
            {target.kind === 'disk' && (target.item.tags?.length ?? 0) > 0 && (
              <div className="image-lightbox-tags">
                {target.item.tags!.map((tag) => (
                  <span key={tag} className="image-card-tag-pill">
                    #{tag}
                  </span>
                ))}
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
            {onSendToCode && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onSendToCode(target)}
                title={t('image.sendToCodeHint')}
              >
                <Code2 size={13} />
                {t('image.sendToCode')}
              </button>
            )}
            {refCount > 0 && onExportBundle ? (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onExportBundle(target)}
                title={t('image.exportBundleTitle')}
              >
                <Package size={13} />
                {t('image.exportBundle')}
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => onSavePng(target, { stripMetadata: false })}
                title="匯出 PNG（內嵌 Prompt 與生成參數，可供 PNG Info 讀取）"
              >
                <FileCode size={13} />
                含參數匯出
              </button>
            )}
            <button
              type="button"
              className="btn-primary-sm"
              onClick={() => onSavePng(target, { stripMetadata: true })}
              title="單純匯出 PNG（不含 Prompt 與參數）"
            >
              <Download size={13} />
              匯出 PNG
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
