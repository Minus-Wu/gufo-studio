import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertTriangle,
  CheckCircle2,
  FolderSearch,
  Layers,
  Loader2,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  ImageModelProfile,
  ImageServerConfig,
  ModelFamily,
  ScannedImageModel,
} from '../../types';
import {
  applyImageProfileToConfig,
  getImageFamilyLabel,
  parseImageLoraSpecs,
  toImageProfileSnapshot,
} from '../../utils/imageModels';
import { isImeComposing } from '../../utils/keyboard';
import { formatBytes } from '../../utils/modelHub';
import { useConfirm, useToast } from '../ToastProvider';

interface ImageModelProfilesBarProps {
  img: ImageServerConfig;
  disabled: boolean;
  gufoInfo: GufoBinaryInfo | null;
  onUpdateImageServer: (next: ImageServerConfig) => void;
  onNotice?: (msg: string) => void;
}

function compatibilityBadge(
  item: ScannedImageModel,
  gufoInfo: GufoBinaryInfo | null
): { label: string; className: string } {
  const { compatibility, required_extension } = item.inspect;
  if (compatibility === 'lora_only') {
    return { label: 'LoRA 適配器（非基礎模型）', className: 'warn' };
  }
  if (compatibility === 'unsupported') {
    return { label: '不支援架構', className: 'danger' };
  }
  if (compatibility === 'compatible') {
    return { label: '相容內建引擎', className: 'ok' };
  }
  if (compatibility === 'extension_required') {
    const installed =
      (required_extension === 'flux_klein' && !!gufoInfo?.supports_flux_klein) ||
      (required_extension === 'krea2' && !!gufoInfo?.supports_krea2);
    return installed
      ? { label: `已安裝 ${required_extension}`, className: 'ok' }
      : { label: `需 ${required_extension || '對應'} 擴充`, className: 'warn' };
  }
  return { label: '待確認自訂架構', className: 'neutral' };
}

function defaultProfileNameFromPath(pathOrName: string): string {
  const clean = pathOrName.replace(/[\\/]+$/, '');
  const base = clean.split(/[\\/]/).pop() || pathOrName;
  return base.replace(/\.safetensors$/i, '').slice(0, 64) || 'Custom-Image';
}

