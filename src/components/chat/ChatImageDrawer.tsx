import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  ImagePlus,
  Loader2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  ConversationImageEntry,
  stepConversationImageIndex,
} from '../../utils/chatImages';
import { useT } from '../../utils/useI18n';

interface ChatImageDrawerProps {
  images: ConversationImageEntry[];
  activeImageId: string | null;
  onSelectImage: (id: string) => void;
  onClose: () => void;
  onAddToGallery?: (entry: ConversationImageEntry) => void;
  isAddedToGallery?: boolean;
  isAddingToGallery?: boolean;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

/** 對話圖片側邊欄檢視器：支援大圖縮放、鍵盤與縮圖列巡覽該對話的所有內嵌圖片。 */
export const ChatImageDrawer: React.FC<ChatImageDrawerProps> = ({
  images,
  activeImageId,
  onSelectImage,
  onClose,
  onAddToGallery,
  isAddedToGallery = false,
  isAddingToGallery = false,
}) => {
  const { t } = useT();
  const [zoomState, setZoomState] = useState<{ id: string; level: number }>({
    id: '',
    level: 1,
  });

  const activeIndex = activeImageId
    ? images.findIndex((img) => img.id === activeImageId)
    : -1;
  const active = activeIndex >= 0 ? images[activeIndex] : null;
  const zoom = active && zoomState.id === active.id ? zoomState.level : 1;

  const setZoom = (next: number) => {
    if (!active) return;
    setZoomState({
      id: active.id,
      level: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(next * 100) / 100)),
    });
  };

  useEffect(() => {
    if (!active) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && images.length > 1) {
        const nextIdx = stepConversationImageIndex(activeIndex, images.length, -1);
        if (nextIdx !== activeIndex) {
          e.preventDefault();
          onSelectImage(images[nextIdx].id);
        }
      } else if (e.key === 'ArrowRight' && images.length > 1) {
        const nextIdx = stepConversationImageIndex(activeIndex, images.length, 1);
        if (nextIdx !== activeIndex) {
          e.preventDefault();
          onSelectImage(images[nextIdx].id);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, activeIndex, images, onClose, onSelectImage]);

  if (!active) return null;

  const canPrev = activeIndex > 0;
  const canNext = activeIndex < images.length - 1;

  const handleSave = async () => {
    try {
      await invoke('save_base64_image', {
        defaultFilename: active.name,
        base64Data: active.url,
      });
    } catch (err) {
      console.error('儲存圖片失敗:', err);
    }
  };

  return (
    <aside
      className="chat-image-drawer"
      role="region"
      aria-label={t('chatImages.drawerAria')}
    >
      <div className="chat-image-drawer-header">
        <div className="chat-image-drawer-title-group">
          <div className="chat-image-drawer-name-row">
            <span className="chat-image-drawer-name" title={active.sourcePath || active.name}>
              {active.name}
            </span>
            <span className="chat-image-drawer-counter">
              {activeIndex + 1} / {images.length}
            </span>
          </div>
          <div className="chat-image-drawer-meta">
            <span>{active.role === 'user' ? t('chatImages.roleUser') : 'Gufo AI'}</span>
            <span>·</span>
            <span>{new Date(active.timestamp).toLocaleTimeString()}</span>
            <span
              className="chat-image-drawer-stored"
              title={
                active.sourcePath
                  ? t('chatImages.storedWithSourceHint', { path: active.sourcePath })
                  : t('chatImages.storedHint')
              }
            >
              <Database size={10} />
              <span>{t('chatImages.storedBadge')}</span>
            </span>
          </div>
        </div>

        <button
          type="button"
          className="chat-image-drawer-icon-btn"
          onClick={onClose}
          title={t('chatImages.close')}
          aria-label={t('chatImages.close')}
        >
          <X size={15} />
        </button>
      </div>

      <div className="chat-image-drawer-toolbar">
        <div className="chat-image-drawer-nav">
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={!canPrev}
            onClick={() => onSelectImage(images[stepConversationImageIndex(activeIndex, images.length, -1)].id)}
            title={t('chatImages.prev')}
            aria-label={t('chatImages.prev')}
          >
            <ChevronLeft size={13} />
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={!canNext}
            onClick={() => onSelectImage(images[stepConversationImageIndex(activeIndex, images.length, 1)].id)}
            title={t('chatImages.next')}
            aria-label={t('chatImages.next')}
          >
            <ChevronRight size={13} />
          </button>
        </div>

        <div className="chat-image-drawer-zoom">
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => setZoom(zoom - ZOOM_STEP)}
            title={t('chatImages.zoomOut')}
            aria-label={t('chatImages.zoomOut')}
          >
            <ZoomOut size={12} />
          </button>
          <button
            type="button"
            className="chat-image-drawer-zoom-label"
            onClick={() => setZoom(1)}
            title={t('chatImages.zoomReset')}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => setZoom(zoom + ZOOM_STEP)}
            title={t('chatImages.zoomIn')}
            aria-label={t('chatImages.zoomIn')}
          >
            <ZoomIn size={12} />
          </button>
        </div>

        <div className="chat-image-drawer-actions">
          {onAddToGallery && (
            <button
              type="button"
              className="btn-secondary-sm"
              disabled={isAddingToGallery}
              onClick={() => onAddToGallery(active)}
              title={t(isAddedToGallery ? 'chatImages.addedToGallery' : 'chatImages.addToGallery')}
            >
              {isAddingToGallery ? (
                <Loader2 size={12} className="spin-icon" />
              ) : isAddedToGallery ? (
                <Check size={12} />
              ) : (
                <ImagePlus size={12} />
              )}
              <span>
                {t(isAddedToGallery ? 'chatImages.addedToGallery' : 'chatImages.addToGallery')}
              </span>
            </button>
          )}
          <button
            type="button"
            className="btn-secondary-sm"
            onClick={() => void handleSave()}
            title={t('chatImages.save')}
          >
            <Download size={12} />
            <span>{t('chatImages.save')}</span>
          </button>
        </div>
      </div>

      <div className="chat-image-drawer-stage">
        <div
          className="chat-image-drawer-canvas"
          onDoubleClick={() => setZoom(zoom === 1 ? 2 : 1)}
        >
          <img
            src={active.url}
            alt={active.name}
            className="chat-image-drawer-img"
            style={
              zoom === 1
                ? undefined
                : { width: `${Math.round(zoom * 100)}%`, maxWidth: 'none', maxHeight: 'none' }
            }
          />
        </div>
      </div>

      {images.length > 1 && (
        <div
          className="chat-image-drawer-strip"
          role="listbox"
          aria-label={t('chatImages.stripAria')}
        >
          {images.map((img, idx) => {
            const isSelected = img.id === active.id;
            return (
              <button
                key={img.id}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`chat-image-drawer-thumb ${isSelected ? 'active' : ''}`}
                title={`${idx + 1}. ${img.name}`}
                onClick={() => onSelectImage(img.id)}
              >
                <img src={img.url} alt={img.name} />
                <span className="chat-image-drawer-thumb-idx">{idx + 1}</span>
              </button>
            );
          })}
        </div>
      )}
    </aside>
  );
};
