import React, { useEffect, useState } from 'react';
import {
  activeTarget,
  ImagePreview,
  isPaired,
  PreviewGalleryTarget,
  previewIndex,
} from '../../utils/imagePreview';
import { useT } from '../../utils/useI18n';
import { getCachedThumb, loadGalleryThumb } from './ImageGalleryPanel';

const BatchThumb: React.FC<{ target: PreviewGalleryTarget }> = ({ target }) => {
  const diskId = target.kind === 'disk' ? target.item.id : null;
  const [loaded, setLoaded] = useState<string | null>(null);

  useEffect(() => {
    if (!diskId) return;
    let cancelled = false;
    loadGalleryThumb(diskId)
      .then((src) => {
        if (!cancelled) setLoaded(src);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [diskId]);

  const src =
    target.kind === 'session' ? target.entry.dataUrl : (loaded ?? getCachedThumb(target.item.id));
  // 按鈕已有名稱，圖片不需要替代文字
  return src ? <img src={src} alt="" draggable={false} /> : null;
};

interface BatchStripProps {
  batch: PreviewGalleryTarget[];
  preview: ImagePreview;
  onPick: (target: PreviewGalleryTarget) => void;
}

/** 同一次生成的所有圖片。比較兩張時，點選會換到目前操作的那一側。 */
export const BatchStrip: React.FC<BatchStripProps> = ({ batch, preview, onPick }) => {
  const { t } = useT();
  const active = activeTarget(preview);

  return (
    <div className="image-batch-strip" role="group" aria-label={t('image.batch')}>
      <span className="image-batch-title">{t('image.batch')}</span>
      {batch.map((target, index) => {
        const side = previewIndex(preview.shown, target);
        const isActive = previewIndex([active], target) === 0;
        const label = t('image.batchItem', { index: index + 1, total: batch.length });
        return (
          <button
            key={target.kind === 'disk' ? target.item.id : target.entry.id}
            type="button"
            className={`image-batch-thumb ${side >= 0 ? 'shown' : ''} ${isActive ? 'active' : ''}`}
            onClick={() => onPick(target)}
            aria-pressed={isActive}
            aria-label={label}
            title={label}
          >
            <BatchThumb target={target} />
            {isPaired(preview) && side >= 0 && (
              <span className="image-batch-side">{side === 0 ? 'A' : 'B'}</span>
            )}
          </button>
        );
      })}
    </div>
  );
};
