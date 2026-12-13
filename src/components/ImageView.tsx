import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Play,
  Plus,
  RotateCw,
  Settings,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { ImageServerStatus, ModelFamily, ServerStatus } from '../types';
import {
  IMAGE_SIZE_PRESETS,
  isImageModelFamily,
  isTurboImageFamily,
  validateImageSize,
} from '../utils/imageModels';
import { useConfirm } from './ToastProvider';

interface ImageViewProps {
  status: ServerStatus;
  imageStatus: ImageServerStatus;
  configuredModelFamily: ModelFamily;
  configuredImageFamily: ModelFamily;
  isImageStarting: boolean;
  onStartImageServer: () => void;
  onStopImageServer: () => void;
  onOpenImageEngineConfig: () => void;
  onOpenModelConfig: () => void;
}

interface ReferenceImage {
  id: string;
  name: string;
  dataUrl: string;
  blob: Blob;
}

interface RegisteredLora {
  name: string;
  alias?: string;
  path?: string;
  display_path?: string;
  default_scale?: number;
  active_scale?: number;
}

interface LoraSelectionItem {
  name: string;
  enabled: boolean;
  scale: number;
}

interface GeneratedImageEntry {
  id: string;
  dataUrl: string;
  base64: string;
  prompt: string;
  negativePrompt: string;
  size: string;
  steps: number;
  seed?: number;
  guidanceScale: number;
  strength: number;
  background: 'auto' | 'opaque' | 'transparent';
  mode: 'generate' | 'edit';
  modelName: string;
  elapsedMs: number;
  createdAt: number;
}

const MAX_REFERENCE_IMAGES = 10;

async function ensurePngOrJpegBlob(fileOrBlob: Blob, filename: string): Promise<{ blob: Blob; dataUrl: string; name: string }> {
  const mime = (fileOrBlob.type || '').toLowerCase();
  const isNativeSupported = mime === 'image/png' || mime === 'image/jpeg';

  const readAsDataUrl = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('讀取圖片失敗'));
      reader.readAsDataURL(blob);
    });

  if (isNativeSupported) {
    const dataUrl = await readAsDataUrl(fileOrBlob);
    return { blob: fileOrBlob, dataUrl, name: filename };
  }

  // Gufo /v1/images/edits 僅支援 PNG 或 JPEG，其他格式（如 WebP/BMP）轉為 PNG
  const rawUrl = await readAsDataUrl(fileOrBlob);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('無法解碼此圖片格式'));
    el.src = rawUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('無法建立 Canvas 進行圖片轉檔');
  }
  ctx.drawImage(img, 0, 0);
  const pngBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 轉檔失敗'))), 'image/png');
  });
  const pngDataUrl = await readAsDataUrl(pngBlob);
  const baseName = filename.replace(/\.[^.]+$/, '') || 'reference';
  return { blob: pngBlob, dataUrl: pngDataUrl, name: `${baseName}.png` };
}

function base64ToPngBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'image/png' });
}

