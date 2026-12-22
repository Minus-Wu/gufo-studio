import React, { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Save,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  FolderOpen,
  Layers,
  Plus,
  Trash2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Zap,
  Sparkles,
  Settings2,
  RefreshCw,
  Wand2,
  Image as ImageIcon,
  Play,
  Square,
  Info,
  Copy,
  Check,
  MessageSquare,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  ModelFamily,
  PreserveThinkingMode,
  ServerReasoningEffort,
  ServerStatus,
  SpeculativeMode,
  YarnMode,
} from '../types';
import { isImageModelFamily } from '../utils/imageModels';
import {
  clampInt,
  clampNumber,
  isManagedModelId,
} from '../utils/modelHelpers';
import {
  ALL_CONTEXT_OPTIONS,
  applyProfileToConfig,
  buildCliPreview,
  FAMILY_CARDS,
  INKLING_CONTEXT_OPTIONS,
  LLM_FAMILY_CARDS,
  QWEN4_CONTEXT_OPTIONS,
  QWEN_CONTEXT_OPTIONS,
  toProfileSnapshot,
  upsertFamilySnapshot,
} from '../utils/modelProfiles';
import { copyText } from './CopyButton';
import { SettingsActionBar } from './SettingsActionBar';
import { useConfirm } from './ToastProvider';

export { buildCliPreview };

interface ModelConfigViewProps {
  form: GufoServerConfig;
  onChangeForm: React.Dispatch<React.SetStateAction<GufoServerConfig>>;
  onSaveConfig: (newConfig: GufoServerConfig) => Promise<boolean>;
  onResetDefaults: () => void;
  isRunning: boolean;
  pathStatus: Record<string, boolean>;
  onBrowse: (
    field: keyof GufoServerConfig,
    title: string,
    filterName: string,
    extensions: string[]
  ) => Promise<void>;
  onBrowseFolder?: (field: keyof GufoServerConfig, title: string) => Promise<void>;
  savedSuccess: boolean;
  onSave: (overrideConfig?: GufoServerConfig) => Promise<boolean>;
  gufoInfo?: GufoBinaryInfo | null;
  gufoInfoLoading?: boolean;
  onRefreshGufoInfo?: () => void;
  onOpenImageEngine?: () => void;
  status?: ServerStatus;
  isStarting?: boolean;
  onStartServer?: () => void;
  onStopServer?: () => void;
}

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

async function pickFirstExistingPath(candidates: string[], fallback?: string): Promise<string> {
  for (const path of candidates) {
    try {
      const ok = await invoke<boolean>('check_path_exists', { path });
      if (ok) return path;
    } catch {
      // 忽略檢查錯誤，繼續下一個候選路徑
    }
  }
  return fallback !== undefined ? fallback : candidates[0];
}

interface PathFieldProps {
  label: string;
  value: string;
  placeholder: string;
  exists?: boolean;
  managedModelBadge?: string;
  optionalEmptyLabel?: string;
  disabled: boolean;
  onChange: (val: string) => void;
  onBrowse: () => void;
  browseTitle: string;
}

