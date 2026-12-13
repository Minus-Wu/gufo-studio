import React from 'react';
import {
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { GeneratedImageEntry } from '../../utils/imageEncoding';

interface ImageGalleryPanelProps {
  gallery: GeneratedImageEntry[];
  isGenerating: boolean;
  activeFamily: string;
  referencesCount: number;
  elapsedSec: number;
  effectiveSize: string;
  isTurbo: boolean;
  steps: number;
  guidanceScale: number;
  onSetPreviewItem: (entry: GeneratedImageEntry | null) => void;
  onClearGallery: () => void;
  onSavePng: (entry: GeneratedImageEntry) => void;
  onUseAsReference: (entry: GeneratedImageEntry) => void;
  onApplyParams: (entry: GeneratedImageEntry) => void;
}

export const ImageGalleryPanel: React.FC<ImageGalleryPanelProps> = ({
  gallery,
  isGenerating,
  activeFamily,
  referencesCount,
  elapsedSec,
  effectiveSize,
  isTurbo,
  steps,
  guidanceScale,
  onSetPreviewItem,
  onClearGallery,
  onSavePng,
  onUseAsReference,
  onApplyParams,
}) => (
  <section className="image-gallery-panel">
    <div className="image-gallery-header">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <ImageIcon size={16} color="#38bdf8" />
        <span style={{ fontWeight: 600 }}>生成結果畫廊 ({gallery.length})</span>
      </div>
      {gallery.length > 0 && (
        <button
          type="button"
          className="btn btn-secondary"
          style={{ fontSize: 12, padding: '4px 10px' }}
          onClick={onClearGallery}
        >
          <Trash2 size={13} />
          <span>清空畫廊</span>
        </button>
      )}
    </div>

    {isGenerating && (
      <div className="image-generating-card">
        <Loader2 size={22} className="spin-icon" color="#38bdf8" />
        <div>
          <div style={{ fontWeight: 600 }}>
            正在透過 {activeFamily} {referencesCount > 0 ? '編輯' : '生成'}圖片...
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
            已耗時 {elapsedSec} 秒 · 尺寸 {effectiveSize || 'auto'} ·{' '}
            {isTurbo ? '8 步 Turbo' : `${steps} 步`}
            {guidanceScale > 1 ? ` · CFG ${guidanceScale}` : ''}
          </div>
        </div>
      </div>
    )}

    {gallery.length === 0 && !isGenerating ? (
      <div className="image-gallery-empty">
        <ImageIcon size={40} color="#334155" />
        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-secondary)' }}>
          尚未生成圖片
        </div>
        <div
          style={{
            fontSize: 12.5,
            color: 'var(--text-muted)',
            maxWidth: 420,
            textAlign: 'center',
            lineHeight: 1.6,
          }}
        >
          在左側輸入提示詞即可文生圖；也可拖放、貼上圖片或將生成結果「設為參考圖」，以多參考圖編輯模式繼續創作。
        </div>
      </div>
    ) : (
      <div className="image-gallery-grid">
        {gallery.map((entry) => (
          <div key={entry.id} className="image-result-card">
            <div className="image-result-thumb" onClick={() => onSetPreviewItem(entry)}>
              <img src={entry.dataUrl} alt={entry.prompt} />
              <span className="image-thumb-zoom">
                <Maximize2 size={13} />
              </span>
            </div>
            <div className="image-result-meta">
              <div className="image-result-badges">
                <span className="image-meta-tag">
                  {entry.mode === 'edit' ? '編輯' : '生圖'} ·{' '}
                  {(entry.elapsedMs / 1000).toFixed(1)}s
                </span>
                <span className="image-meta-tag">{entry.size}</span>
                <span className="image-meta-tag">{entry.steps} 步</span>
                {entry.seed !== undefined && (
                  <span className="image-meta-tag">seed {entry.seed}</span>
                )}
              </div>
              <div className="image-result-prompt" title={entry.prompt}>
                {entry.prompt}
              </div>
              <div className="image-result-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => onSavePng(entry)}
                  title="另存為 PNG 檔案"
                >
                  <Download size={12} />
                  <span>另存 PNG</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => onUseAsReference(entry)}
                  title="加入參考圖區以繼續編輯"
                >
                  <Plus size={12} />
                  <span>設為參考圖</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  onClick={() => onApplyParams(entry)}
                  title="將提示詞與參數回填左側表單"
                >
                  <Copy size={12} />
                  <span>套用參數</span>
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    )}
  </section>
);

interface ImagePreviewModalProps {
  previewItem: GeneratedImageEntry | null;
  onClose: () => void;
  onSavePng: (entry: GeneratedImageEntry) => void;
}

export const ImagePreviewModal: React.FC<ImagePreviewModalProps> = ({
  previewItem,
  onClose,
  onSavePng,
}) => {
  if (!previewItem) return null;
  return (
    <div className="rag-modal-backdrop" onClick={onClose}>
      <div
        className="rag-modal"
        style={{ width: 'min(960px, 94vw)', maxHeight: '90vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rag-modal-header">
          <span>
            {previewItem.modelName} · {previewItem.size} ·{' '}
            {(previewItem.elapsedMs / 1000).toFixed(1)}s
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => onSavePng(previewItem)}
            >
              <Download size={13} />
              <span>另存 PNG</span>
            </button>
            <button
              type="button"
              className="btn-icon"
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
              }}
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </div>
        <div className="rag-modal-body" style={{ alignItems: 'center' }}>
          <img
            src={previewItem.dataUrl}
            alt={previewItem.prompt}
            style={{
              maxWidth: '100%',
              maxHeight: '68vh',
              borderRadius: 8,
              objectFit: 'contain',
            }}
          />
          <div
            className="selectable"
            style={{ width: '100%', fontSize: 12.5, color: 'var(--text-secondary)' }}
          >
            {previewItem.prompt}
          </div>
        </div>
      </div>
    </div>
  );
};