export const ImageView: React.FC<ImageViewProps> = ({
  status,
  imageStatus,
  configuredModelFamily,
  configuredImageFamily,
  isImageStarting,
  onStartImageServer,
  onStopImageServer,
  onOpenImageEngineConfig,
  onOpenModelConfig,
}) => {
  const confirm = useConfirm();
  const sidecarRunning = imageStatus.state === 'running';
  const primaryIsImage = isImageModelFamily(status.model_family || configuredModelFamily);
  const primaryImageRunning = status.state === 'running' && primaryIsImage;

  const usingSidecar = sidecarRunning || !primaryImageRunning;
  const activeFamily = sidecarRunning
    ? imageStatus.model_family
    : primaryImageRunning
    ? status.model_family || configuredModelFamily
    : imageStatus.model_family || configuredImageFamily;
  const activeEndpoint = sidecarRunning ? imageStatus.endpoint : status.endpoint;
  const activeModelName = sidecarRunning
    ? imageStatus.served_model_name
    : primaryImageRunning
    ? status.served_model_name
    : imageStatus.served_model_name;
  const isTurbo = isTurboImageFamily(activeFamily);
  const serverReadyForImage = sidecarRunning || primaryImageRunning;
  const llmReadyForAssist = status.state === 'running' && !primaryIsImage;
  const dualActive = sidecarRunning && llmReadyForAssist;

  const [prompt, setPrompt] = useState('');
  const [negativePrompt, setNegativePrompt] = useState('');
  const [sizePreset, setSizePreset] = useState('1024x1024');
  const [customSize, setCustomSize] = useState('1024x1024');
  const [steps, setSteps] = useState(isTurbo ? 8 : 40);
  const [batchN, setBatchN] = useState(1);
  const [background, setBackground] = useState<'auto' | 'opaque' | 'transparent'>('auto');
  const [seedInput, setSeedInput] = useState('');
  const [guidanceScale, setGuidanceScale] = useState(1);
  const [strength, setStrength] = useState(1);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [references, setReferences] = useState<ReferenceImage[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);

  const [registeredLoras, setRegisteredLoras] = useState<RegisteredLora[]>([]);
  const [loraOverrideMode, setLoraOverrideMode] = useState<'default' | 'custom' | 'none'>('default');
  const [loraSelections, setLoraSelections] = useState<LoraSelectionItem[]>([]);

  const [isGenerating, setIsGenerating] = useState(false);
  const [isRefiningPrompt, setIsRefiningPrompt] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [gallery, setGallery] = useState<GeneratedImageEntry[]>([]);
  const [previewItem, setPreviewItem] = useState<GeneratedImageEntry | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // 切換為 Turbo 或標準版時同步預設步數
  useEffect(() => {
    setSteps(isTurbo ? 8 : 40);
  }, [isTurbo]);

  // 計時器：生成中每秒更新耗時提示
  useEffect(() => {
    if (!isGenerating) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isGenerating]);

  // 查詢伺服器已註冊的 LoRA 列表
  useEffect(() => {
    if (!serverReadyForImage) {
      setRegisteredLoras([]);
      setLoraSelections([]);
      return;
    }
    const origin = activeEndpoint.replace(/\/v1\/?$/, '');
    const headers: Record<string, string> = {};
    if (status.api_key) {
      headers['Authorization'] = `Bearer ${status.api_key}`;
    }
    let cancelled = false;
    fetch(`${origin}/sdapi/v1/loras`, { headers })
      .then((res) => (res.ok ? res.json() : []))
      .then((list: any) => {
        if (cancelled || !Array.isArray(list)) return;
        const parsed: RegisteredLora[] = list.filter((item) => item && typeof item.name === 'string');
        setRegisteredLoras(parsed);
        setLoraSelections(
          parsed.map((item) => ({
            name: item.name,
            enabled: (item.default_scale ?? 0) > 0,
            scale: item.default_scale && item.default_scale > 0 ? item.default_scale : 0.8,
          }))
        );
      })
      .catch(() => {
        if (!cancelled) {
          setRegisteredLoras([]);
          setLoraSelections([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [serverReadyForImage, activeEndpoint, status.api_key]);

  const effectiveSize = sizePreset === '__custom__' ? customSize.trim() : sizePreset;
  const sizeError = validateImageSize(effectiveSize);

  const showNotice = (msg: string) => {
    setNoticeMsg(msg);
    setTimeout(() => setNoticeMsg(null), 4000);
  };

  const addReferenceFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files).filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name));
    if (arr.length === 0) return;

    const remaining = MAX_REFERENCE_IMAGES - references.length;
    if (remaining <= 0) {
      setErrorMsg(`最多僅支援上傳 ${MAX_REFERENCE_IMAGES} 張參考圖。`);
      return;
    }

    const slice = arr.slice(0, remaining);
    if (arr.length > remaining) {
      showNotice(`已達上限 ${MAX_REFERENCE_IMAGES} 張，僅加入前 ${remaining} 張參考圖。`);
    }

    try {
      const converted = await Promise.all(
        slice.map(async (file, idx) => {
          const { blob, dataUrl, name } = await ensurePngOrJpegBlob(file, file.name || `ref-${idx + 1}.png`);
          return {
            id: `ref-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
            name,
            dataUrl,
            blob,
          } as ReferenceImage;
        })
      );
      setReferences((prev) => [...prev, ...converted]);
      setErrorMsg(null);
    } catch (err: any) {
      setErrorMsg(`讀取參考圖失敗：${err?.message || err}`);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addReferenceFiles(files);
    }
  };

  const moveReference = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= references.length) return;
    setReferences((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeReference = (id: string) => {
    setReferences((prev) => prev.filter((r) => r.id !== id));
  };

  const handleCancel = () => {
    abortControllerRef.current?.abort();
  };

  const handleRefinePrompt = async () => {
    if (!llmReadyForAssist || isRefiningPrompt || isGenerating) return;
    const raw = prompt.trim();
    if (!raw) {
      setErrorMsg('請先輸入簡短畫面想法或中文描述，再點擊「AI 潤飾 Prompt」。');
      return;
    }
    setErrorMsg(null);
    setIsRefiningPrompt(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }
      const systemMsg =
        references.length > 0
          ? 'You are an expert image-editing prompt writer for Qwen-Image-2.1. Rewrite the user request into a concise, vivid, precise English editing instruction (referencing uploaded images in order if applicable). Output ONLY the refined prompt text without quotes, markdown, or explanation.'
          : 'You are an expert text-to-image prompt writer for Qwen-Image-2.1. Expand the user idea into a vivid, detailed English image generation prompt with subject, lighting, composition, and style. Output ONLY the refined prompt text without quotes, markdown, or explanation.';
      const resp = await fetch(`${status.endpoint}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: status.served_model_name,
          messages: [
            { role: 'system', content: systemMsg },
            { role: 'user', content: raw },
          ],
          temperature: 0.4,
          max_tokens: 300,
          reasoning_effort: 'none',
          chat_template_kwargs: { enable_thinking: false },
          stream: false,
        }),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      }
      const data = await resp.json();
      const rawContent = String(data?.choices?.[0]?.message?.content || '');
      const cleaned = rawContent
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim()
        .replace(/^["'`]+|["'`]+$/g, '');
      if (!cleaned) {
        throw new Error('LLM 未回傳有效的潤飾結果');
      }
      setPrompt(cleaned);
      showNotice(`已由 ${status.served_model_name} 潤飾並填入生圖 Prompt。`);
    } catch (err: any) {
      setErrorMsg(`AI 潤飾 Prompt 失敗：${err?.message || err}`);
    } finally {
      setIsRefiningPrompt(false);
    }
  };

  const handleGenerate = async () => {
    if (!serverReadyForImage || isGenerating) return;
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setErrorMsg('請輸入圖片描述提示詞（Prompt）。');
      return;
    }
    if (sizeError) {
      setErrorMsg(sizeError);
      return;
    }

    const parsedSeed = seedInput.trim() ? parseInt(seedInput.trim(), 10) : undefined;
    if (seedInput.trim() && (!Number.isFinite(parsedSeed) || Number.isNaN(parsedSeed))) {
      setErrorMsg('Seed 必須為整數（留空表示隨機）。');
      return;
    }

    setErrorMsg(null);
    setIsGenerating(true);

    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const startedAt = performance.now();

    const headers: Record<string, string> = {};
    if (status.api_key) {
      headers['Authorization'] = `Bearer ${status.api_key}`;
    }

    const isEditMode = references.length > 0;
    const modelName =
      activeModelName || (isTurbo ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1');
    const effectiveSteps = isTurbo ? 8 : Math.min(100, Math.max(2, Math.trunc(steps || 40)));
    const effectiveN = Math.min(10, Math.max(1, Math.trunc(batchN || 1)));
    const effectiveGuidance = Math.min(100, Math.max(0, Number(guidanceScale) || 1));
    const effectiveStrength = Math.min(1, Math.max(0.01, Number(strength) || 1));

    const lorasField =
      registeredLoras.length === 0 || loraOverrideMode === 'default'
        ? undefined
        : loraOverrideMode === 'none'
        ? []
        : loraSelections
            .filter((item) => item.enabled)
            .map((item) => ({ name: item.name, scale: item.scale }));

    try {
      let response: Response;
      if (isEditMode) {
        const formData = new FormData();
        formData.append('model', modelName);
        formData.append('prompt', trimmedPrompt);
        for (const refImg of references) {
          formData.append('image[]', refImg.blob, refImg.name);
        }
        if (effectiveSize) {
          formData.append('size', effectiveSize);
        }
        // Turbo 固定 8 步：傳 8 或省略皆可，不可傳其他步數以免 400
        formData.append('steps', String(effectiveSteps));
        if (effectiveN > 1) {
          formData.append('n', String(effectiveN));
        }
        if (background !== 'auto') {
          formData.append('background', background);
        }
        if (parsedSeed !== undefined) {
          formData.append('seed', String(parsedSeed));
        }
        if (negativePrompt.trim()) {
          formData.append('negative_prompt', negativePrompt.trim());
        }
        if (effectiveGuidance !== 1) {
          formData.append('guidance_scale', String(effectiveGuidance));
        }
        if (effectiveStrength < 1) {
          formData.append('strength', String(effectiveStrength));
        }
        if (lorasField !== undefined) {
          formData.append('loras', JSON.stringify(lorasField));
        }

        response = await fetch(`${activeEndpoint}/images/edits`, {
          method: 'POST',
          headers,
          body: formData,
          signal: abortController.signal,
        });
      } else {
        const payload: Record<string, any> = {
          model: modelName,
          prompt: trimmedPrompt,
          size: effectiveSize || 'auto',
          steps: effectiveSteps,
          n: effectiveN,
          background,
        };
        if (parsedSeed !== undefined) {
          payload.seed = parsedSeed;
        }
        if (negativePrompt.trim()) {
          payload.negative_prompt = negativePrompt.trim();
        }
        if (effectiveGuidance !== 1) {
          payload.guidance_scale = effectiveGuidance;
        }
        if (effectiveStrength < 1) {
          payload.strength = effectiveStrength;
        }
        if (lorasField !== undefined) {
          payload.loras = lorasField;
        }

        response = await fetch(`${activeEndpoint}/images/generations`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: abortController.signal,
        });
      }

      if (!response.ok) {
        const errText = await response.text();
        let detail = errText;
        try {
          const parsed = JSON.parse(errText);
          detail = parsed?.error?.message || errText;
        } catch {
          // 保留純文字錯誤
        }
        throw new Error(`HTTP ${response.status}: ${detail}`);
      }

      const json = await response.json();
      const elapsedMs = performance.now() - startedAt;
      const items: any[] = Array.isArray(json?.data) ? json.data : [];
      if (items.length === 0) {
        throw new Error('伺服器未回傳任何圖片資料。');
      }

      const newEntries: GeneratedImageEntry[] = items
        .map((item, idx) => {
          const b64 = typeof item?.b64_json === 'string' ? item.b64_json : '';
          if (!b64) return null;
          return {
            id: `img-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
            dataUrl: `data:image/png;base64,${b64}`,
            base64: b64,
            prompt: trimmedPrompt,
            negativePrompt: negativePrompt.trim(),
            size: effectiveSize || 'auto',
            steps: effectiveSteps,
            seed: parsedSeed !== undefined ? parsedSeed + idx : undefined,
            guidanceScale: effectiveGuidance,
            strength: effectiveStrength,
            background,
            mode: isEditMode ? 'edit' : 'generate',
            modelName,
            elapsedMs,
            createdAt: Date.now(),
          } as GeneratedImageEntry;
        })
        .filter((x): x is GeneratedImageEntry => x !== null);

      if (newEntries.length === 0) {
        throw new Error('回傳格式中缺少 b64_json 圖片內容。');
      }

      setGallery((prev) => [...newEntries, ...prev]);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        showNotice('已取消圖片生成請求。');
      } else {
        setErrorMsg(err?.message || String(err));
      }
    } finally {
      setIsGenerating(false);
      abortControllerRef.current = null;
    }
  };

  const handleSavePng = async (entry: GeneratedImageEntry) => {
    const stamp = new Date(entry.createdAt).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `qwen-image-${stamp}.png`;
    try {
      const savedPath = await invoke<string | null>('save_base64_image', {
        defaultFilename: filename,
        base64Data: entry.base64,
      });
      if (savedPath) {
        showNotice(`已儲存圖片：${savedPath}`);
      }
    } catch {
      // 非 Tauri 環境或對話框失敗時退回瀏覽器下載
      const link = document.createElement('a');
      link.href = entry.dataUrl;
      link.download = filename;
      link.click();
    }
  };

  const handleUseAsReference = (entry: GeneratedImageEntry) => {
    if (references.length >= MAX_REFERENCE_IMAGES) {
      setErrorMsg(`參考圖已達上限 ${MAX_REFERENCE_IMAGES} 張，請先移除部分參考圖。`);
      return;
    }
    try {
      const blob = base64ToPngBlob(entry.base64);
      setReferences((prev) => [
        ...prev,
        {
          id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `generated-${prev.length + 1}.png`,
          dataUrl: entry.dataUrl,
          blob,
        },
      ]);
      showNotice(`已加入為第 #${references.length + 1} 張參考圖，輸入修改指令即可編輯圖片。`);
    } catch (err: any) {
      setErrorMsg(`加入參考圖失敗：${err?.message || err}`);
    }
  };

  const handleApplyParams = (entry: GeneratedImageEntry) => {
    setPrompt(entry.prompt);
    setNegativePrompt(entry.negativePrompt);
    const isPreset = IMAGE_SIZE_PRESETS.some((p) => p.value === entry.size);
    if (isPreset) {
      setSizePreset(entry.size);
    } else {
      setSizePreset('__custom__');
      setCustomSize(entry.size);
    }
    if (!isTurbo) {
      setSteps(entry.steps);
    }
    setBackground(entry.background);
    setSeedInput(entry.seed !== undefined ? String(entry.seed) : '');
    setGuidanceScale(entry.guidanceScale);
    setStrength(entry.strength);
    showNotice('已套用此圖片的生成參數。');
  };

  return (
    <div className="image-studio-container" onPaste={handlePaste}>
      {/* 獨立生圖副引擎與雙引擎狀態控制列 */}
      <div className={`image-status-banner ${serverReadyForImage ? 'ready' : ''}`}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className={`status-dot ${sidecarRunning ? 'running' : primaryImageRunning ? 'running' : imageStatus.state}`} />
          {dualActive ? (
            <span>
              <strong>雙引擎並存運行中</strong>：主對話 <code>{status.served_model_name}</code> (:{status.port}) ＋ 生圖副引擎{' '}
              <code>{imageStatus.served_model_name}</code> (:{imageStatus.port})
              {status.https_running ? ` · 統一 HTTPS :${status.https_port}` : ''}
            </span>
          ) : sidecarRunning ? (
            <span>
              生圖副引擎運行中：<code>{imageStatus.served_model_name}</code> (Port {imageStatus.port})
              {status.https_running ? ` · 統一 HTTPS :${status.https_port}` : ''}
            </span>
          ) : primaryImageRunning ? (
            <span>
              目前由主引擎提供影像服務：<code>{status.served_model_name}</code> (Port {status.port})
            </span>
          ) : imageStatus.state === 'starting' || isImageStarting ? (
            <span>生圖副引擎載入中 (Port {imageStatus.port})，請稍候...</span>
          ) : imageStatus.state === 'error' ? (
            <span style={{ color: '#fda4af' }}>
              生圖副引擎啟動失敗：{imageStatus.error_message || '請檢查日誌或模型路徑'}
            </span>
          ) : (
            <span>
              生圖副引擎尚未啟動（模型：<strong>{activeFamily}</strong> · Port {imageStatus.port}）。
              {status.state === 'running' && !primaryIsImage
                ? `可與目前運行中的 ${status.served_model_name} 同時並存！`
                : ''}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
          {!primaryImageRunning && (
            sidecarRunning ? (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 11px' }}
                onClick={onStopImageServer}
              >
                <Square size={12} />
                <span>停止生圖引擎</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-emerald"
                style={{ fontSize: 12, padding: '5px 11px' }}
                disabled={isImageStarting || imageStatus.state === 'starting'}
                onClick={onStartImageServer}
              >
                <Play size={12} />
                <span>
                  {isImageStarting || imageStatus.state === 'starting'
                    ? '載入生圖引擎...'
                    : '啟動生圖引擎'}
                </span>
              </button>
            )
          )}
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 11px' }}
            onClick={usingSidecar ? onOpenImageEngineConfig : onOpenModelConfig}
          >
            <Settings size={13} />
            <span>生圖引擎設定</span>
          </button>
        </div>
      </div>

      <div className="image-studio-grid">
        {/* 左側：生圖與編輯參數面板 */}
        <aside className="image-controls-panel">
          <div className="image-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Wand2 size={17} color="#38bdf8" />
              <span style={{ fontWeight: 700, fontSize: 14.5 }}>
                {isTurbo ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1'}
              </span>
            </div>
            <span className={`image-mode-pill ${references.length > 0 ? 'edit' : 'gen'}`}>
              {references.length > 0 ? `參考圖編輯 (${references.length} 張)` : '文生圖模式'}
            </span>
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>正向提示詞 (Prompt)</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {llmReadyForAssist && (
                  <button
                    type="button"
                    className="chat-rag-link"
                    disabled={isRefiningPrompt || isGenerating || !prompt.trim()}
                    onClick={handleRefinePrompt}
                    title={`使用運行中的 ${status.served_model_name} 將中文或草稿擴寫成英文生圖提示詞`}
                  >
                    {isRefiningPrompt ? '✨ 潤飾中...' : '✨ AI 潤飾 Prompt'}
                  </button>
                )}
                <span style={{ fontSize: 11, color: '#64748b' }}>Ctrl+Enter 生成 · Ctrl+V 貼圖</span>
              </div>
            </div>
            <textarea
              className="form-input image-prompt-textarea"
              rows={4}
              placeholder={
                references.length > 0
                  ? '描述如何編輯參考圖，例如：Place the object from the first image in the room from the second image'
                  : '描述想生成的畫面，例如：A red ceramic teapot on a wooden table, warm morning light'
              }
              value={prompt}
              disabled={isGenerating}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  handleGenerate();
                }
              }}
            />
          </div>

          {/* 參考圖拖放與排序區 */}
          <div className="form-group">
            <div className="form-label">
              <span>參考圖片 (選填，最多 {MAX_REFERENCE_IMAGES} 張)</span>
              {references.length > 0 && (
                <button
                  type="button"
                  className="chat-rag-link"
                  onClick={() => setReferences([])}
                  disabled={isGenerating}
                >
                  全部清除
                </button>
              )}
            </div>

            <div
              className={`image-ref-dropzone ${isDragOver ? 'drag-over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragOver(false);
                if (e.dataTransfer.files?.length) {
                  addReferenceFiles(e.dataTransfer.files);
                }
              }}
            >
              {references.length === 0 ? (
                <button
                  type="button"
                  className="image-ref-empty-btn"
                  disabled={isGenerating}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Plus size={16} />
                  <span>拖放、貼上或點擊加入參考圖（進入 /v1/images/edits 多圖編輯模式）</span>
                </button>
              ) : (
                <div className="image-ref-list">
                  {references.map((refImg, idx) => (
                    <div key={refImg.id} className="image-ref-card">
                      <span className="image-ref-order">#{idx + 1}</span>
                      <img src={refImg.dataUrl} alt={refImg.name} />
                      <div className="image-ref-actions">
                        <button
                          type="button"
                          title="往前移"
                          disabled={isGenerating || idx === 0}
                          onClick={() => moveReference(idx, -1)}
                        >
                          <ArrowLeft size={11} />
                        </button>
                        <button
                          type="button"
                          title="往後移"
                          disabled={isGenerating || idx === references.length - 1}
                          onClick={() => moveReference(idx, 1)}
                        >
                          <ArrowRight size={11} />
                        </button>
                        <button
                          type="button"
                          title="移除"
                          disabled={isGenerating}
                          onClick={() => removeReference(refImg.id)}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    </div>
                  ))}
                  {references.length < MAX_REFERENCE_IMAGES && (
                    <button
                      type="button"
                      className="image-ref-add-card"
                      disabled={isGenerating}
                      onClick={() => fileInputRef.current?.click()}
                      title="新增參考圖"
                    >
                      <Plus size={18} />
                      <span>新增</span>
                    </button>
                  )}
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    addReferenceFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
            </div>
          </div>

          {/* 尺寸與核心參數 */}
          <div className="form-group">
            <div className="form-label">
              <span>輸出尺寸 (Size)</span>
            </div>
            <select
              className="form-input"
              value={sizePreset}
              disabled={isGenerating}
              onChange={(e) => setSizePreset(e.target.value)}
            >
              {IMAGE_SIZE_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
              <option value="__custom__">自訂解析度 (WxH)...</option>
            </select>
            {sizePreset === '__custom__' && (
              <input
                type="text"
                className="form-input"
                style={{ marginTop: 6, fontFamily: 'var(--font-mono)' }}
                placeholder="例如 1280x768（須為 32 倍數，總像素 <= 4.5 MP）"
                value={customSize}
                disabled={isGenerating}
                onChange={(e) => setCustomSize(e.target.value)}
              />
            )}
            {sizeError && <div style={{ fontSize: 11.5, color: '#fb7185' }}>{sizeError}</div>}
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <div className="form-label">
                <span>步數 (Steps)</span>
              </div>
              {isTurbo ? (
                <input
                  type="text"
                  className="form-input"
                  value="8（Turbo 固定）"
                  disabled
                  title="Qwen-Image-2.1-Turbo 僅支援 8 步，傳入其他值將回傳 HTTP 400"
                />
              ) : (
                <input
                  type="number"
                  className="form-input"
                  min={2}
                  max={100}
                  value={steps}
                  disabled={isGenerating}
                  onChange={(e) => setSteps(Math.min(100, Math.max(2, parseInt(e.target.value || '40', 10))))}
                />
              )}
            </div>

            <div className="form-group">
              <div className="form-label">
                <span>張數 (n)</span>
              </div>
              <input
                type="number"
                className="form-input"
                min={1}
                max={10}
                value={batchN}
                disabled={isGenerating}
                onChange={(e) => setBatchN(Math.min(10, Math.max(1, parseInt(e.target.value || '1', 10))))}
              />
            </div>
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <div className="form-label">
                <span>背景 (Background)</span>
              </div>
              <select
                className="form-input"
                value={background}
                disabled={isGenerating}
                onChange={(e) => setBackground(e.target.value as 'auto' | 'opaque' | 'transparent')}
              >
                <option value="auto">auto (自動)</option>
                <option value="opaque">opaque (不透明白底)</option>
                <option value="transparent">transparent (原生透明)</option>
              </select>
            </div>

            <div className="form-group">
              <div className="form-label">
                <span>種子 (Seed)</span>
              </div>
              <input
                type="text"
                className="form-input"
                placeholder="留空 = 隨機"
                value={seedInput}
                disabled={isGenerating}
                onChange={(e) => setSeedInput(e.target.value.replace(/[^\d-]/g, ''))}
              />
            </div>
          </div>

          {/* 動態 LoRA 選擇器（僅於已註冊 LoRA 時顯示） */}
          {registeredLoras.length > 0 && (
            <div className="image-lora-box">
              <div className="form-label" style={{ marginBottom: 6 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Layers size={13} color="#38bdf8" />
                  <span>LoRA 適配器 ({registeredLoras.length})</span>
                </span>
                <select
                  className="chat-effort-select"
                  style={{ fontSize: 11.5, color: '#38bdf8' }}
                  value={loraOverrideMode}
                  disabled={isGenerating}
                  onChange={(e) => setLoraOverrideMode(e.target.value as 'default' | 'custom' | 'none')}
                >
                  <option value="default">沿用伺服器預設</option>
                  <option value="custom">自訂本輪 LoRA</option>
                  <option value="none">停用全部 LoRA</option>
                </select>
              </div>
              {loraOverrideMode === 'custom' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {loraSelections.map((item) => (
                    <div key={item.name} className="image-lora-row">
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          disabled={isGenerating}
                          onChange={(e) =>
                            setLoraSelections((prev) =>
                              prev.map((l) => (l.name === item.name ? { ...l, enabled: e.target.checked } : l))
                            )
                          }
                        />
                        <code>{item.name}</code>
                      </label>
                      <input
                        type="number"
                        className="form-input"
                        style={{ width: 72, padding: '3px 6px', fontSize: 12 }}
                        step={0.1}
                        min={-10}
                        max={10}
                        value={item.scale}
                        disabled={isGenerating || !item.enabled}
                        onChange={(e) =>
                          setLoraSelections((prev) =>
                            prev.map((l) =>
                              l.name === item.name
                                ? { ...l, scale: parseFloat(e.target.value) || 0 }
                                : l
                            )
                          )
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 進階參數折疊區 */}
          <div>
            <button
              type="button"
              className="model-advanced-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sliders size={13} color="#94a3b8" />
                <span>進階參數 (CFG / Negative / Strength)</span>
              </span>
              {showAdvanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {showAdvanced && (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="form-group">
                  <div className="form-label">
                    <span>反向提示詞 (Negative Prompt，CFG &gt; 1 時生效)</span>
                  </div>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="要避開的元素，例如：blurry, low quality, watermark"
                    value={negativePrompt}
                    disabled={isGenerating}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                  />
                </div>

                <div className="image-params-row">
                  <div className="form-group">
                    <div className="form-label">
                      <span>CFG (guidance_scale)</span>
                    </div>
                    <input
                      type="number"
                      className="form-input"
                      min={0}
                      max={100}
                      step={0.5}
                      value={guidanceScale}
                      disabled={isGenerating}
                      onChange={(e) => setGuidanceScale(parseFloat(e.target.value) || 1)}
                    />
                  </div>
                  <div className="form-group">
                    <div className="form-label">
                      <span>重繪強度 (strength)</span>
                    </div>
                    <input
                      type="number"
                      className="form-input"
                      min={0.01}
                      max={1}
                      step={0.05}
                      value={strength}
                      disabled={isGenerating}
                      onChange={(e) => setStrength(Math.min(1, Math.max(0.01, parseFloat(e.target.value) || 1)))}
                    />
                  </div>
                </div>
                {guidanceScale > 1 && (
                  <div style={{ fontSize: 11, color: '#fbbf24' }}>
                    提示：guidance_scale &gt; 1 會啟用真 CFG，每步需計算兩次，耗時約為預設的 2 倍。
                  </div>
                )}
              </div>
            )}
          </div>

          {errorMsg && <div className="image-error-box">{errorMsg}</div>}
          {noticeMsg && <div className="image-notice-box">{noticeMsg}</div>}

          <div style={{ display: 'flex', gap: 8, marginTop: 'auto', paddingTop: 6 }}>
            {isGenerating ? (
              <button type="button" className="btn btn-danger" style={{ flex: 1 }} onClick={handleCancel}>
                <RotateCw size={14} />
                <span>取消生成（已耗時 {elapsedSec}s）</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1 }}
                disabled={!serverReadyForImage || !prompt.trim() || !!sizeError}
                onClick={handleGenerate}
              >
                <Sparkles size={15} />
                <span>
                  {references.length > 0 ? '開始編輯圖片' : '開始生成圖片'}
                  {isTurbo ? ' (8 步極速)' : ` (${steps} 步)`}
                </span>
              </button>
            )}
          </div>
        </aside>

        {/* 右側：結果畫廊 */}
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
                onClick={async () => {
                  if (
                    await confirm({
                      title: '清空畫廊',
                      message: '確定要清空畫廊中的所有圖片嗎？',
                      confirmText: '清空',
                      danger: true,
                    })
                  ) {
                    setGallery([]);
                  }
                }}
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
                  正在透過 {activeFamily} {references.length > 0 ? '編輯' : '生成'}圖片...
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
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)', maxWidth: 420, textAlign: 'center', lineHeight: 1.6 }}>
                在左側輸入提示詞即可文生圖；也可拖放、貼上圖片或將生成結果「設為參考圖」，以多參考圖編輯模式繼續創作。
              </div>
            </div>
          ) : (
            <div className="image-gallery-grid">
              {gallery.map((entry) => (
                <div key={entry.id} className="image-result-card">
                  <div className="image-result-thumb" onClick={() => setPreviewItem(entry)}>
                    <img src={entry.dataUrl} alt={entry.prompt} />
                    <span className="image-thumb-zoom">
                      <Maximize2 size={13} />
                    </span>
                  </div>
                  <div className="image-result-meta">
                    <div className="image-result-badges">
                      <span className="image-meta-tag">
                        {entry.mode === 'edit' ? '編輯' : '生圖'} · {(entry.elapsedMs / 1000).toFixed(1)}s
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
                        onClick={() => handleSavePng(entry)}
                        title="另存為 PNG 檔案"
                      >
                        <Download size={12} />
                        <span>另存 PNG</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ fontSize: 11.5, padding: '4px 9px' }}
                        onClick={() => handleUseAsReference(entry)}
                        title="加入參考圖區以繼續編輯"
                      >
                        <Plus size={12} />
                        <span>設為參考圖</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ fontSize: 11.5, padding: '4px 9px' }}
                        onClick={() => handleApplyParams(entry)}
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
      </div>

      {/* 燈箱大圖預覽 */}
      {previewItem && (
        <div className="rag-modal-backdrop" onClick={() => setPreviewItem(null)}>
          <div
            className="rag-modal"
            style={{ width: 'min(960px, 94vw)', maxHeight: '90vh' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="rag-modal-header">
              <span>
                {previewItem.modelName} · {previewItem.size} · {(previewItem.elapsedMs / 1000).toFixed(1)}s
              </span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '4px 10px' }}
                  onClick={() => handleSavePng(previewItem)}
                >
                  <Download size={13} />
                  <span>另存 PNG</span>
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  style={{ background: 'transparent', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
                  onClick={() => setPreviewItem(null)}
                >
                  <X size={18} />
                </button>
              </div>
            </div>
            <div className="rag-modal-body" style={{ alignItems: 'center' }}>
              <img
                src={previewItem.dataUrl}
                alt={previewItem.prompt}
                style={{ maxWidth: '100%', maxHeight: '68vh', borderRadius: 8, objectFit: 'contain' }}
              />
              <div className="selectable" style={{ width: '100%', fontSize: 12.5, color: 'var(--text-secondary)' }}>
                {previewItem.prompt}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
