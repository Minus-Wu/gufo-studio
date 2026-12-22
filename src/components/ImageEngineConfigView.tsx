import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AlertCircle, AlertTriangle, CheckCircle2, Image as ImageIcon } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { ENGINES } from '../engines/registry';
import { useEngineSettings } from '../engines/useEngineSettings';
import { GufoBinaryInfo, ImageModelInspectResult, ModelFamily } from '../types';
import { IMAGE_FAMILY_CARDS } from '../utils/imageModels';
import { pickLocalModel } from '../utils/localModels';
import { formatBytes } from '../utils/modelHub';
import { pickFile } from '../utils/pickPath';
import { EngineSaveBar } from './engine/EngineSaveBar';
import { EngineSettingsCard } from './engine/EngineSettingsCard';
import { NumberField } from './engine/fields';
import { ImageLoraManager } from './image/ImageLoraManager';
import { ImageModelProfilesBar } from './image/ImageModelProfilesBar';
import { useToast } from './ToastProvider';

function isExtensionAvailable(
  ext: string | null,
  gufoInfo: GufoBinaryInfo | null
): boolean | null {
  if (!ext || !gufoInfo) return null;
  if (ext === 'qwen_image_21') return !!gufoInfo.supports_qwen_image;
  if (ext === 'flux_klein') return !!gufoInfo.supports_flux_klein;
  if (ext === 'krea2') return !!gufoInfo.supports_krea2;
  return gufoInfo.extensions.some((e) => e.toLowerCase() === ext.toLowerCase());
}

/** 有官方模型的家族；資料夾名稱與後端 `official_model_local_name` 相同。 */
const OFFICIAL_MODELS: Partial<Record<ModelFamily, { id: string; folder: string }>> = {
  'qwen-image-2.1-turbo': ENGINES.image.officialModel,
  'qwen-image-2.1': { id: 'qwen-image-2.1', folder: 'Qwen-Image-2.1' },
};

