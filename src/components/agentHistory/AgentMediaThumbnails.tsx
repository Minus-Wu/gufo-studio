import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronLeft, ChevronRight, ImageOff, Maximize2, Minimize2, X } from 'lucide-react';
import type { AgentImageRef } from '../../types';
import { useT } from '../../utils/useI18n';

const blobUrlCache = new Map<string, string>();
const inflightLoads = new Map<string, Promise<string>>();

function loadAgentImageUrl(image: AgentImageRef): Promise<string> {
  const cached = blobUrlCache.get(image.id);
  if (cached) return Promise.resolve(cached);
  const existing = inflightLoads.get(image.id);
  if (existing) return existing;

  const promise = invoke<ArrayBuffer | Uint8Array | number[]>('agent_media_read', {
    mediaId: image.id,
  })
    .then((raw) => {
      const bytes =
        raw instanceof Uint8Array
          ? raw
          : raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : new Uint8Array(raw);
      const blob = new Blob([bytes as BlobPart], { type: image.mimeType || 'image/png' });
      const url = URL.createObjectURL(blob);
      blobUrlCache.set(image.id, url);
      return url;
    })
    .finally(() => {
      inflightLoads.delete(image.id);
    });
  inflightLoads.set(image.id, promise);
  return promise;
}

const AgentMediaThumbItem: React.FC<{
  image: AgentImageRef;
  size: 'sm' | 'md';
  onOpen?: (id: string) => void;
}> = ({ image, size, onOpen }) => {
  const [url, setUrl] = useState<string | null>(() => blobUrlCache.get(image.id) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (blobUrlCache.has(image.id)) {
      return;
    }
    let active = true;
    loadAgentImageUrl(image)
      .then((resolved) => {
        if (active) setUrl(resolved);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [image]);

  const title = image.label || image.id;
  return (
    <button
      type="button"
      className={`agent-media-thumb size-${size}${failed ? ' is-failed' : ''}`}
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        if (onOpen) onOpen(image.id);
      }}
    >
      {url ? (
        <img src={url} alt={title} loading="lazy" />
      ) : failed ? (
        <ImageOff size={size === 'sm' ? 14 : 18} />
      ) : (
        <span className="agent-media-thumb-skeleton" />
      )}
    </button>
  );
};

interface AgentMediaThumbnailsProps {
  images: AgentImageRef[];
  size?: 'sm' | 'md';
  maxVisible?: number;
  onOpenImage?: (id: string) => void;
}

export const AgentMediaThumbnails: React.FC<AgentMediaThumbnailsProps> = ({
  images,
  size = 'sm',
  maxVisible,
  onOpenImage,
}) => {
  if (images.length === 0) return null;
  const limit = maxVisible ?? images.length;
  const shown = images.slice(0, limit);
  const overflow = images.length - shown.length;

  return (
    <div className={`agent-media-thumbs size-${size}`}>
      {shown.map((img) => (
        <AgentMediaThumbItem key={img.id} image={img} size={size} onOpen={onOpenImage} />
      ))}
      {overflow > 0 && (
        <button
          type="button"
          className={`agent-media-thumb-more size-${size}`}
          onClick={(e) => {
            e.stopPropagation();
            if (onOpenImage && shown.length > 0) onOpenImage(images[limit].id);
          }}
        >
          +{overflow}
        </button>
      )}
    </div>
  );
};

interface AgentImageLightboxProps {
  images: AgentImageRef[];
  activeId: string;
  onChangeId: (id: string) => void;
  onClose: () => void;
}

export const AgentImageLightbox: React.FC<AgentImageLightboxProps> = ({
  images,
  activeId,
  onChangeId,
  onClose,
}) => {
  const { t } = useT();
  const currentIndex = Math.max(
    0,
    images.findIndex((img) => img.id === activeId),
  );
  const current = images[currentIndex];
  const [url, setUrl] = useState<string | null>(() =>
    current ? (blobUrlCache.get(current.id) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    if (!current) return;
    let active = true;
    const cached = blobUrlCache.get(current.id);
    if (cached) {
      Promise.resolve(cached).then((resolved) => {
        if (active) {
          setFailed(false);
          setUrl(resolved);
        }
      });
      return () => {
        active = false;
      };
    }
    loadAgentImageUrl(current)
      .then((resolved) => {
        if (active) {
          setFailed(false);
          setUrl(resolved);
        }
      })
      .catch(() => {
        if (active) {
          setUrl(null);
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [current]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && images.length > 1) {
        e.preventDefault();
        const prevIdx = (currentIndex - 1 + images.length) % images.length;
        onChangeId(images[prevIdx].id);
        setZoomed(false);
      } else if (e.key === 'ArrowRight' && images.length > 1) {
        e.preventDefault();
        const nextIdx = (currentIndex + 1) % images.length;
        onChangeId(images[nextIdx].id);
        setZoomed(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, images, onChangeId, onClose]);

  if (!current) return null;
  const label = current.label || t('agentHistory.attachmentLabel');

  return (
    <div
      className="agent-lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="agent-lightbox-topbar">
        <div className="agent-lightbox-info">
          <span className="agent-lightbox-label">{label}</span>
          <span className="agent-lightbox-counter">
            {currentIndex + 1} / {images.length}
          </span>
        </div>
        <div className="agent-lightbox-actions">
          <button
            type="button"
            className="agent-lightbox-btn"
            aria-label={zoomed ? t('agentHistory.lightboxFit') : t('agentHistory.lightboxZoom')}
            title={zoomed ? t('agentHistory.lightboxFit') : t('agentHistory.lightboxZoom')}
            onClick={() => setZoomed((z) => !z)}
          >
            {zoomed ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>
          <button
            type="button"
            className="agent-lightbox-btn"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
      </div>

      <div
        className={`agent-lightbox-stage${zoomed ? ' is-zoomed' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {images.length > 1 && (
          <button
            type="button"
            className="agent-lightbox-nav prev"
            aria-label={t('agentHistory.lightboxPrev')}
            onClick={() => {
              const prevIdx = (currentIndex - 1 + images.length) % images.length;
              onChangeId(images[prevIdx].id);
              setZoomed(false);
            }}
          >
            <ChevronLeft size={24} />
          </button>
        )}

        <div className="agent-lightbox-img-wrap">
          {url ? (
            <img
              src={url}
              alt={label}
              className={zoomed ? 'is-zoomed' : ''}
              onClick={() => setZoomed((z) => !z)}
            />
          ) : failed ? (
            <div className="agent-lightbox-error">
              <ImageOff size={32} />
              <span>{t('agentHistory.lightboxLoadFailed')}</span>
            </div>
          ) : (
            <span className="agent-lightbox-loading">{t('header.loading')}</span>
          )}
        </div>

        {images.length > 1 && (
          <button
            type="button"
            className="agent-lightbox-nav next"
            aria-label={t('agentHistory.lightboxNext')}
            onClick={() => {
              const nextIdx = (currentIndex + 1) % images.length;
              onChangeId(images[nextIdx].id);
              setZoomed(false);
            }}
          >
            <ChevronRight size={24} />
          </button>
        )}
      </div>
    </div>
  );
};
