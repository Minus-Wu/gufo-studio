import React, { useEffect, useRef, useState } from 'react';
import { Brush, Check, Eraser, FlipHorizontal2, RotateCcw, Trash2, X } from 'lucide-react';

interface MaskCanvasModalProps {
  imageUrl: string;
  imageName: string;
  onApply: (maskBlob: Blob, overlayPreviewUrl: string) => void;
  onClose: () => void;
}

const MAX_UNDO_STEPS = 15;

export const MaskCanvasModal: React.FC<MaskCanvasModalProps> = ({
  imageUrl,
  imageName,
  onApply,
  onClose,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const undoStackRef = useRef<ImageData[]>([]);
  const isDrawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);

  const [tool, setTool] = useState<'brush' | 'eraser'>('brush');
  const [brushSize, setBrushSize] = useState(36);
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 1024, h: 1024 });
  const [undoCount, setUndoCount] = useState(0);
  const [hasStrokes, setHasStrokes] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const w = img.naturalWidth || img.width || 1024;
      const h = img.naturalHeight || img.height || 1024;
      setDims({ w, h });
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, w, h);
      }
      undoStackRef.current = [];
      setUndoCount(0);
      setHasStrokes(false);
    };
    img.src = imageUrl;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [imageUrl, onClose]);

  const pushUndoSnapshot = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const snap = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const nextStack = [...undoStackRef.current, snap].slice(-MAX_UNDO_STEPS);
    undoStackRef.current = nextStack;
    setUndoCount(nextStack.length);
  };

  const checkHasStrokes = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let found = false;
    for (let i = 3; i < data.length; i += 16) {
      if (data[i] > 20) {
        found = true;
        break;
      }
    }
    setHasStrokes(found);
  };

  const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const drawSegment = (
    from: { x: number; y: number },
    to: { x: number; y: number }
  ) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = brushSize;
    if (tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = '#f43f5e';
    }
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pushUndoSnapshot();
    isDrawingRef.current = true;
    const pt = getCanvasPoint(e);
    lastPointRef.current = pt;
    drawSegment(pt, pt);
    if (tool === 'brush') {
      setHasStrokes(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || !lastPointRef.current) return;
    const pt = getCanvasPoint(e);
    drawSegment(lastPointRef.current, pt);
    lastPointRef.current = pt;
  };

  const handlePointerUp = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    lastPointRef.current = null;
    checkHasStrokes();
  };

  const handleUndo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const stack = undoStackRef.current;
    if (!canvas || !ctx || stack.length === 0) return;
    const prev = stack[stack.length - 1];
    undoStackRef.current = stack.slice(0, -1);
    ctx.putImageData(prev, 0, 0);
    setUndoCount(undoStackRef.current.length);
    checkHasStrokes();
  };

  const handleClear = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    pushUndoSnapshot();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStrokes(false);
  };

  const handleInvert = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    pushUndoSnapshot();
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 20) {
        data[i + 3] = 0;
      } else {
        data[i] = 244;
        data[i + 1] = 63;
        data[i + 2] = 94;
        data[i + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    checkHasStrokes();
  };

  const handleApplyMask = async () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const strokePixels = ctx.getImageData(0, 0, w, h).data;

    // OpenAI / Gufo `/v1/images/edits` 遮罩規範：透明 (alpha = 0) 表示要重繪的區域，不透明表示保留區
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = w;
    exportCanvas.height = h;
    const exCtx = exportCanvas.getContext('2d');
    if (!exCtx) return;

    const outImg = exCtx.createImageData(w, h);
    const outData = outImg.data;
    for (let i = 0; i < strokePixels.length; i += 4) {
      const painted = strokePixels[i + 3] > 20;
      if (painted) {
        outData[i] = 0;
        outData[i + 1] = 0;
        outData[i + 2] = 0;
        outData[i + 3] = 0;
      } else {
        outData[i] = 255;
        outData[i + 1] = 255;
        outData[i + 2] = 255;
        outData[i + 3] = 255;
      }
    }
    exCtx.putImageData(outImg, 0, 0);

    const blob = await new Promise<Blob | null>((resolve) =>
      exportCanvas.toBlob(resolve, 'image/png')
    );
    if (!blob) return;

    // 產生縮圖疊圖預覽供卡片視覺標記
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = Math.min(240, w);
    previewCanvas.height = Math.max(1, Math.round((previewCanvas.width * h) / w));
    const pCtx = previewCanvas.getContext('2d');
    if (pCtx) {
      const bgImg = await new Promise<HTMLImageElement>((resolve) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.src = imageUrl;
      });
      pCtx.drawImage(bgImg, 0, 0, previewCanvas.width, previewCanvas.height);
      pCtx.globalAlpha = 0.6;
      pCtx.drawImage(canvas, 0, 0, previewCanvas.width, previewCanvas.height);
      pCtx.globalAlpha = 1;
    }

    onApply(blob, previewCanvas.toDataURL('image/png'));
  };

  return (
    <div className="rag-modal-backdrop" onClick={onClose}>
      <div
        className="mask-modal"
        role="dialog"
        aria-modal="true"
        aria-label="局部重繪遮罩畫筆 (Mask Canvas)"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rag-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Brush size={16} color="var(--text-rose)" />
            <span>
              局部重繪遮罩編輯：{imageName} ({dims.w} × {dims.h})
            </span>
          </div>
          <button
            type="button"
            className="toast-close-btn"
            onClick={onClose}
            aria-label="關閉遮罩編輯器"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mask-toolbar">
          <div className="mask-tool-group">
            <button
              type="button"
              className={`toggle-btn ${tool === 'brush' ? 'active' : ''}`}
              onClick={() => setTool('brush')}
            >
              <Brush size={13} />
              <span>畫筆 (塗抹重繪區)</span>
            </button>
            <button
              type="button"
              className={`toggle-btn ${tool === 'eraser' ? 'active' : ''}`}
              onClick={() => setTool('eraser')}
            >
              <Eraser size={13} />
              <span>橡皮擦</span>
            </button>
          </div>

          <label className="mask-size-slider">
            <span>筆刷大小：{brushSize}px</span>
            <input
              type="range"
              min={8}
              max={120}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
          </label>

          <div className="mask-tool-group">
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 10px', fontSize: 12 }}
              disabled={undoCount === 0}
              onClick={handleUndo}
            >
              <RotateCcw size={13} />
              <span>復原</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 10px', fontSize: 12 }}
              onClick={handleInvert}
            >
              <FlipHorizontal2 size={13} />
              <span>反轉遮罩</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ padding: '4px 10px', fontSize: 12 }}
              disabled={!hasStrokes}
              onClick={handleClear}
            >
              <Trash2 size={13} />
              <span>清空</span>
            </button>
          </div>
        </div>

        <div className="mask-canvas-stage">
          <div
            className="mask-canvas-frame"
            style={{ aspectRatio: `${dims.w} / ${dims.h}` }}
          >
            <img src={imageUrl} alt={imageName} draggable={false} />
            <canvas
              ref={canvasRef}
              className="mask-overlay-canvas"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            />
          </div>
        </div>

        <div className="mask-footer">
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            紅色標記處將在 <code>/v1/images/edits</code> 設為透明遮罩進行局部重繪。
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hasStrokes}
              onClick={() => void handleApplyMask()}
            >
              <Check size={14} />
              <span>套用遮罩</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