export const ImageEngineConfigView: React.FC<EnginePageProps> = (page) => {
  const { gufoInfo } = page;
  const toast = useToast();
  const { server: img, isRunning, update } = useEngineSettings('image', page);
  const [inspectResult, setInspectResult] = useState<ImageModelInspectResult | null>(null);
  const [inspecting, setInspecting] = useState(false);

  const currentFamily: ModelFamily = img.model_family || 'qwen-image-2.1-turbo';
  const official = OFFICIAL_MODELS[currentFamily] ?? null;

  // Debounced safetensors 結構與相容性診斷
  useEffect(() => {
    const rawPath = (img.model_path || '').trim();
    let cancelled = false;
    const timer = setTimeout(() => {
      if (!rawPath) {
        if (!cancelled) {
          setInspectResult(null);
          setInspecting(false);
        }
        return;
      }
      if (!cancelled) setInspecting(true);
      invoke<ImageModelInspectResult>('inspect_image_model_path', { path: rawPath })
        .then((res) => {
          if (!cancelled) setInspectResult(res);
        })
        .catch(() => {
          if (!cancelled) setInspectResult(null);
        })
        .finally(() => {
          if (!cancelled) setInspecting(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [img.model_path]);

  const handleSelectFamily = async (target: ModelFamily) => {
    const card = IMAGE_FAMILY_CARDS.find((c) => c.id === target);
    const displayName = card?.defaultServedName || target;
    const model = OFFICIAL_MODELS[target];

    if (model) {
      update({
        model_family: target,
        model_path: await pickLocalModel([model.folder], model.id),
        served_model_name: displayName,
        steps_default: target === 'qwen-image-2.1-turbo' ? 8 : 40,
        active_profile_id: '',
      });
      toast.info(`已切換至 ${displayName}，確認後請儲存。`);
      return;
    }

    update({
      model_family: target,
      served_model_name: img.model_family === target ? img.served_model_name : displayName,
      steps_default: 0,
      active_profile_id: '',
    });
    toast.info(`已切換至「${card?.title || displayName}」，請選擇對應的模型資料夾或 .safetensors 檔案。`);
  };

  const handleBrowseSafetensors = async () => {
    const selected = await pickFile({
      title: '選擇單檔 .safetensors 影像模型權重',
      filterName: 'Safetensors 模型',
      extensions: ['safetensors'],
      current: img.model_path,
    });
    if (selected) update({ model_path: selected });
  };

  const renderInspectCard = () => {
    if (!img.model_path.trim()) return null;
    if (inspecting && !inspectResult) {
      return (
        <div className="image-inspect-card neutral">
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            正在分析 safetensors 模型結構與相容性...
          </span>
        </div>
      );
    }
    if (!inspectResult) return null;

    const reqExt = inspectResult.required_extension;
    const extReady = isExtensionAvailable(reqExt, gufoInfo);
    const toneClass =
      inspectResult.compatibility === 'unsupported'
        ? 'danger'
        : inspectResult.compatibility === 'lora_only'
        ? 'warn'
        : inspectResult.compatibility === 'compatible' && extReady !== false
        ? 'ok'
        : inspectResult.compatibility === 'extension_required' && extReady === true
        ? 'ok'
        : inspectResult.compatibility === 'extension_required' && extReady === false
        ? 'warn'
        : 'neutral';

    const statusLabel =
      inspectResult.compatibility === 'compatible'
        ? '相容內建 qwen_image_21'
        : inspectResult.compatibility === 'extension_required'
        ? extReady === true
          ? `已安裝 ${reqExt} 擴充`
          : `需要 ${reqExt || '影像'} 擴充`
        : inspectResult.compatibility === 'lora_only'
        ? '偵測為 LoRA 適配器'
        : inspectResult.compatibility === 'unsupported'
        ? '不支援的模型架構'
        : '自訂 / 待確認架構';

    return (
      <div className={`image-inspect-card ${toneClass}`}>
        <div className="image-inspect-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {toneClass === 'ok' ? (
              <CheckCircle2 size={14} />
            ) : toneClass === 'danger' ? (
              <AlertCircle size={14} />
            ) : (
              <AlertTriangle size={14} />
            )}
            <strong>Safetensors 診斷：{statusLabel}</strong>
            <span className="image-inspect-kind-tag">
              {inspectResult.kind === 'diffusers_dir'
                ? 'Diffusers 目錄'
                : inspectResult.kind === 'single_safetensors'
                ? '單檔 .safetensors'
                : inspectResult.kind === 'managed_id'
                ? '官方模型 ID'
                : inspectResult.kind === 'missing'
                ? '路徑不存在'
                : '其他'}
            </span>
          </div>
          {inspectResult.detected_family &&
            inspectResult.detected_family !== currentFamily &&
            !isRunning &&
            !inspectResult.is_lora && (
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => update({ model_family: inspectResult.detected_family! })}
              >
                切換家族為 {inspectResult.detected_family}
              </button>
            )}
        </div>

        <div className="image-inspect-summary">{inspectResult.summary}</div>

        {(inspectResult.pipeline_class ||
          inspectResult.safetensors_count > 0 ||
          inspectResult.dtypes.length > 0 ||
          inspectResult.components.length > 0) && (
          <div className="image-inspect-meta">
            {inspectResult.pipeline_class && (
              <span>
                Pipeline：<code>{inspectResult.pipeline_class}</code>
              </span>
            )}
            {inspectResult.safetensors_count > 0 && (
              <span>
                權重檔：<code>{inspectResult.safetensors_count}</code> 檔（
                {formatBytes(inspectResult.total_bytes)}）
              </span>
            )}
            {inspectResult.dtypes.length > 0 && (
              <span>
                精度：<code>{inspectResult.dtypes.join(', ')}</code>
              </span>
            )}
            {inspectResult.tensor_count > 0 && (
              <span>
                Tensors：<code>{inspectResult.tensor_count}</code>
              </span>
            )}
            {inspectResult.components.length > 0 && (
              <span>
                元件：<code>{inspectResult.components.join(', ')}</code>
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <EngineSettingsCard
        role="image"
        page={page}
        icon={ImageIcon}
        description={
          <>
            提供 <code>/v1/images/generations</code> 與 <code>/v1/images/edits</code>
            ，支援 Diffusers 資料夾、單檔 .safetensors 與 LoRA。SD 1.5、SDXL 等沒有對應擴充的架構無法載入。
          </>
        }
        supportNote={
          official && (
            <>
              授權提醒：Qwen-Image-2.1 / Turbo 的權重採用 <strong>Qwen Research License</strong>，不可商用。
            </>
          )
        }
        beforeModel={
          <>
            <ImageModelProfilesBar
              img={img}
              disabled={isRunning}
              gufoInfo={gufoInfo}
              onUpdateImageServer={(image_server) => page.onUpdateForm({ image_server })}
              onNotice={(message) => toast.info(message)}
            />
            <div className="model-family-grid">
              {IMAGE_FAMILY_CARDS.map((card) => {
                const active = currentFamily === card.id;
                const extAvail = isExtensionAvailable(card.requiredExtension, gufoInfo);
                const badgeText =
                  extAvail === true
                    ? `${card.badge} · 可用`
                    : extAvail === false
                    ? `${card.badge} · 未安裝`
                    : card.badge;
                return (
                  <button
                    key={card.id}
                    type="button"
                    className={`model-family-card ${active ? 'active' : ''}`}
                    disabled={isRunning}
                    onClick={() => void handleSelectFamily(card.id)}
                  >
                    <div className="model-family-card-head">
                      <span className="model-family-title">{card.title}</span>
                      {active && <span className="model-family-active-dot">目前選擇</span>}
                    </div>
                    <div className="model-family-sub">{card.subtitle}</div>
                    <span className="model-family-badge">{badgeText}</span>
                  </button>
                );
              })}
            </div>
          </>
        }
        official={official}
        modelPlaceholder={official?.id ?? 'D:\\Models\\Diffusers\\MyModel'}
        modelHint={official ? undefined : '選擇 Diffusers 資料夾或單一 .safetensors 檔案。'}
        onBrowseModelFile={() => void handleBrowseSafetensors()}
        afterModel={renderInspectCard()}
      >
        <NumberField
          label="預設去噪步數"
          value={img.steps_default ?? 0}
          min={0}
          max={100}
          fallback={0}
          disabled={isRunning}
          hint="0 表示沿用模型預設；填入 2–100 會套用到沒有指定步數的請求。"
          onChange={(steps_default) => update({ steps_default })}
        />
        <div className="full-width form-group">
          <ImageLoraManager
            loras={img.loras}
            loraDefaults={img.lora_defaults}
            disabled={isRunning}
            onChange={update}
          />
        </div>
      </EngineSettingsCard>

      <EngineSaveBar tab="image_engine" page={page} />
    </>
  );
};