const PathField: React.FC<PathFieldProps> = ({
  label,
  value,
  placeholder,
  exists,
  managedModelBadge,
  optionalEmptyLabel,
  disabled,
  onChange,
  onBrowse,
  browseTitle,
}) => (
  <div className="form-group">
    <div className="form-label">
      <span>{label}</span>
      {managedModelBadge ? (
        <span style={{ color: 'var(--text-sky)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <CheckCircle2 size={13} /> {managedModelBadge}
        </span>
      ) : !value.trim() && optionalEmptyLabel ? (
        <span style={{ color: 'var(--text-secondary)' }}>{optionalEmptyLabel}</span>
      ) : exists ? (
        <span style={{ color: 'var(--text-green)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <CheckCircle2 size={13} /> 檔案存在
        </span>
      ) : (
        <span style={{ color: 'var(--text-rose)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <AlertCircle size={13} /> 檔案不存在
        </span>
      )}
    </div>
    <div className="path-input-group">
      <input
        type="text"
        className="form-input"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className="btn btn-secondary"
        style={{ flexShrink: 0, padding: '7px 12px' }}
        disabled={disabled}
        onClick={onBrowse}
        title={browseTitle}
      >
        <FolderOpen size={14} />
        <span>瀏覽...</span>
      </button>
    </div>
  </div>
);

export const ModelConfigView: React.FC<ModelConfigViewProps> = ({
  form,
  onChangeForm,
  onSaveConfig,
  onResetDefaults,
  isRunning,
  pathStatus,
  onBrowse,
  onBrowseFolder,
  savedSuccess,
  onSave,
  gufoInfo,
  gufoInfoLoading,
  onRefreshGufoInfo,
  onOpenImageEngine,
  status,
  isStarting = false,
  onStartServer,
  onStopServer,
}) => {
  const confirm = useConfirm();
  const [showSaveProfile, setShowSaveProfile] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);

  const currentFamily: ModelFamily = form.model_family || 'qwen3.8-flash-next';
  const isImageFamily = isImageModelFamily(currentFamily);
  const isTurboImage = currentFamily === 'qwen-image-2.1-turbo';
  const userProfiles = (form.model_profiles || []).filter((p) => !p.id.startsWith('__family_'));
  const activeProfile = userProfiles.find((p) => p.id === form.active_profile_id);

  const updateField = <K extends keyof GufoServerConfig>(field: K, value: GufoServerConfig[K]) => {
    onChangeForm((prev) => ({ ...prev, [field]: value }));
  };

  const showNotice = (msg: string) => {
    setProfileNotice(msg);
    setTimeout(() => setProfileNotice(null), 5000);
  };

  const detectInklingPaths = async () => {
    const [modelPath, visionPath, dsparkPath, dflashPath] = await Promise.all([
      pickFirstExistingPath([
        'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\Inkling-2-Mini-UD-Q4_K_XL.gguf',
        'models\\Inkling-2-Mini-GGUF\\Inkling-2-Mini-UD-Q4_K_XL.gguf',
        'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\Inkling-2-Mini-UD-Q4_K_M.gguf',
      ]),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\mmproj-BF16.gguf',
          'models\\Inkling-2-Mini-GGUF\\mmproj-BF16.gguf',
        ],
        ''
      ),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\dspark-Inkling-2-Mini-Q8_0.gguf',
          'models\\Inkling-2-Mini-GGUF\\dspark-Inkling-2-Mini-Q8_0.gguf',
        ],
        ''
      ),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\dflash2-Inkling-2-Mini.gguf',
          'models\\Inkling-2-Mini-GGUF\\dflash2-Inkling-2-Mini.gguf',
        ],
        ''
      ),
    ]);
    return { modelPath, visionPath, dsparkPath, dflashPath };
  };

  const applyOfficialInklingPreset = async (baseForm: GufoServerConfig) => {
    const { modelPath, visionPath, dsparkPath, dflashPath } = await detectInklingPaths();
    const chosenSpec: SpeculativeMode =
      dflashPath || isManagedModelId(baseForm.model_path)
        ? 'dflash2'
        : dsparkPath && !gufoInfo?.supports_qwen4
        ? 'dspark'
        : gufoInfo?.supports_qwen4
        ? 'dflash2'
        : 'off';
    onChangeForm({
      ...baseForm,
      model_family: 'inkling-2-mini',
      active_profile_id: '',
      model_path: isManagedModelId(baseForm.model_path) ? baseForm.model_path : modelPath,
      mtp_path: '',
      dspark_path: dsparkPath,
      dflash_path: dflashPath,
      vision_path: visionPath,
      served_model_name: 'inkling-2-mini',
      context: 131072,
      sessions: 2,
      think: 'auto',
      reasoning_effort: 'auto',
      reasoning_budget: -1,
      preserve_thinking: 'auto',
      temperature: 1.0,
      max_tokens: 16384,
      speculative: chosenSpec,
      yarn_mode: 'off',
      extra_args: '',
    });
    showNotice(
      chosenSpec === 'dflash2'
        ? '已套用 Inkling 2 Mini 官方推薦參數（128K、DFlash2 投機、temperature 1.0、think auto），確認後請點擊「儲存模型配置」。'
        : '已套用 Inkling 2 Mini 官方推薦參數（128K、temperature 1.0、think auto），確認後請點擊「儲存模型配置」。'
    );
  };

  const applyOfficialDeepSeekPreset = async (baseForm: GufoServerConfig) => {
    const modelPath = await pickFirstExistingPath(
      [
        'D:\\Models\\GGUF\\DeepSeek-V4-Flash-GGUF\\DeepSeek-V4-Flash-IQ2XXS.gguf',
        'models\\DeepSeek-V4-Flash-GGUF\\DeepSeek-V4-Flash-IQ2XXS.gguf',
      ],
      'deepseek4'
    );
    const keepManaged =
      isManagedModelId(baseForm.model_path) &&
      baseForm.model_path.toLowerCase().includes('deepseek')
        ? baseForm.model_path
        : modelPath;
    onChangeForm({
      ...baseForm,
      model_family: 'deepseek-v4-flash',
      active_profile_id: '',
      model_path: keepManaged,
      mtp_path: '',
      dspark_path: '',
      dflash_path: '',
      vision_path: '',
      served_model_name: 'deepseek4',
      context: 131072,
      sessions: 2,
      think: 'auto',
      reasoning_effort: 'auto',
      reasoning_budget: -1,
      preserve_thinking: 'auto',
      temperature: 0.6,
      max_tokens: 32768,
      speculative: 'dspark',
      yarn_mode: 'off',
      extra_args: '',
    });
    showNotice(
      '已套用 DeepSeek-V4 / V4.1 Flash 官方推薦參數（128K、DSpark 投機、temperature 0.6），確認後請點擊「儲存模型配置」。'
    );
  };

  const applyOfficialQwen27Preset = async (baseForm: GufoServerConfig) => {
    const [modelPath, visionPath, dflashPath] = await Promise.all([
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Qwen3.8-27B-GGUF\\Qwen3.8-27B-UD-Q4_K_XL.gguf',
          'models\\Qwen3.8-27B-GGUF\\Qwen3.8-27B-UD-Q4_K_XL.gguf',
        ],
        'qwen27-q4'
      ),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Qwen3.8-27B-GGUF\\mmproj-BF16.gguf',
          'models\\Qwen3.8-27B-GGUF\\mmproj-BF16.gguf',
        ],
        ''
      ),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Qwen3.8-27B-GGUF\\Qwen3.8-27B-DFlash2.gguf',
          'models\\Qwen3.8-27B-GGUF\\Qwen3.8-27B-DFlash2.gguf',
        ],
        ''
      ),
    ]);
    const keepManaged =
      isManagedModelId(baseForm.model_path) &&
      baseForm.model_path.toLowerCase().includes('qwen27')
        ? baseForm.model_path
        : modelPath;
    onChangeForm({
      ...baseForm,
      model_family: 'qwen3.8-27b',
      active_profile_id: '',
      model_path: keepManaged,
      mtp_path: '',
      dspark_path: '',
      dflash_path: dflashPath,
      vision_path: visionPath,
      served_model_name: 'qwen3.8-27b',
      context: 131072,
      sessions: 2,
      think: 'auto',
      reasoning_effort: 'auto',
      reasoning_budget: -1,
      preserve_thinking: 'auto',
      temperature: 0.7,
      max_tokens: 32768,
      speculative: 'dflash2',
      yarn_mode: 'off',
      extra_args: '',
    });
    showNotice(
      '已套用 Qwen3.8-27B 官方推薦參數（128K、DFlash2 投機、temperature 0.7），確認後請點擊「儲存模型配置」。'
    );
  };

  const detectQwen4Paths = async () => {
    const [modelPath, visionPath] = await Promise.all([
      pickFirstExistingPath([
        'D:\\Models\\GGUF\\Qwen4-35B-A3B-GGUF\\UD-Q4_K_XL\\Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
        'D:\\Models\\GGUF\\gufo-models\\qwen4-35b-a3b-q4\\UD-Q4_K_XL\\Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
        'models\\Qwen4-35B-A3B-GGUF\\UD-Q4_K_XL\\Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
      ]),
      pickFirstExistingPath(
        [
          'D:\\Models\\GGUF\\Qwen4-35B-A3B-GGUF\\mmproj-BF16.gguf',
          'D:\\Models\\GGUF\\gufo-models\\qwen4-35b-a3b-q4\\mmproj-BF16.gguf',
          'models\\Qwen4-35B-A3B-GGUF\\mmproj-BF16.gguf',
        ],
        ''
      ),
    ]);
    return { modelPath, visionPath };
  };

  const applyOfficialQwen4Preset = async (baseForm: GufoServerConfig) => {
    const { modelPath, visionPath } = await detectQwen4Paths();
    onChangeForm({
      ...baseForm,
      model_family: 'qwen4-35b-a3b',
      active_profile_id: '',
      model_path: isManagedModelId(baseForm.model_path) ? baseForm.model_path : modelPath,
      mtp_path: '',
      dspark_path: '',
      dflash_path: '',
      vision_path: visionPath,
      served_model_name: 'qwen4-35b-a3b',
      context: 65536,
      sessions: 2,
      think: 'auto',
      reasoning_effort: 'auto',
      reasoning_budget: -1,
      preserve_thinking: 'auto',
      temperature: 0.7,
      max_tokens: 32768,
      speculative: 'mtp',
      yarn_mode: 'off',
      extra_args: '',
    });
    showNotice(
      '已套用 Qwen4-35B-A3B 官方推薦參數（64K、內建 MTP、temperature 0.7、think auto），確認後請點擊「儲存模型配置」。'
    );
  };

  const applyOfficialQwenImagePreset = async (baseForm: GufoServerConfig, turbo: boolean) => {
    const managedId = turbo ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1';
    const displayName = turbo ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1';
    const candidates = turbo
      ? [
          'D:\\Models\\Diffusers\\Qwen-Image-2.1-Turbo',
          'D:\\Models\\Qwen-Image-2.1-Turbo',
          'D:\\Models\\GGUF\\gufo-models\\qwen-image-2.1-turbo',
          'models\\Qwen-Image-2.1-Turbo',
        ]
      : [
          'D:\\Models\\Diffusers\\Qwen-Image-2.1',
          'D:\\Models\\Qwen-Image-2.1',
          'D:\\Models\\GGUF\\gufo-models\\qwen-image-2.1',
          'models\\Qwen-Image-2.1',
        ];
    const detectedDir = await pickFirstExistingPath(candidates, managedId);
    const keepManaged =
      isManagedModelId(baseForm.model_path) &&
      baseForm.model_path.toLowerCase().includes('qwen-image')
        ? baseForm.model_path
        : detectedDir;

    onChangeForm({
      ...baseForm,
      model_family: managedId,
      active_profile_id: '',
      model_path: keepManaged,
      mtp_path: '',
      dspark_path: '',
      dflash_path: '',
      vision_path: '',
      served_model_name: displayName,
      image_loras: baseForm.image_loras || '',
      image_lora_defaults: baseForm.image_lora_defaults || '',
      extra_args: '',
    });
    showNotice(
      `已套用 ${displayName} 官方推薦參數（${
        turbo ? '8 步極速' : '40 步標準'
      } · 託管模型 ID 或 Diffusers 目錄），確認後請點擊「儲存模型配置」。`
    );
  };

  const handleSelectFamily = async (targetFamily: ModelFamily) => {
    if (isRunning || targetFamily === currentFamily) return;

    const withSnapshot = upsertFamilySnapshot(form);
    const profiles = withSnapshot.model_profiles || [];
    const targetSnap = profiles.find((p) => p.id === `__family_${targetFamily}`);

    if (targetSnap) {
      onChangeForm({
        ...withSnapshot,
        model_family: targetFamily,
        active_profile_id: '',
        model_path: targetSnap.model_path,
        mtp_path: targetSnap.mtp_path,
        dspark_path: targetSnap.dspark_path,
        dflash_path: targetSnap.dflash_path || '',
        vision_path: targetSnap.vision_path,
        served_model_name: targetSnap.served_model_name,
        context: targetSnap.context,
        sessions: targetSnap.sessions,
        think: targetSnap.think,
        reasoning_effort: targetSnap.reasoning_effort || 'auto',
        reasoning_budget: targetSnap.reasoning_budget ?? -1,
        preserve_thinking: targetSnap.preserve_thinking || 'auto',
        temperature: targetSnap.temperature,
        max_tokens: targetSnap.max_tokens,
        speculative: targetSnap.speculative,
        yarn_mode: targetSnap.yarn_mode,
        image_loras: targetSnap.image_loras || '',
        image_lora_defaults: targetSnap.image_lora_defaults || '',
        extra_args: targetSnap.extra_args,
      });
      showNotice(`已切換至「${FAMILY_CARDS.find((c) => c.id === targetFamily)?.title}」並還原上次設定，確認後請點擊「儲存模型配置」。`);
      return;
    }

    if (targetFamily === 'inkling-2-mini') {
      await applyOfficialInklingPreset(withSnapshot);
    } else if (targetFamily === 'qwen4-35b-a3b') {
      await applyOfficialQwen4Preset(withSnapshot);
    } else if (targetFamily === 'deepseek-v4-flash') {
      await applyOfficialDeepSeekPreset(withSnapshot);
    } else if (targetFamily === 'qwen3.8-27b') {
      await applyOfficialQwen27Preset(withSnapshot);
    } else if (targetFamily === 'qwen-image-2.1') {
      await applyOfficialQwenImagePreset(withSnapshot, false);
    } else if (targetFamily === 'qwen-image-2.1-turbo') {
      await applyOfficialQwenImagePreset(withSnapshot, true);
    } else if (targetFamily === 'qwen3.8-flash-next') {
      const [modelPath, mtpPath, visionPath] = await Promise.all([
        pickFirstExistingPath([
          'D:\\Models\\GGUF\\Qwen3.8-Flash-Next-GGUF\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf',
          'models\\Qwen3.8-Flash-Next-GGUF\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf',
        ]),
        pickFirstExistingPath([
          'D:\\Models\\GGUF\\Qwen3.8-Flash-Next-GGUF\\mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf',
          'models\\Qwen3.8-Flash-Next-GGUF\\mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf',
        ]),
        pickFirstExistingPath([
          'D:\\Models\\GGUF\\Qwen3.8-Flash-Next-GGUF\\mmproj-BF16.gguf',
          'models\\Qwen3.8-Flash-Next-GGUF\\mmproj-BF16.gguf',
        ]),
      ]);
      onChangeForm({
        ...withSnapshot,
        model_family: 'qwen3.8-flash-next',
        active_profile_id: '',
        model_path: modelPath,
        mtp_path: mtpPath,
        dspark_path: '',
        dflash_path: '',
        vision_path: visionPath,
        served_model_name: 'flash-next',
        context: 131072,
        sessions: 2,
        think: 'off',
        reasoning_effort: 'auto',
        reasoning_budget: -1,
        preserve_thinking: 'auto',
        temperature: 0,
        max_tokens: 32768,
        speculative: 'mtp',
        yarn_mode: 'auto',
        extra_args: '',
      });
      showNotice('已切換至 Qwen3.8-Flash-Next 專屬參數，確認後請點擊「儲存模型配置」。');
    } else {
      onChangeForm({
        ...withSnapshot,
        model_family: 'custom',
        active_profile_id: '',
        speculative: 'off',
        yarn_mode: 'auto',
      });
      showNotice('已切換至通用 / 自訂模型模式，可自由調整所有推論參數。');
    }
  };

  const handleSelectProfile = (profileId: string) => {
    if (!profileId) {
      updateField('active_profile_id', '');
      return;
    }
    const found = userProfiles.find((p) => p.id === profileId);
    if (!found) return;
    onChangeForm((prev) => applyProfileToConfig(prev, found));
    showNotice(`已載入自訂設定檔「${found.name}」，確認無誤後請點擊「儲存模型配置」。`);
  };

  /** 寫入成功才更新表單；先更新的話，失敗後重試會重複建立設定檔。 */
  const commit = async (
    updated: GufoServerConfig,
    save: (config: GufoServerConfig) => Promise<boolean> = onSaveConfig,
  ) => {
    const ok = await save(updated);
    if (ok) onChangeForm(updated);
    return ok;
  };

  const handleCreateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newProfileName.trim();
    if (!cleanName) return;
    const id = `profile_${Date.now()}`;
    const snap = toProfileSnapshot(id, cleanName, form);
    const withFamily = upsertFamilySnapshot(form);
    const updated: GufoServerConfig = {
      ...withFamily,
      model_profiles: [...(withFamily.model_profiles || []), snap],
      active_profile_id: id,
    };
    if (!(await commit(updated))) return;
    setNewProfileName('');
    setShowSaveProfile(false);
    showNotice(`已儲存新設定檔「${cleanName}」。`);
  };

  const handleUpdateActiveProfile = async () => {
    if (!activeProfile) return;
    const snap = toProfileSnapshot(activeProfile.id, activeProfile.name, form);
    const withFamily = upsertFamilySnapshot(form);
    const updated: GufoServerConfig = {
      ...withFamily,
      model_profiles: (withFamily.model_profiles || []).map((p) =>
        p.id === activeProfile.id ? snap : p
      ),
    };
    if (!(await commit(updated))) return;
    showNotice(`已更新設定檔「${activeProfile.name}」。`);
  };

  const handleDeleteActiveProfile = async () => {
    if (!activeProfile) return;
    if (
      !(await confirm({
        title: '刪除模型設定檔',
        message: `確定要刪除自訂模型設定檔「${activeProfile.name}」嗎？`,
        confirmText: '刪除',
        danger: true,
      }))
    ) {
      return;
    }
    const updated: GufoServerConfig = {
      ...form,
      model_profiles: (form.model_profiles || []).filter((p) => p.id !== activeProfile.id),
      active_profile_id: '',
    };
    if (!(await commit(updated))) return;
    showNotice(`已刪除設定檔「${activeProfile.name}」。`);
  };

  const handleSaveModel = () => commit(upsertFamilySnapshot(form), onSave);

  const handleSaveAndStart = async () => {
    // 啟動時讀取已儲存的設定，必須等寫入完成
    if (await commit(upsertFamilySnapshot(form))) {
      onStartServer?.();
    }
  };

  const handleCopyEndpoint = async () => {
    if (!status?.endpoint) return;
    if (await copyText(status.endpoint)) {
      setCopiedEndpoint(true);
      setTimeout(() => setCopiedEndpoint(false), 1800);
    }
  };

  const formatUptime = (secs: number) => {
    const mins = Math.floor(secs / 60);
    const hours = Math.floor(mins / 60);
    if (hours > 0) return `${hours}h ${mins % 60}m`;
    if (mins > 0) return `${mins}m ${secs % 60}s`;
    return `${secs}s`;
  };

  const engineState = status?.state ?? (isRunning ? 'running' : 'stopped');
  const engineStateLabel =
    engineState === 'running'
      ? `運行中 · ${formatUptime(status?.uptime_secs ?? 0)}`
      : engineState === 'starting'
      ? '載入中…'
      : engineState === 'error'
      ? '發生錯誤'
      : '已停止';

  const contextOptions =
    currentFamily === 'qwen3.8-flash-next'
      ? QWEN_CONTEXT_OPTIONS
      : currentFamily === 'inkling-2-mini'
      ? INKLING_CONTEXT_OPTIONS
      : currentFamily === 'qwen4-35b-a3b'
      ? QWEN4_CONTEXT_OPTIONS
      : ALL_CONTEXT_OPTIONS;

  return (
    <>
      {isRunning && (
        <div className="server-running-banner">
          <Info size={16} />
          <span>
            對話引擎目前運行中 (Port {status?.port || form.port} ·{' '}
            {status?.served_model_name || form.served_model_name || 'LLM'}
            )。若需切換模型或調整參數，請先停止對話引擎。
          </span>
        </div>
      )}

      {/* 對話引擎控制卡片 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <MessageSquare size={18} color="var(--text-sky)" />
            <span>對話引擎 (LLM · Port {form.port})</span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                fontWeight: 500,
                color: 'var(--text-secondary)',
                padding: '2px 9px',
                borderRadius: 999,
                border: '1px solid var(--border-color)',
                background: 'var(--bg-primary)',
              }}
            >
              <span className={`status-dot ${engineState}`} style={{ width: 7, height: 7 }} />
              <span>{engineStateLabel}</span>
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {status?.state === 'running' && status.endpoint && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                title={`點擊複製 OpenAI API 端點：${status.endpoint}`}
                onClick={() => void handleCopyEndpoint()}
              >
                {copiedEndpoint ? <Check size={12} color="var(--text-green)" /> : <Copy size={12} />}
                <span>{copiedEndpoint ? '已複製端點' : '複製端點'}</span>
              </button>
            )}
            {onStartServer && onStopServer &&
              (isRunning ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ fontSize: 12, padding: '5px 12px' }}
                  onClick={onStopServer}
                >
                  <Square size={12} />
                  <span>停止對話引擎</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-emerald"
                  style={{ fontSize: 12, padding: '5px 12px' }}
                  disabled={isStarting}
                  onClick={handleSaveAndStart}
                >
                  <Play size={12} />
                  <span>{isStarting ? '正在啟動...' : '儲存並啟動對話引擎'}</span>
                </button>
              ))}
          </div>
        </div>
        <div className="card-subtitle">
          OpenAI 相容主對話推理引擎（預設 Port <code>12223</code>），可與生圖、重排、嵌入及語音引擎獨立並存運行。
        </div>
      </div>

      {/* 步驟一：選擇模型 */}
      <div className="config-card">
        <div className="card-title">
          <Layers size={18} color="var(--text-sky)" />
          <span>步驟 1：選擇對話模型類型</span>
        </div>
        <div className="card-subtitle">
          先選擇要使用的對話模型（LLM），系統只會顯示該模型專屬的檔案與參數，並自動記憶各自最後一次配置。
        </div>

        {isImageFamily && (
          <div
            style={{
              marginBottom: 14,
              padding: '12px 14px',
              borderRadius: 10,
              border: '1px solid rgba(245, 158, 11, 0.45)',
              background: 'rgba(245, 158, 11, 0.08)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, lineHeight: 1.55, color: 'var(--text-primary)' }}>
              <AlertCircle size={16} color="var(--text-amber)" style={{ flexShrink: 0, marginTop: 2 }} />
              <span>
                目前對話引擎仍選用影像模型（<code>{form.served_model_name || currentFamily}</code>）。
                Qwen-Image 系列已移至獨立的「生圖引擎」分頁，建議改選下方 LLM 作為對話引擎，即可與生圖引擎同時運行。
              </span>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 24 }}>
              {onOpenImageEngine && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onOpenImageEngine}
                >
                  <ImageIcon size={13} />
                  <span>前往生圖引擎</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={isRunning}
                onClick={() => void handleSelectFamily('qwen4-35b-a3b')}
              >
                <Sparkles size={13} />
                <span>切換為 Qwen4-35B-A3B</span>
              </button>
            </div>
          </div>
        )}

        <div className="model-family-grid">
          {LLM_FAMILY_CARDS.map((card) => {
            const active = currentFamily === card.id;
            return (
              <button
                key={card.id}
                type="button"
                className={`model-family-card ${active ? 'active' : ''}`}
                disabled={isRunning}
                onClick={() => handleSelectFamily(card.id)}
              >
                <div className="model-family-card-head">
                  <span className="model-family-title">{card.title}</span>
                  {active && <span className="model-family-active-dot">目前選擇</span>}
                </div>
                <div className="model-family-sub">{card.subtitle}</div>
                <span className="model-family-badge">{card.badge}</span>
              </button>
            );
          })}
        </div>

        {!isImageFamily && onOpenImageEngine && (
          <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <ImageIcon size={13} />
            <span>需要配置 Qwen-Image-2.1 / Turbo？請前往左側「</span>
            <button
              type="button"
              onClick={onOpenImageEngine}
              style={{
                background: 'none',
                border: 'none',
                padding: 0,
                color: 'var(--text-sky)',
                fontSize: 12,
                cursor: 'pointer',
                textDecoration: 'underline',
              }}
            >
              生圖引擎
            </button>
            <span>」分頁設定，可與對話引擎獨立並存運行。</span>
          </div>
        )}

        {/* 自訂設定檔精簡列 */}
        <div className="profile-toolbar" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-color)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 240 }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
              自訂設定檔：
            </span>
            <select
              className="form-input"
              style={{ flex: 1 }}
              value={activeProfile ? activeProfile.id : ''}
              disabled={isRunning}
              onChange={(e) => handleSelectProfile(e.target.value)}
            >
              <option value="">-- 選擇已儲存的自訂設定檔 ({userProfiles.length}) --</option>
              {userProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.served_model_name || '未命名'})
                </option>
              ))}
            </select>

            {activeProfile && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={isRunning}
                  onClick={handleUpdateActiveProfile}
                  title="以目前表單內容覆寫更新此設定檔"
                >
                  <Save size={13} />
                  <span>更新</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ color: 'var(--text-rose)' }}
                  disabled={isRunning}
                  onClick={handleDeleteActiveProfile}
                  title="刪除此設定檔"
                >
                  <Trash2 size={13} />
                </button>
              </>
            )}
          </div>

          <button
            type="button"
            className="btn btn-secondary"
            disabled={isRunning}
            onClick={() => setShowSaveProfile((v) => !v)}
          >
            <Plus size={14} />
            <span>另存自訂設定檔</span>
          </button>
        </div>

        {showSaveProfile && (
          <form
            onSubmit={handleCreateProfile}
            style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' }}
          >
            <input
              type="text"
              className="form-input"
              style={{ flex: 1 }}
              placeholder="輸入設定檔名稱，例如：Inkling-2-Mini (128K 長對話)"
              value={newProfileName}
              onChange={(e) => setNewProfileName(e.target.value)}
              autoFocus
              required
            />
            <button type="submit" className="btn btn-emerald" disabled={!newProfileName.trim()}>
              確認儲存
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setShowSaveProfile(false)}
            >
              取消
            </button>
          </form>
        )}

        {profileNotice && (
          <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-green)' }}>{profileNotice}</div>
        )}
      </div>

      {/* 步驟二：模型專屬檔案與參數 */}
      <div className="config-card">
        <div className="card-title">
          {currentFamily === 'qwen3.8-flash-next' ? (
            <Zap size={18} color="var(--text-cyan)" />
          ) : currentFamily === 'inkling-2-mini' ? (
            <Sparkles size={18} color="var(--text-sky)" />
          ) : currentFamily === 'qwen4-35b-a3b' ? (
            <Zap size={18} color="var(--text-green)" />
          ) : currentFamily === 'deepseek-v4-flash' ? (
            <Sparkles size={18} color="var(--text-purple)" />
          ) : currentFamily === 'qwen3.8-27b' ? (
            <Zap size={18} color="var(--text-blue)" />
          ) : isImageFamily ? (
            <ImageIcon size={18} color="var(--text-amber)" />
          ) : (
            <Cpu size={18} color="var(--text-purple)" />
          )}
          <span>
            步驟 2：
            {currentFamily === 'qwen3.8-flash-next'
              ? 'Qwen3.8-Flash-Next 檔案與推論參數'
              : currentFamily === 'inkling-2-mini'
              ? 'Inkling-2-Mini 檔案與推論參數'
              : currentFamily === 'qwen4-35b-a3b'
              ? 'Qwen4-35B-A3B 檔案與推論參數'
              : currentFamily === 'deepseek-v4-flash'
              ? 'DeepSeek-V4 / V4.1 Flash 檔案與推論參數'
              : currentFamily === 'qwen3.8-27b'
              ? 'Qwen3.8-27B 檔案與推論參數'
              : currentFamily === 'qwen-image-2.1'
              ? 'Qwen-Image-2.1 影像模型與 LoRA 設定'
              : currentFamily === 'qwen-image-2.1-turbo'
              ? 'Qwen-Image-2.1-Turbo (8 步極速) 影像模型與 LoRA 設定'
              : '自訂模型檔案與推論參數'}
          </span>
        </div>
        <div className="card-subtitle">
          {currentFamily === 'qwen3.8-flash-next'
            ? '專為 Qwen3.8-Flash-Next 配置：超過 256K 上下文時自動啟用 YaRN，支援 MTP / DFlash2 投機加速與視覺輸入。'
            : currentFamily === 'inkling-2-mini'
            ? '專為 Inkling 2 Mini 配置：Gufo v0.37.0+ 原生支援最高 1M Context（按需映射，無須 YaRN），v0.40+ 推薦搭配 DFlash2 投機解碼與視覺多模態。'
            : currentFamily === 'qwen4-35b-a3b'
            ? '專為 Qwen4-35B-A3B 配置：Gufo v0.40.0+ 原生支援最高 1M Context（無須 YaRN），支援內建／外掛 MTP 與 DFlash2 投機加速、視覺多模態與推理深度分級（low / high / xhigh）。'
            : currentFamily === 'deepseek-v4-flash'
            ? '專為 DeepSeek V4 / V4.1 Flash 配置：Gufo v0.40.0+ 原生支援，支援 DSpark 投機加速，可使用託管模型 ID deepseek4（約 92.7 GB）或本機 GGUF。'
            : currentFamily === 'qwen3.8-27b'
            ? '專為 Qwen3.8-27B 配置：支援 Q4（19.7 GB）/ Q8（33.5 GB）託管模型 ID（qwen27-q4 / qwen27-q8）與 DFlash2 投機加速、視覺輸入。'
            : isImageFamily
            ? `專為 ${
                isTurboImage ? 'Qwen-Image-2.1-Turbo（8 步極速）' : 'Qwen-Image-2.1（40 步高畫質）'
              } 配置：使用 gufo serve image 提供 /v1/images/generations 與 /v1/images/edits 端點，支援多圖編輯與 LoRA 適配器。`
            : '顯示所有進階模型控制項，適合其他社群 GGUF 模型或微調權重。'}
        </div>

        {/* Inkling 2 Mini 官方版本相容性檢測與推薦參數列 */}
        {currentFamily === 'inkling-2-mini' && (
          <div
            className={`gufo-compat-banner ${
              gufoInfo && !gufoInfo.supports_inkling2 ? 'warn' : 'ready'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
              {gufoInfo && !gufoInfo.supports_inkling2 ? (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                {gufoInfoLoading ? (
                  <span>正在檢查本機 Gufo 執行檔版本與 Inkling 2 Mini 支援狀態...</span>
                ) : gufoInfo && !gufoInfo.supports_inkling2 ? (
                  <>
                    <strong>
                      目前本機 Gufo ({gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'}) 尚未內建官方{' '}
                      <code>inkling2</code> 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      官方 <code>gufo-org/gufo</code> 自 <code>v0.37.0</code> 起原生支援 Inkling 2 Mini；請更新或重新建置{' '}
                      <code>gufo.exe</code> 後再啟動此模型（亦支援先執行{' '}
                      <code>gufo model install inkling-2-mini</code> 並於下方主模型輸入 <code>inkling-2-mini</code>）。
                    </div>
                  </>
                ) : gufoInfo?.supports_inkling2 ? (
                  <>
                    <strong>
                      Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建官方{' '}
                      <code>inkling2</code> 引擎，可順利啟用 Inkling 2 Mini
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      可直接指定本機 GGUF 路徑，或輸入託管模型 ID <code>inkling-2-mini</code>。
                    </div>
                  </>
                ) : (
                  <span>
                    請先於「伺服器與網路」設定正確的 <code>gufo.exe</code>（官方 <code>v0.37.0+</code>）以啟用 Inkling 2 Mini。
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              {onRefreshGufoInfo && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 10px' }}
                  disabled={gufoInfoLoading}
                  onClick={onRefreshGufoInfo}
                >
                  <RefreshCw size={12} />
                  <span>重新偵測</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={isRunning}
                onClick={() => applyOfficialInklingPreset(form)}
                title="重設為 Gufo v0.37.0+ Inkling 2 Mini 官方推薦參數並自動偵測 DSpark"
              >
                <Wand2 size={12} />
                <span>套用官方推薦參數</span>
              </button>
            </div>
          </div>
        )}

        {/* Qwen4-35B-A3B 官方版本相容性檢測與推薦參數列 */}
        {currentFamily === 'qwen4-35b-a3b' && (
          <div
            className={`gufo-compat-banner ${
              gufoInfo && !gufoInfo.supports_qwen4 ? 'warn' : 'ready'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
              {gufoInfo && !gufoInfo.supports_qwen4 ? (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                {gufoInfoLoading ? (
                  <span>正在檢查本機 Gufo 執行檔版本與 Qwen4 35B-A3B 支援狀態...</span>
                ) : gufoInfo && !gufoInfo.supports_qwen4 ? (
                  <>
                    <strong>
                      目前本機 Gufo ({gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'}) 尚未內建官方{' '}
                      <code>qwen4_35b_a3b</code> 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      官方 <code>gufo-org/gufo</code> 自 <code>v0.40.0</code> 起原生支援 Qwen4 35B-A3B；請將{' '}
                      <code>gufo.exe</code> 更新為 <code>v0.40.0+</code> 後再啟動此模型。
                    </div>
                  </>
                ) : gufoInfo?.supports_qwen4 ? (
                  <>
                    <strong>
                      Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建官方{' '}
                      <code>qwen4_35b_a3b</code> 引擎，可順利啟用 Qwen4 35B-A3B
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      支援權重內建 MTP head、外掛更新版 MTP (<code>--mtp-model</code>) 或 DFlash2 草稿模型 (<code>--dflash-model</code>)；亦可使用 <code>gufo model install qwen4-35b-a3b-q4</code> 安裝後指定本機第 1 分片 GGUF。
                    </div>
                  </>
                ) : (
                  <span>
                    請先於「伺服器與網路」設定正確的 <code>gufo.exe</code>（官方 <code>v0.40.0+</code>）以啟用 Qwen4 35B-A3B。
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              {onRefreshGufoInfo && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 10px' }}
                  disabled={gufoInfoLoading}
                  onClick={onRefreshGufoInfo}
                >
                  <RefreshCw size={12} />
                  <span>重新偵測</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={isRunning}
                onClick={() => applyOfficialQwen4Preset(form)}
                title="重設為 Gufo v0.40.0+ Qwen4 35B-A3B 官方推薦參數（64K、內建 MTP、temperature 0.7）"
              >
                <Wand2 size={12} />
                <span>套用官方推薦參數</span>
              </button>
            </div>
          </div>
        )}

        {/* DeepSeek V4 / V4.1 Flash 官方版本相容性檢測與推薦參數列 */}
        {currentFamily === 'deepseek-v4-flash' && (
          <div
            className={`gufo-compat-banner ${
              gufoInfo && !gufoInfo.supports_deepseek4 ? 'warn' : 'ready'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
              {gufoInfo && !gufoInfo.supports_deepseek4 ? (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                {gufoInfoLoading ? (
                  <span>正在檢查本機 Gufo 執行檔版本與 DeepSeek V4 Flash 支援狀態...</span>
                ) : gufoInfo && !gufoInfo.supports_deepseek4 ? (
                  <>
                    <strong>
                      目前本機 Gufo ({gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'}) 尚未內建官方{' '}
                      <code>deepseek_v4_flash</code> 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      請將 <code>gufo.exe</code> 更新為官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code> 後再啟動。
                    </div>
                  </>
                ) : gufoInfo?.supports_deepseek4 ? (
                  <>
                    <strong>
                      Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建官方{' '}
                      <code>deepseek_v4_flash</code> 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      可於「模型庫 (Hub)」安裝 <code>deepseek4</code> 並直接輸入託管 ID{' '}
                      <code>deepseek4</code>（自動包含 DSpark 支援元件），或指定本機 GGUF；如需 V4.1 Flash 可從擴充市集確認更新。
                    </div>
                  </>
                ) : (
                  <span>
                    請先於「伺服器與網路」設定正確的 <code>gufo.exe</code>（官方 <code>v0.40.0+</code>）。
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              {onRefreshGufoInfo && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 10px' }}
                  disabled={gufoInfoLoading}
                  onClick={onRefreshGufoInfo}
                >
                  <RefreshCw size={12} />
                  <span>重新偵測</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={isRunning}
                onClick={() => applyOfficialDeepSeekPreset(form)}
                title="重設為 DeepSeek V4 / V4.1 Flash 官方推薦參數（128K、DSpark 投機）"
              >
                <Wand2 size={12} />
                <span>套用官方推薦參數</span>
              </button>
            </div>
          </div>
        )}

        {/* Qwen3.8-27B 官方版本相容性檢測與推薦參數列 */}
        {currentFamily === 'qwen3.8-27b' && (
          <div
            className={`gufo-compat-banner ${
              gufoInfo && !gufoInfo.supports_qwen27 ? 'warn' : 'ready'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
              {gufoInfo && !gufoInfo.supports_qwen27 ? (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                {gufoInfoLoading ? (
                  <span>正在檢查本機 Gufo 執行檔版本與 Qwen3.8-27B 支援狀態...</span>
                ) : gufoInfo && !gufoInfo.supports_qwen27 ? (
                  <>
                    <strong>
                      目前本機 Gufo ({gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'}) 尚未內建官方{' '}
                      <code>qwen</code> (27B) 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      請將 <code>gufo.exe</code> 更新為官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code>。
                    </div>
                  </>
                ) : gufoInfo?.supports_qwen27 ? (
                  <>
                    <strong>
                      Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建官方{' '}
                      <code>qwen</code> 引擎，可執行 Qwen3.8-27B
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      可使用託管模型 ID <code>qwen27-q4</code>（19.7 GB）或 <code>qwen27-q8</code>（33.5 GB），自動整合 DFlash2 投機加速與視覺投影器。
                    </div>
                  </>
                ) : (
                  <span>
                    請先於「伺服器與網路」設定正確的 <code>gufo.exe</code>（官方 <code>v0.40.0+</code>）。
                  </span>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              {onRefreshGufoInfo && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 10px' }}
                  disabled={gufoInfoLoading}
                  onClick={onRefreshGufoInfo}
                >
                  <RefreshCw size={12} />
                  <span>重新偵測</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={isRunning}
                onClick={() => applyOfficialQwen27Preset(form)}
                title="重設為 Qwen3.8-27B 官方推薦參數（128K、DFlash2 投機、temperature 0.7）"
              >
                <Wand2 size={12} />
                <span>套用官方推薦參數</span>
              </button>
            </div>
          </div>
        )}

        {/* Qwen-Image-2.1 / Turbo 官方版本相容性檢測、非商業授權提示與推薦參數列 */}
        {isImageFamily && (
          <div
            className={`gufo-compat-banner ${
              gufoInfo && !gufoInfo.supports_qwen_image ? 'warn' : 'ready'
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flex: 1 }}>
              {gufoInfo && !gufoInfo.supports_qwen_image ? (
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              ) : (
                <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              )}
              <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                {gufoInfoLoading ? (
                  <span>正在檢查本機 Gufo 執行檔版本與 Qwen-Image-2.1 支援狀態...</span>
                ) : gufoInfo && !gufoInfo.supports_qwen_image ? (
                  <>
                    <strong>
                      目前本機 Gufo ({gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'}) 尚未內建官方{' '}
                      <code>qwen_image_21</code> 引擎
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      請將 <code>gufo.exe</code> 更新為官方 <code>gufo-org/gufo</code> <code>v0.40.0+</code> 後再啟動。
                    </div>
                  </>
                ) : gufoInfo?.supports_qwen_image ? (
                  <>
                    <strong>
                      Gufo {gufoInfo.version ? `v${gufoInfo.version}` : ''} 已內建官方{' '}
                      <code>qwen_image_21</code> 引擎，可執行 {isTurboImage ? 'Qwen-Image-2.1-Turbo (8 步)' : 'Qwen-Image-2.1 (40 步)'}
                    </strong>
                    <div style={{ marginTop: 2, opacity: 0.9 }}>
                      可先執行{' '}
                      <code>
                        gufo model install {isTurboImage ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1'}
                      </code>{' '}
                      並直接輸入託管 ID{' '}
                      <code>{isTurboImage ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1'}</code>，或選擇本機 Diffusers 目錄（約 {isTurboImage ? '32.5 GB' : '33.1 GB'}）。
                    </div>
                  </>
                ) : (
                  <span>
                    請先於「伺服器與網路」設定正確的 <code>gufo.exe</code>（官方 <code>v0.40.0+</code>）以啟用 Qwen-Image-2.1。
                  </span>
                )}
                <div style={{ marginTop: 4, fontSize: 11.5, color: 'var(--text-amber)' }}>
                  ⚠️ 授權提醒：Qwen-Image-2.1 / Turbo 模型權重採用非商業用途之 <strong>Qwen Research License</strong>（非 Gufo 的 MIT 授權）。
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              {onRefreshGufoInfo && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ fontSize: 12, padding: '5px 10px' }}
                  disabled={gufoInfoLoading}
                  onClick={onRefreshGufoInfo}
                >
                  <RefreshCw size={12} />
                  <span>重新偵測</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '5px 10px' }}
                disabled={isRunning}
                onClick={() => applyOfficialQwenImagePreset(form, isTurboImage)}
                title="重設為官方推薦映像檔 ID 與服務名稱"
              >
                <Wand2 size={12} />
                <span>套用官方推薦參數</span>
              </button>
            </div>
          </div>
        )}

        {/* 模型檔案區塊 */}
        <div className="form-grid single-col" style={{ marginBottom: 18 }}>
          <PathField
            label={
              currentFamily === 'qwen3.8-flash-next'
                ? 'Qwen3.8-Flash-Next 主模型 (GGUF 00001 或託管 ID flash-next-q4)'
                : currentFamily === 'inkling-2-mini'
                ? 'Inkling-2-Mini 主模型 (GGUF 檔案路徑或託管 ID inkling-2-mini)'
                : currentFamily === 'qwen4-35b-a3b'
                ? 'Qwen4-35B-A3B 主模型 (GGUF 第 1 分片 00001-of-00002 或託管 ID qwen4-35b-a3b-q4)'
                : currentFamily === 'deepseek-v4-flash'
                ? 'DeepSeek-V4 / V4.1 Flash 主模型 (GGUF 檔案或託管 ID deepseek4)'
                : currentFamily === 'qwen3.8-27b'
                ? 'Qwen3.8-27B 主模型 (GGUF 檔案或託管 ID qwen27-q4 / qwen27-q8)'
                : isImageFamily
                ? `${isTurboImage ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1'} 模型目錄 (Diffusers 目錄或託管 ID ${
                    isTurboImage ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1'
                  })`
                : '主模型檔案 (GGUF 或託管模型 ID)'
            }
            value={form.model_path}
            placeholder={
              currentFamily === 'inkling-2-mini'
                ? 'D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\Inkling-2-Mini-UD-Q4_K_XL.gguf 或 inkling-2-mini'
                : currentFamily === 'qwen4-35b-a3b'
                ? 'D:\\Models\\GGUF\\Qwen4-35B-A3B-GGUF\\UD-Q4_K_XL\\Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'
                : currentFamily === 'deepseek-v4-flash'
                ? 'deepseek4 或 D:\\Models\\GGUF\\DeepSeek-V4-Flash-GGUF\\DeepSeek-V4-Flash-IQ2XXS.gguf'
                : currentFamily === 'qwen3.8-27b'
                ? 'qwen27-q4 / qwen27-q8 或 D:\\Models\\GGUF\\Qwen3.8-27B-GGUF\\Qwen3.8-27B-UD-Q4_K_XL.gguf'
                : currentFamily === 'qwen-image-2.1'
                ? 'D:\\Models\\Diffusers\\Qwen-Image-2.1 或 qwen-image-2.1'
                : currentFamily === 'qwen-image-2.1-turbo'
                ? 'D:\\Models\\Diffusers\\Qwen-Image-2.1-Turbo 或 qwen-image-2.1-turbo'
                : 'models\\Qwen3.8-Flash-Next-GGUF\\...'
            }
            exists={pathStatus.model_path}
            managedModelBadge={isManagedModelId(form.model_path) ? 'Gufo 託管模型 ID' : undefined}
            disabled={isRunning}
            onChange={(val) => updateField('model_path', val)}
            onBrowse={() => {
              if (isImageFamily && onBrowseFolder) {
                onBrowseFolder('model_path', '選擇 Qwen-Image-2.1 模型目錄 (Diffusers 目錄)');
              } else {
                onBrowse('model_path', '選擇主模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf']);
              }
            }}
            browseTitle={isImageFamily ? '瀏覽選擇 Diffusers 模型目錄' : '瀏覽選擇主模型 GGUF 檔案'}
          />

          {isImageFamily ? (
            <>
              <div className="form-group">
                <div className="form-label">
                  <span>LoRA 適配器清單 (--lora NAME=PATH，選填)</span>
                </div>
                <textarea
                  className="form-input"
                  rows={3}
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 12, resize: 'vertical' }}
                  placeholder={'每行註冊一筆 NAME=PATH，例如：\nvoxel=D:\\Models\\Loras\\Qwen-Image-2.1-Voxel-Style.safetensors'}
                  value={form.image_loras || ''}
                  disabled={isRunning}
                  onChange={(e) => updateField('image_loras', e.target.value)}
                />
                <div style={hintStyle}>
                  支援 Hugging Face / PEFT / DiffSynth / ComfyUI 格式之 Qwen-Image-2.1 LoRA safetensors（名稱限 1–64 字元 <code>A-Za-z0-9._-</code>）。
                </div>
              </div>

              <div className="form-group">
                <div className="form-label">
                  <span>預設套用 LoRA (--lora-default NAME:SCALE，選填)</span>
                </div>
                <input
                  type="text"
                  className="form-input"
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
                  placeholder="例如：voxel:0.8, fix:0.5（留空表示不預設套用）"
                  value={form.image_lora_defaults || ''}
                  disabled={isRunning}
                  onChange={(e) => updateField('image_lora_defaults', e.target.value)}
                />
                <div style={hintStyle}>
                  當生圖 API 請求未傳入 <code>loras</code> 欄位時，自動套用此清單。
                </div>
              </div>
            </>
          ) : (
          <PathField
            label="多模態視覺模型 (mmproj-*.gguf，選填)"
            value={form.vision_path}
            placeholder="留空表示僅使用純文字模式"
            exists={pathStatus.vision_path}
            optionalEmptyLabel="留空（純文字模式）"
            disabled={isRunning}
            onChange={(val) => updateField('vision_path', val)}
            onBrowse={() =>
              onBrowse('vision_path', '選擇多模態視覺模型 (mmproj *.gguf)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
            }
            browseTitle="瀏覽選擇視覺模型 GGUF 檔案"
          />
          )}

          {/* 投機解碼開關 / 路徑 (依模型類型精簡呈現) */}
          {currentFamily === 'qwen3.8-flash-next' && (
            <div className="form-group">
              <div className="form-label">
                <span>投機解碼模式 (--speculative)</span>
              </div>
              <select
                className="form-input"
                value={
                  form.speculative === 'mtp' || form.speculative === 'dflash2'
                    ? form.speculative
                    : 'off'
                }
                disabled={isRunning}
                onChange={(e) => updateField('speculative', e.target.value as SpeculativeMode)}
              >
                <option value="mtp">mtp (MTP 投機解碼，推薦)</option>
                <option value="dflash2">dflash2 (DFlash2 草稿模型，Gufo v0.40+)</option>
                <option value="off">off (關閉投機解碼)</option>
              </select>
              {form.speculative === 'mtp' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="MTP 投機解碼加速模型 (--mtp-model)"
                    value={form.mtp_path}
                    placeholder="models\\Qwen3.8-Flash-Next-GGUF\\mtp-*.gguf"
                    exists={pathStatus.mtp_path}
                    disabled={isRunning}
                    onChange={(val) => updateField('mtp_path', val)}
                    onBrowse={() =>
                      onBrowse('mtp_path', '選擇 MTP 投機解碼加速模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 MTP 模型 GGUF 檔案"
                  />
                </div>
              )}
              {form.speculative === 'dflash2' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DFlash2 投機解碼模型 (--dflash-model，託管 ID flash-next-q4 可留空)"
                    value={form.dflash_path || ''}
                    placeholder="留空直接使用託管模型內建 DFlash2；或選擇 Flash-Next-DFlash2.gguf"
                    exists={pathStatus.dflash_path}
                    optionalEmptyLabel={
                      isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DFlash2）' : '尚未指定檔案'
                    }
                    disabled={isRunning}
                    onChange={(val) => updateField('dflash_path', val)}
                    onBrowse={() =>
                      onBrowse('dflash_path', '選擇 DFlash2 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DFlash2 模型 GGUF 檔案"
                  />
                </div>
              )}
            </div>
          )}

          {currentFamily === 'inkling-2-mini' && (
            <div className="form-group">
              <div className="form-label">
                <span>投機解碼模式 (--speculative)</span>
              </div>
              <select
                className="form-input"
                value={
                  form.speculative === 'dflash2' || form.speculative === 'dspark'
                    ? form.speculative
                    : 'off'
                }
                disabled={isRunning}
                onChange={(e) => updateField('speculative', e.target.value as SpeculativeMode)}
              >
                <option value="dflash2">dflash2 (DFlash2 草稿模型，Gufo v0.40+ 推薦)</option>
                <option value="off">off (關閉投機解碼)</option>
                <option value="dspark">dspark (DSpark，僅 Gufo v0.37–v0.39 適用)</option>
              </select>
              {form.speculative === 'dflash2' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DFlash2 投機解碼模型 (--dflash-model，託管 ID inkling-2-mini 可留空)"
                    value={form.dflash_path || ''}
                    placeholder="留空直接使用託管模型內建 DFlash2；或選擇 Inkling-2-Mini-DFlash2.gguf"
                    exists={pathStatus.dflash_path}
                    optionalEmptyLabel={
                      isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DFlash2）' : '尚未指定檔案'
                    }
                    disabled={isRunning}
                    onChange={(val) => updateField('dflash_path', val)}
                    onBrowse={() =>
                      onBrowse('dflash_path', '選擇 DFlash2 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DFlash2 模型 GGUF 檔案"
                  />
                </div>
              )}
              {form.speculative === 'dspark' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DSpark 投機解碼模型 (--dspark-model)"
                    value={form.dspark_path || ''}
                    placeholder="D:\\Models\\GGUF\\Inkling-2-Mini-GGUF\\dspark-Inkling-2-Mini-Q8_0.gguf"
                    exists={pathStatus.dspark_path}
                    optionalEmptyLabel="尚未指定檔案"
                    disabled={isRunning}
                    onChange={(val) => updateField('dspark_path', val)}
                    onBrowse={() =>
                      onBrowse('dspark_path', '選擇 DSpark 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DSpark 模型 GGUF 檔案"
                  />
                </div>
              )}
            </div>
          )}

          {currentFamily === 'qwen3.8-27b' && (
            <div className="form-group">
              <label style={checkboxLabelStyle}>
                <input
                  type="checkbox"
                  checked={form.speculative === 'dflash2'}
                  disabled={isRunning}
                  onChange={(e) => updateField('speculative', e.target.checked ? 'dflash2' : 'off')}
                />
                <span>啟用 DFlash2 投機解碼加速（託管 ID qwen27-q4 / qwen27-q8 內建元件）</span>
              </label>
              {form.speculative === 'dflash2' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DFlash2 投機解碼模型 (--dflash-model，託管 ID 可留空)"
                    value={form.dflash_path || ''}
                    placeholder="留空直接使用託管模型內建 DFlash2；或選擇 Qwen3.8-27B-DFlash2.gguf"
                    exists={pathStatus.dflash_path}
                    optionalEmptyLabel={
                      isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DFlash2）' : '尚未指定檔案'
                    }
                    disabled={isRunning}
                    onChange={(val) => updateField('dflash_path', val)}
                    onBrowse={() =>
                      onBrowse('dflash_path', '選擇 DFlash2 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DFlash2 模型 GGUF 檔案"
                  />
                </div>
              )}
            </div>
          )}

          {currentFamily === 'deepseek-v4-flash' && (
            <div className="form-group">
              <label style={checkboxLabelStyle}>
                <input
                  type="checkbox"
                  checked={form.speculative === 'dspark'}
                  disabled={isRunning}
                  onChange={(e) => updateField('speculative', e.target.checked ? 'dspark' : 'off')}
                />
                <span>啟用 DSpark 投機解碼加速（託管 ID deepseek4 內建支援元件）</span>
              </label>
              {form.speculative === 'dspark' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DSpark 投機解碼模型 (--dspark-model，託管 ID deepseek4 可留空)"
                    value={form.dspark_path || ''}
                    placeholder="留空直接使用託管模型內建 DSpark；或選擇 deepseek-v4-dspark.gguf"
                    exists={pathStatus.dspark_path}
                    optionalEmptyLabel={
                      isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DSpark）' : '尚未指定檔案'
                    }
                    disabled={isRunning}
                    onChange={(val) => updateField('dspark_path', val)}
                    onBrowse={() =>
                      onBrowse('dspark_path', '選擇 DSpark 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DSpark 模型 GGUF 檔案"
                  />
                </div>
              )}
            </div>
          )}

          {currentFamily === 'qwen4-35b-a3b' && (
            <div className="form-group">
              <div className="form-label">
                <span>投機解碼模式 (--speculative)</span>
              </div>
              <select
                className="form-input"
                value={
                  form.speculative === 'mtp' || form.speculative === 'dflash2'
                    ? form.speculative
                    : 'off'
                }
                disabled={isRunning}
                onChange={(e) => updateField('speculative', e.target.value as SpeculativeMode)}
              >
                <option value="mtp">mtp (MTP 投機解碼：內建或外掛 --mtp-model，推薦)</option>
                <option value="dflash2">dflash2 (DFlash2 草稿模型，Gufo v0.40+)</option>
                <option value="off">off (關閉投機解碼)</option>
              </select>
              {form.speculative === 'mtp' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="外掛 MTP 投機解碼模型 (--mtp-model，選填)"
                    value={form.mtp_path}
                    placeholder="留空直接使用權重內建 MTP head；或選擇 mtp-Qwen4-35B-A3B-Q8_0.gguf"
                    exists={pathStatus.mtp_path}
                    optionalEmptyLabel="留空（使用內建 MTP head）"
                    disabled={isRunning}
                    onChange={(val) => updateField('mtp_path', val)}
                    onBrowse={() =>
                      onBrowse('mtp_path', '選擇 MTP 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 MTP 模型 GGUF 檔案"
                  />
                </div>
              )}
              {form.speculative === 'dflash2' && (
                <div style={{ marginTop: 8 }}>
                  <PathField
                    label="DFlash2 投機解碼模型 (--dflash-model，託管 ID qwen4-35b-a3b-q4 可留空)"
                    value={form.dflash_path || ''}
                    placeholder="留空直接使用託管模型內建 DFlash2；或選擇 Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf"
                    exists={pathStatus.dflash_path}
                    optionalEmptyLabel={
                      isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DFlash2）' : '尚未指定檔案'
                    }
                    disabled={isRunning}
                    onChange={(val) => updateField('dflash_path', val)}
                    onBrowse={() =>
                      onBrowse('dflash_path', '選擇 DFlash2 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                    }
                    browseTitle="瀏覽選擇 DFlash2 模型 GGUF 檔案"
                  />
                </div>
              )}
            </div>
          )}

          {currentFamily === 'custom' && (
            <>
              <div className="form-group">
                <div className="form-label">
                  <span>投機解碼模式 (--speculative)</span>
                </div>
                <select
                  className="form-input"
                  value={
                    form.speculative === 'dspark'
                      ? 'dspark'
                      : form.speculative === 'dflash2'
                      ? 'dflash2'
                      : form.speculative === 'mtp'
                      ? 'mtp'
                      : 'off'
                  }
                  disabled={isRunning}
                  onChange={(e) => updateField('speculative', e.target.value as SpeculativeMode)}
                >
                  <option value="off">off (關閉投機解碼)</option>
                  <option value="mtp">mtp (MTP 草稿模型)</option>
                  <option value="dflash2">dflash2 (DFlash2 草稿模型)</option>
                  <option value="dspark">dspark (DSpark 草稿模型)</option>
                </select>
              </div>

              {form.speculative === 'mtp' && (
                <PathField
                  label="MTP 投機解碼模型 (--mtp-model)"
                  value={form.mtp_path}
                  placeholder="選擇 mtp-*.gguf"
                  exists={pathStatus.mtp_path}
                  disabled={isRunning}
                  onChange={(val) => updateField('mtp_path', val)}
                  onBrowse={() =>
                    onBrowse('mtp_path', '選擇 MTP 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                  }
                  browseTitle="瀏覽選擇 MTP 模型"
                />
              )}

              {form.speculative === 'dflash2' && (
                <PathField
                  label="DFlash2 投機解碼模型 (--dflash-model)"
                  value={form.dflash_path || ''}
                  placeholder="選擇 dflash2-*.gguf（託管模型可留空）"
                  exists={pathStatus.dflash_path}
                  optionalEmptyLabel={
                    isManagedModelId(form.model_path) ? '留空（使用託管模型內建 DFlash2）' : '尚未指定檔案'
                  }
                  disabled={isRunning}
                  onChange={(val) => updateField('dflash_path', val)}
                  onBrowse={() =>
                    onBrowse('dflash_path', '選擇 DFlash2 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                  }
                  browseTitle="瀏覽選擇 DFlash2 模型"
                />
              )}

              {form.speculative === 'dspark' && (
                <PathField
                  label="DSpark 投機解碼模型 (--dspark-model)"
                  value={form.dspark_path || ''}
                  placeholder="選擇 dspark-*.gguf"
                  exists={pathStatus.dspark_path}
                  optionalEmptyLabel="尚未指定檔案"
                  disabled={isRunning}
                  onChange={(val) => updateField('dspark_path', val)}
                  onBrowse={() =>
                    onBrowse('dspark_path', '選擇 DSpark 投機解碼模型 (GGUF)', 'GGUF 模型檔 (*.gguf)', ['gguf'])
                  }
                  browseTitle="瀏覽選擇 DSpark 模型"
                />
              )}
            </>
          )}
        </div>

        {/* 模型推論參數網格 */}
        <div className="form-grid">
          <div className="form-group">
            <div className="form-label">
              <span>模型服務識別名稱 (Served Model Name)</span>
            </div>
            <input
              type="text"
              className="form-input"
              value={form.served_model_name}
              disabled={isRunning}
              onChange={(e) => updateField('served_model_name', e.target.value)}
            />
            {isImageFamily && (
              <div style={hintStyle}>
                對應生圖 API 的 <code>model</code> 欄位（建議為 <code>Qwen-Image-2.1</code> 或 <code>Qwen-Image-2.1-Turbo</code>）。
              </div>
            )}
          </div>

          {!isImageFamily && (
          <>
          <div className="form-group">
            <div className="form-label">
              <span>上下文視窗長度 (Context Tokens)</span>
            </div>
            <select
              className="form-input"
              value={form.context}
              disabled={isRunning}
              onChange={(e) => updateField('context', parseInt(e.target.value, 10))}
            >
              {contextOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
              {!contextOptions.some((o) => o.value === form.context) && (
                <option value={form.context}>{form.context.toLocaleString()} (自訂)</option>
              )}
            </select>
            {currentFamily === 'qwen3.8-flash-next' && form.context > 262144 && (
              <div style={hintStyle}>超過 256K 時會自動附加 <code>--enable-yarn</code>。</div>
            )}
            {currentFamily === 'inkling-2-mini' && (
              <div style={hintStyle}>Inkling-2-Mini 原生支援最高 1M，無須開啟 YaRN。</div>
            )}
            {currentFamily === 'qwen4-35b-a3b' && (
              <div style={hintStyle}>Qwen4-35B-A3B 原生支援最高 1M 上下文（按需映射），無須開啟 YaRN。</div>
            )}
          </div>

          {currentFamily === 'custom' && (
            <div className="form-group">
              <div className="form-label">
                <span>YaRN 位置編碼擴展 (--enable-yarn)</span>
              </div>
              <select
                className="form-input"
                value={form.yarn_mode || 'auto'}
                disabled={isRunning}
                onChange={(e) => updateField('yarn_mode', e.target.value as YarnMode)}
              >
                <option value="auto">auto (超過 256K 自動附加)</option>
                <option value="off">off (強制關閉)</option>
                <option value="on">on (強制開啟)</option>
              </select>
            </div>
          )}

          <div className="form-group">
            <div className="form-label">
              <span>GPU 並發會話數 (Sessions)</span>
            </div>
            <select
              className="form-input"
              value={form.sessions}
              disabled={isRunning}
              onChange={(e) => updateField('sessions', parseInt(e.target.value, 10))}
            >
              <option value={1}>1 (單會話，顯存最省)</option>
              <option value={2}>2 (雙路並發，推薦)</option>
              <option value={4}>4 (多路並發)</option>
            </select>
            <div style={hintStyle}>
              目前 context × sessions = {(form.context * form.sessions).toLocaleString()} tokens
            </div>
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>預設思考鏈狀態 (Think Mode)</span>
            </div>
            <select
              className="form-input"
              value={form.think}
              disabled={isRunning}
              onChange={(e) =>
                updateField('think', e.target.value as 'off' | 'on' | 'auto')
              }
            >
              <option value="off">off (最低思考／關閉思考)</option>
              <option value="on">on (開啟深度推導思考)</option>
              <option value="auto">auto (自動遵循模型預設)</option>
            </select>
            {currentFamily === 'inkling-2-mini' && (
              <div style={hintStyle}>
                Inkling 2 Mini 無法完全關閉思考，<code>off</code> 對應最低等級 0（仍可能輸出簡短思考過程）；預設 <code>auto</code> 等同 <code>high</code>。
              </div>
            )}
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>推理深度 (--reasoning-effort)</span>
            </div>
            <select
              className="form-input"
              value={form.reasoning_effort || 'auto'}
              disabled={isRunning || form.think === 'off'}
              onChange={(e) =>
                updateField('reasoning_effort', e.target.value as ServerReasoningEffort)
              }
            >
              <option value="auto">auto (跟隨模型預設)</option>
              <option value="minimal">minimal (等級 0.1)</option>
              <option value="low">low (等級 0.2)</option>
              <option value="medium">medium (等級 0.7)</option>
              <option value="high">high (等級 0.9，Inkling 預設)</option>
              <option value="xhigh">xhigh (等級 0.99)</option>
              <option value="max">max (最高深度)</option>
            </select>
            <div style={hintStyle}>
              {form.think === 'off'
                ? '官方 Gufo 規定 --think 為 off 時不可同時指定 --reasoning-effort。'
                : currentFamily === 'qwen4-35b-a3b'
                ? 'Qwen4 支援 low / high（預設）/ xhigh；minimal 會對應至 low、medium 對應至 high、max 對應至 xhigh。'
                : '對應官方 --reasoning-effort；Inkling 2 Mini 與 Qwen4 預設為 high。'}
            </div>
          </div>

          {(currentFamily === 'inkling-2-mini' ||
            currentFamily === 'qwen4-35b-a3b' ||
            currentFamily === 'deepseek-v4-flash' ||
            currentFamily === 'qwen3.8-27b' ||
            currentFamily === 'custom') && (
            <div className="form-group">
              <div className="form-label">
                <span>思考 Token 上限 (--reasoning-budget)</span>
              </div>
              <input
                type="number"
                className="form-input"
                min={-1}
                step={256}
                value={form.reasoning_budget ?? -1}
                disabled={isRunning}
                onChange={(e) => updateField('reasoning_budget', clampInt(e.target.value, -1))}
              />
              <div style={hintStyle}>
                <code>-1</code> = 不限制、<code>0</code> = 禁用思考預算、正整數 = 超過即強制結束思考。
              </div>
            </div>
          )}

          <div className="form-group">
            <div className="form-label">
              <span>預設採樣溫度 (Temperature)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={0}
              max={2}
              step={0.05}
              value={form.temperature}
              disabled={isRunning}
              onChange={(e) => updateField('temperature', clampNumber(e.target.value, 0, 2, 0))}
            />
            {currentFamily === 'inkling-2-mini' && (
              <div style={hintStyle}>
                Inkling 2 Mini 官方預設為 <code>1.0</code>（<code>0</code> 為確定性貪婪解碼）。
              </div>
            )}
            {currentFamily === 'qwen4-35b-a3b' && (
              <div style={hintStyle}>
                Qwen4 推薦 <code>0.7</code>（思考／一般對話平衡）或 <code>0</code>（貪婪解碼）。
              </div>
            )}
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>預設最大生成 Tokens (--max-tokens)</span>
            </div>
            <input
              type="number"
              className="form-input"
              min={0}
              step={1024}
              value={form.max_tokens}
              disabled={isRunning}
              onChange={(e) => updateField('max_tokens', clampInt(e.target.value, 0))}
            />
            <div style={hintStyle}>
              {currentFamily === 'inkling-2-mini'
                ? '建議保留生成上限（如 16384），避免深度思考耗盡上限；0 = 不限制。'
                : '請求未帶 max_tokens 時的上限；0 = 交給 Gufo 預設。'}
            </div>
          </div>
          </>
          )}
        </div>

        {/* 折疊式進階參數與啟動指令預覽 */}
        <div style={{ marginTop: 18 }}>
          <button
            type="button"
            className="model-advanced-toggle"
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Settings2 size={14} color="var(--text-secondary)" />
              <span>進階參數與啟動指令預覽</span>
            </span>
            {showAdvanced ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>

          {showAdvanced && (
            <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
              {!isImageFamily && (
                <div className="form-group">
                  <div className="form-label">
                    <span>保留歷史思考內容 (--preserve-thinking)</span>
                  </div>
                  <select
                    className="form-input"
                    value={form.preserve_thinking || 'auto'}
                    disabled={isRunning}
                    onChange={(e) =>
                      updateField('preserve_thinking', e.target.value as PreserveThinkingMode)
                    }
                  >
                    <option value="auto">auto (依模型預設)</option>
                    <option value="on">on (多輪保留先前的思考過程)</option>
                    <option value="off">off (僅保留最終回覆以節省 Context)</option>
                  </select>
                </div>
              )}

              <div className="form-group">
                <div className="form-label">
                  <span>額外 CLI 啟動參數 (Extra Arguments，選填)</span>
                </div>
                <input
                  type="text"
                  className="form-input"
                  placeholder="例如: --cache-ram-bytes 17179869184 --log-progress"
                  value={form.extra_args || ''}
                  disabled={isRunning}
                  onChange={(e) => updateField('extra_args', e.target.value)}
                />
                <div style={hintStyle}>直接附加於啟動指令尾端，適合傳遞快取上限或實驗性旗標。</div>
              </div>

              <div className="form-group">
                <div className="form-label">
                  <span>啟動指令預覽 (Command Preview)</span>
                </div>
                <div className="cli-preview-box">{buildCliPreview(form)}</div>
              </div>
            </div>
          )}
        </div>

        {/* 底部按鈕區 */}
        <div style={{ marginTop: 22, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <button className="btn btn-secondary" onClick={onResetDefaults} disabled={isRunning}>
            <RotateCcw size={14} />
            <span>還原預設配置</span>
          </button>
        </div>
      </div>

      <SettingsActionBar>
        <button className="btn btn-primary" onClick={handleSaveModel} disabled={isRunning}>
          <Save size={14} />
          <span>{savedSuccess ? '已儲存！' : '儲存模型配置'}</span>
        </button>
      </SettingsActionBar>
    </>
  );
};