export const ImageModelProfilesBar: React.FC<ImageModelProfilesBarProps> = ({
  img,
  disabled,
  gufoInfo,
  onUpdateImageServer,
  onNotice,
}) => {
  const confirm = useConfirm();
  const toast = useToast();

  const [showSaveForm, setShowSaveForm] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanResults, setScanResults] = useState<ScannedImageModel[] | null>(null);
  const [scanFolder, setScanFolder] = useState('');

  const profiles = img.profiles ?? [];
  const activeProfile = profiles.find((p) => p.id === img.active_profile_id);

  const handleSelectProfile = (profileId: string) => {
    if (!profileId) {
      onUpdateImageServer({ ...img, active_profile_id: '' });
      return;
    }
    const target = profiles.find((p) => p.id === profileId);
    if (!target) return;
    onUpdateImageServer(applyImageProfileToConfig(img, target));
    onNotice?.(`已切換至生圖設定檔「${target.name}」，確認後請點擊「儲存生圖引擎設定」。`);
  };

  const handleSaveNewProfile = () => {
    const trimmed = newProfileName.trim();
    if (!trimmed) {
      toast.warning('請輸入設定檔名稱');
      return;
    }
    const id = `img-${Date.now()}`;
    const snap = toImageProfileSnapshot(img, id, trimmed);
    onUpdateImageServer({
      ...img,
      profiles: [...profiles, snap],
      active_profile_id: id,
    });
    setNewProfileName('');
    setShowSaveForm(false);
    onNotice?.(`已建立生圖設定檔「${trimmed}」，別忘了點擊「儲存生圖引擎設定」寫入設定檔。`);
  };

  const handleUpdateActiveProfile = () => {
    if (!activeProfile) return;
    const updatedSnap = toImageProfileSnapshot(img, activeProfile.id, activeProfile.name);
    onUpdateImageServer({
      ...img,
      profiles: profiles.map((p) => (p.id === activeProfile.id ? updatedSnap : p)),
    });
    onNotice?.(`已更新設定檔「${activeProfile.name}」的內容，請點擊「儲存生圖引擎設定」生效。`);
  };

  const handleDeleteActiveProfile = async () => {
    if (!activeProfile) return;
    const ok = await confirm({
      title: `刪除生圖設定檔「${activeProfile.name}」`,
      message: '確定要刪除此生圖模型設定檔嗎？（不會刪除本機模型權重檔案）',
      confirmText: '刪除',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    onUpdateImageServer({
      ...img,
      profiles: profiles.filter((p) => p.id !== activeProfile.id),
      active_profile_id: '',
    });
    onNotice?.(`已刪除生圖設定檔「${activeProfile.name}」。`);
  };

  const handleScanFolder = async () => {
    if (disabled || scanning) return;
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇要掃描的影像模型資料夾（Diffusers 或 Safetensors 目錄）',
        defaultPath: scanFolder || undefined,
      });
      if (!selected) return;
      setScanning(true);
      setScanFolder(selected);
      const found = await invoke<ScannedImageModel[]>('scan_local_image_models', {
        dir: selected,
      });
      setScanResults(found);
      if (found.length === 0) {
        toast.info('此目錄下未偵測到 Diffusers 模型目錄或 .safetensors 檔案。');
      } else {
        toast.success(`已掃描到 ${found.length} 個影像模型候選項目。`);
      }
    } catch (err) {
      toast.error(`掃描本機影像模型失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const resolveFamilyForScanned = (item: ScannedImageModel): ModelFamily => {
    return item.inspect.detected_family || 'custom-image';
  };

  const handleApplyScanned = (item: ScannedImageModel) => {
    const family = resolveFamilyForScanned(item);
    const displayName = defaultProfileNameFromPath(item.name);
    onUpdateImageServer({
      ...img,
      model_family: family,
      model_path: item.path,
      served_model_name: displayName,
      active_profile_id: '',
    });
    onNotice?.(`已套用掃描結果「${displayName}」(${getImageFamilyLabel(family)})。`);
  };

  const handleImportScannedAsProfile = (item: ScannedImageModel) => {
    const family = resolveFamilyForScanned(item);
    const displayName = defaultProfileNameFromPath(item.name);
    const id = `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newProfile: ImageModelProfile = {
      id,
      name: displayName,
      model_family: family,
      model_path: item.path,
      served_model_name: displayName,
      steps_default: family === 'qwen-image-2.1-turbo' ? 8 : 0,
      loras: '',
      lora_defaults: '',
      extra_args: '',
    };
    const nextProfiles = [...profiles, newProfile];
    onUpdateImageServer({
      ...img,
      model_family: newProfile.model_family,
      model_path: newProfile.model_path,
      served_model_name: newProfile.served_model_name,
      steps_default: newProfile.steps_default,
      active_profile_id: id,
      profiles: nextProfiles,
    });
    toast.success(`已匯入並切換至設定檔「${displayName}」`);
  };

  return (
    <div className="image-profiles-panel">
      <div className="profile-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1, minWidth: 220 }}>
          <Layers size={14} color="var(--text-sky)" style={{ flexShrink: 0 }} />
          <select
            className="form-input"
            style={{ minWidth: 210, maxWidth: 340, fontSize: 12.5, padding: '6px 10px' }}
            aria-label="生圖模型設定檔"
            value={img.active_profile_id || ''}
            disabled={disabled}
            onChange={(e) => handleSelectProfile(e.target.value)}
          >
            <option value="">-- 未選取已儲存設定檔（共 {profiles.length} 組）--</option>
            {profiles.map((p) => {
              const loraCount = parseImageLoraSpecs(p.loras).length;
              const stepsTag = p.steps_default >= 2 ? `${p.steps_default}步` : '預設步數';
              return (
                <option key={p.id} value={p.id}>
                  {p.name} ({getImageFamilyLabel(p.model_family)} · {stepsTag}
                  {loraCount > 0 ? ` · ${loraCount} LoRA` : ''})
                </option>
              );
            })}
          </select>

          {activeProfile && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={disabled}
                onClick={handleUpdateActiveProfile}
                title="以目前表單內容覆寫更新選取的設定檔"
              >
                <Save size={12} />
                <span>更新設定檔</span>
              </button>
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 9px' }}
                disabled={disabled}
                onClick={() => void handleDeleteActiveProfile()}
                title="刪除此設定檔"
              >
                <Trash2 size={12} />
              </button>
            </>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            disabled={disabled}
            onClick={() => {
              setShowSaveForm((prev) => !prev);
              if (!newProfileName) {
                setNewProfileName(
                  img.served_model_name || defaultProfileNameFromPath(img.model_path)
                );
              }
            }}
          >
            <Plus size={12} />
            <span>另存為設定檔</span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            disabled={disabled || scanning}
            onClick={() => void handleScanFolder()}
          >
            {scanning ? <Loader2 size={12} className="spin" /> : <FolderSearch size={12} />}
            <span>{scanning ? '掃描中...' : '掃描本機 Safetensors 模型'}</span>
          </button>
        </div>
      </div>

      {showSaveForm && (
        <div className="image-profile-save-row">
          <input
            type="text"
            className="form-input"
            style={{ flex: 1, fontSize: 12.5, padding: '6px 10px' }}
            placeholder="輸入設定檔名稱，例如：Qwen-Image-Turbo 動漫微調版"
            value={newProfileName}
            disabled={disabled}
            onChange={(e) => setNewProfileName(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSaveNewProfile();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            style={{ fontSize: 12, padding: '6px 12px' }}
            disabled={disabled}
            onClick={handleSaveNewProfile}
          >
            <span>建立</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '6px 10px' }}
            onClick={() => setShowSaveForm(false)}
          >
            <span>取消</span>
          </button>
        </div>
      )}

      {scanResults !== null && (
        <div className="image-scan-results">
          <div className="image-scan-header">
            <span style={{ fontSize: 12, fontWeight: 600 }}>
              掃描結果（{scanResults.length} 筆）
              {scanFolder && (
                <span style={{ fontWeight: 400, color: 'var(--text-muted)', marginLeft: 6 }}>
                  {scanFolder}
                </span>
              )}
            </span>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => setScanResults(null)}
              title="關閉掃描結果"
            >
              <X size={12} />
            </button>
          </div>

          {scanResults.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
              未在所選資料夾偵測到 Diffusers 模型目錄或 `.safetensors` 權重檔案。
            </div>
          ) : (
            <div className="image-scan-list">
              {scanResults.map((item) => {
                const badge = compatibilityBadge(item, gufoInfo);
                const isLora = item.inspect.is_lora;
                const isUnsupported = item.inspect.compatibility === 'unsupported';
                return (
                  <div key={item.path} className="image-scan-item">
                    <div className="image-scan-item-info">
                      <div className="image-scan-item-title">
                        <span>{item.name}</span>
                        <span className={`image-compat-pill ${badge.className}`}>
                          {badge.className === 'ok' ? (
                            <CheckCircle2 size={11} />
                          ) : (
                            <AlertTriangle size={11} />
                          )}
                          {badge.label}
                        </span>
                      </div>
                      <div className="image-scan-item-meta">
                        <span>
                          {item.inspect.kind === 'diffusers_dir'
                            ? 'Diffusers 目錄'
                            : item.inspect.kind === 'single_safetensors'
                            ? '單檔 .safetensors'
                            : '其他目錄'}
                        </span>
                        {item.inspect.pipeline_class && (
                          <span>· {item.inspect.pipeline_class}</span>
                        )}
                        {item.inspect.safetensors_count > 0 && (
                          <span>· {item.inspect.safetensors_count} 檔</span>
                        )}
                        {item.inspect.total_bytes > 0 && (
                          <span>· {formatBytes(item.inspect.total_bytes)}</span>
                        )}
                        {item.inspect.dtypes.length > 0 && (
                          <span>· {item.inspect.dtypes.join('/')}</span>
                        )}
                      </div>
                      <div className="image-scan-item-path" title={item.path}>
                        {item.path}
                      </div>
                    </div>

                    <div className="image-scan-item-actions">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ fontSize: 11.5, padding: '4px 9px' }}
                        disabled={disabled || isLora || isUnsupported}
                        title={
                          isLora
                            ? '此檔案為 LoRA 適配器，請改至下方 LoRA 管理區新增'
                            : isUnsupported
                            ? item.inspect.summary
                            : '套用至目前生圖設定欄位'
                        }
                        onClick={() => handleApplyScanned(item)}
                      >
                        套用
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        style={{ fontSize: 11.5, padding: '4px 9px' }}
                        disabled={disabled || isLora || isUnsupported}
                        onClick={() => handleImportScannedAsProfile(item)}
                      >
                        匯入為設定檔
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
