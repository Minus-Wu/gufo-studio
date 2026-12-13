import { useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Save,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  Cpu,
  Shield,
  Eye,
  EyeOff,
  Sparkles,
  FolderOpen,
  SlidersHorizontal,
  Info,
  Check,
  Laptop,
  Terminal,
  Code,
  Zap,
  Lock,
  Globe,
  RefreshCw,
  Layers,
  Image as ImageIcon,
  ArrowUpDown,
} from 'lucide-react';
import {
  GufoBinaryInfo,
  GufoServerConfig,
  ImageServerConfig,
  ImageServerStatus,
  RagConfig,
  RerankServerConfig,
  RerankServerStatus,
  ServerStatus,
  WebSearchConfig,
} from '../types';
import { ModelConfigView } from './ModelConfigView';
import { ImageEngineConfigView } from './ImageEngineConfigView';
import { RerankEngineConfigView } from './RerankEngineConfigView';
import { WebSearchSettingsView } from './WebSearchSettingsView';
import { CopyButton } from './CopyButton';
import { isImageModelFamily } from '../utils/imageModels';
import { clampInt, clampNumber } from '../utils/modelHelpers';
import { useToast } from './ToastProvider';

export type ConfigSubTab =
  | 'model'
  | 'image_engine'
  | 'rerank_engine'
  | 'server'
  | 'web_search'
  | 'preferences'
  | 'api_guide';

interface ConfigViewProps {
  config: GufoServerConfig;
  status: ServerStatus;
  imageStatus: ImageServerStatus;
  rerankStatus: RerankServerStatus;
  isImageStarting: boolean;
  isRerankStarting: boolean;
  onStartImageServer: (overrideCfg?: ImageServerConfig) => void;
  onStopImageServer: () => void;
  onStartRerankServer: (overrideCfg?: RerankServerConfig) => void;
  onStopRerankServer: () => void;
  onSaveConfig: (newConfig: GufoServerConfig) => void;
  onResetDefaults: () => void;
  isRunning: boolean;
  isImageRunning: boolean;
  isRerankRunning: boolean;
  ragConfig: RagConfig;
  onSaveRagConfig: (cfg: RagConfig) => Promise<void>;
  webSearchConfig: WebSearchConfig;
  onSaveWebSearchConfig: (cfg: WebSearchConfig) => Promise<void>;
  activeSubTab?: ConfigSubTab;
  onSubTabChange?: (tab: ConfigSubTab) => void;
}

const GIB = 1024 ** 3;
const round2 = (n: number) => Math.round(n * 100) / 100;

const hintStyle: React.CSSProperties = { fontSize: 11.5, color: '#64748b', marginTop: 2 };
const checkboxLabelStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  fontSize: 13,
  cursor: 'pointer',
};

export const ConfigView: React.FC<ConfigViewProps> = ({
  config: initialConfig,
  status,
  imageStatus,
  rerankStatus,
  isImageStarting,
  isRerankStarting,
  onStartImageServer,
  onStopImageServer,
  onStartRerankServer,
  onStopRerankServer,
  onSaveConfig,
  onResetDefaults,
  isRunning,
  isImageRunning,
  isRerankRunning,
  ragConfig,
  onSaveRagConfig,
  webSearchConfig,
  onSaveWebSearchConfig,
  activeSubTab,
  onSubTabChange,
}) => {
  const toast = useToast();
  const [internalSubTab, setInternalSubTab] = useState<ConfigSubTab>('model');
  const subTab = activeSubTab ?? internalSubTab;
  const setSubTab = (tab: ConfigSubTab) => {
    setInternalSubTab(tab);
    onSubTabChange?.(tab);
  };
  const [form, setForm] = useState<GufoServerConfig>(initialConfig);
  const [pathStatus, setPathStatus] = useState<{ [key: string]: boolean }>({});
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [prefSaved, setPrefSaved] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [certRegenMsg, setCertRegenMsg] = useState<string | null>(null);
  const [gufoInfo, setGufoInfo] = useState<GufoBinaryInfo | null>(null);
  const [gufoInfoLoading, setGufoInfoLoading] = useState(false);

  const refreshGufoInfo = async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setGufoInfo(null);
      return;
    }
    setGufoInfoLoading(true);
    try {
      const info = await invoke<GufoBinaryInfo>('inspect_gufo_binary', { gufoPath: trimmed });
      setGufoInfo(info);
    } catch {
      setGufoInfo(null);
    } finally {
      setGufoInfoLoading(false);
    }
  };

  const handleRegenerateCert = async () => {
    try {
      const certPath = await invoke<string>('regenerate_https_cert', {
        host: form.host,
        httpsSans: form.https_sans,
      });
      setCertRegenMsg(`已重新產生自簽憑證：${certPath}`);
      setTimeout(() => setCertRegenMsg(null), 5000);
    } catch (err) {
      toast.error(`重新產生憑證失敗：${err}`);
    }
  };

  const generateApiKey = () => {
    const randomHex = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    handleChange('api_key', `sk-gufo-${randomHex}`);
  };

  const handleBrowse = async (
    field: keyof GufoServerConfig,
    title: string,
    filterName: string,
    extensions: string[]
  ) => {
    try {
      const selected = await invoke<string | null>('select_file', {
        title,
        filterName,
        extensions,
        defaultPath: (form[field] as string) || undefined,
      });
      if (selected) {
        handleChange(field, selected);
      }
    } catch (err) {
      console.error('選擇檔案失敗:', err);
    }
  };

  const handleBrowseFolder = async (field: keyof GufoServerConfig, title: string) => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title,
        defaultPath: (form[field] as string) || undefined,
      });
      if (selected) {
        handleChange(field, selected);
      }
    } catch (err) {
      console.error('選擇資料夾失敗:', err);
    }
  };

  useEffect(() => {
    setForm(initialConfig);
  }, [initialConfig]);

  // 檢查路徑是否存在
  useEffect(() => {
    const checkPaths = async () => {
      const results: { [key: string]: boolean } = {};
      const pathsToCheck = [
        { key: 'gufo_path', path: form.gufo_path },
        { key: 'model_path', path: form.model_path },
        { key: 'mtp_path', path: form.mtp_path },
        { key: 'dspark_path', path: form.dspark_path },
        { key: 'vision_path', path: form.vision_path },
        { key: 'image_model_path', path: form.image_server?.model_path },
        { key: 'rerank_model_path', path: form.rerank_server?.model_path },
      ];

      for (const item of pathsToCheck) {
        if (item.path) {
          try {
            results[item.key] = await invoke<boolean>('check_path_exists', { path: item.path });
          } catch {
            results[item.key] = false;
          }
        } else {
          results[item.key] = false;
        }
      }
      setPathStatus(results);
    };

    checkPaths();
  }, [
    form.gufo_path,
    form.model_path,
    form.mtp_path,
    form.dspark_path,
    form.vision_path,
    form.image_server?.model_path,
    form.rerank_server?.model_path,
  ]);

  useEffect(() => {
    if (pathStatus.gufo_path) {
      refreshGufoInfo(form.gufo_path);
    } else {
      setGufoInfo(null);
    }
  }, [form.gufo_path, pathStatus.gufo_path]);

  const handleChange = (field: keyof GufoServerConfig, value: any) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  // 系統偏好設定切換時立即自動儲存 (不受伺服器運行狀態限制)
  const handlePreferenceChange = (field: 'auto_open_gui' | 'auto_start_server', value: boolean) => {
    const updated = { ...form, [field]: value };
    setForm(updated);
    onSaveConfig(updated);
    setPrefSaved(true);
    setTimeout(() => setPrefSaved(false), 2000);
  };

  const handleSave = (overrideConfig?: GufoServerConfig) => {
    onSaveConfig(overrideConfig ?? form);
    setSavedSuccess(true);
    setTimeout(() => setSavedSuccess(false), 2500);
  };

  return (
    <div className="config-container">
      {/* 頂部次導覽分頁：模型配置 vs 伺服器與網路 vs WebSearch vs 系統偏好 vs API 指南 */}
      <div className="config-nav">
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'model' ? 'active' : ''}`}
          onClick={() => setSubTab('model')}
        >
          <Layers size={15} />
          <span>主模型配置 (LLM)</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'image_engine' ? 'active' : ''}`}
          onClick={() => setSubTab('image_engine')}
        >
          <ImageIcon size={15} />
          <span>生圖副引擎 (Image)</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'rerank_engine' ? 'active' : ''}`}
          onClick={() => setSubTab('rerank_engine')}
        >
          <ArrowUpDown size={15} />
          <span>重排副引擎 (Rerank)</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'server' ? 'active' : ''}`}
          onClick={() => setSubTab('server')}
        >
          <Cpu size={15} />
          <span>伺服器與網路 (Server)</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'web_search' ? 'active' : ''}`}
          onClick={() => setSubTab('web_search')}
        >
          <Globe size={15} />
          <span>網路搜尋 (WebSearch)</span>
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'preferences' ? 'active' : ''}`}
          onClick={() => setSubTab('preferences')}
        >
          <SlidersHorizontal size={15} />
          <span>系統偏好 (Preferences)</span>
          {prefSaved && (
            <span
              style={{
                fontSize: 11,
                color: '#10b981',
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                marginLeft: 4,
              }}
            >
              <Check size={12} /> 已即時保存
            </span>
          )}
        </button>
        <button
          type="button"
          className={`config-nav-btn ${subTab === 'api_guide' ? 'active' : ''}`}
          onClick={() => setSubTab('api_guide')}
        >
          <Terminal size={15} />
          <span>API 指南 (API &amp; Metrics)</span>
        </button>
      </div>

      {/* 分頁一：模型配置 (Model) */}
      {subTab === 'model' && (
        <>
          {isRunning && (
            <div className="server-running-banner">
              <Info size={16} />
              <span>
                伺服器目前正在運行中 (Port {form.port})。若需切換模型或調整模型參數，請先點擊右上角「停止伺服器」。
              </span>
            </div>
          )}
          <ModelConfigView
            form={form}
            onChangeForm={setForm}
            onSaveConfig={onSaveConfig}
            onResetDefaults={onResetDefaults}
            isRunning={isRunning}
            pathStatus={pathStatus}
            onBrowse={handleBrowse}
            onBrowseFolder={handleBrowseFolder}
            savedSuccess={savedSuccess}
            onSave={handleSave}
            gufoInfo={gufoInfo}
            gufoInfoLoading={gufoInfoLoading}
            onRefreshGufoInfo={() => refreshGufoInfo(form.gufo_path)}
          />
        </>
      )}

      {/* 分頁一點五：獨立生圖副引擎配置 (Image Sidecar) */}
      {subTab === 'image_engine' && (
        <ImageEngineConfigView
          form={form}
          imageStatus={imageStatus}
          isImageRunning={isImageRunning}
          isImageStarting={isImageStarting}
          modelPathExists={!!pathStatus.image_model_path}
          gufoInfo={gufoInfo}
          gufoInfoLoading={gufoInfoLoading}
          onRefreshGufoInfo={() => refreshGufoInfo(form.gufo_path)}
          onUpdateImageServer={(nextImg) => setForm((prev) => ({ ...prev, image_server: nextImg }))}
          onSaveConfig={onSaveConfig}
          onStartImageServer={onStartImageServer}
          onStopImageServer={onStopImageServer}
          savedSuccess={savedSuccess}
          onSave={handleSave}
        />
      )}

      {/* 分頁一點六：獨立重排副引擎配置 (Rerank Sidecar · Qwen3-Reranker-0.6B) */}
      {subTab === 'rerank_engine' && (
        <RerankEngineConfigView
          form={form}
          rerankStatus={rerankStatus}
          isRerankRunning={isRerankRunning}
          isRerankStarting={isRerankStarting}
          modelPathExists={!!pathStatus.rerank_model_path}
          gufoInfo={gufoInfo}
          gufoInfoLoading={gufoInfoLoading}
          onRefreshGufoInfo={() => refreshGufoInfo(form.gufo_path)}
          onUpdateRerankServer={(nextRr) => setForm((prev) => ({ ...prev, rerank_server: nextRr }))}
          onSaveConfig={onSaveConfig}
          onStartRerankServer={onStartRerankServer}
          onStopRerankServer={onStopRerankServer}
          savedSuccess={savedSuccess}
          onSave={handleSave}
          ragConfig={ragConfig}
          onApplyToRag={async (rrCfg) => {
            await onSaveRagConfig({
              ...ragConfig,
              rerank_enabled: true,
              rerank_endpoint: `http://127.0.0.1:${rrCfg.port || 12226}/v1`,
              rerank_model: rrCfg.served_model_name || 'Qwen3-Reranker-0.6B',
            });
          }}
        />
      )}

      {/* 分頁二：伺服器與網路設定 (Server) */}
      {subTab === 'server' && (
        <>
          {isRunning && (
            <div className="server-running-banner">
              <Info size={16} />
              <span>
                伺服器目前正在運行中 (Port {form.port})。若需變更推論引擎路徑或網路安全設定，請先點擊右上角「停止伺服器」。
              </span>
            </div>
          )}

          {/* 推論引擎執行檔路徑卡片 */}
          <div className="config-card">
            <div className="card-title">
              <HardDrive size={18} color="#06b6d4" />
              <span>Gufo 推論引擎執行檔路徑</span>
            </div>
            <div className="card-subtitle">
              指定本機 `gufo.exe` 執行檔位置（所有模型皆共用同一推論引擎主程式）。
            </div>

            <div className="form-grid single-col">
              {/* Gufo 主程式路徑 */}
              <div className="form-group">
                <div className="form-label">
                  <span>Gufo 執行檔路徑 (gufo.exe)</span>
                  {pathStatus.gufo_path ? (
                    <span style={{ color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <CheckCircle2 size={13} /> 檔案存在
                    </span>
                  ) : (
                    <span style={{ color: '#f43f5e', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <AlertCircle size={13} /> 檔案不存在
                    </span>
                  )}
                </div>
                <div className="path-input-group">
                  <input
                    type="text"
                    className="form-input"
                    value={form.gufo_path}
                    placeholder="工作目錄相對路徑或絕對路徑，例如: build\release\gufo.exe 或 gufo.exe"
                    disabled={isRunning}
                    onChange={(e) => handleChange('gufo_path', e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() =>
                      handleBrowse(
                        'gufo_path',
                        '選擇 Gufo 執行檔 (gufo.exe)',
                        'Gufo 執行檔 (*.exe)',
                        ['exe']
                      )
                    }
                    title="瀏覽選擇執行檔"
                  >
                    <FolderOpen size={14} />
                    <span>瀏覽...</span>
                  </button>
                </div>
                {pathStatus.gufo_path && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      marginTop: 6,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12,
                        color:
                          gufoInfo?.supports_qwen4 ||
                          gufoInfo?.supports_inkling2 ||
                          gufoInfo?.supports_qwen_image ||
                          gufoInfo?.supports_qwen3_reranker
                            ? '#34d399'
                            : '#fbbf24',
                      }}
                    >
                      {gufoInfoLoading
                        ? '正在偵測 Gufo 引擎版本與擴充能力...'
                        : gufoInfo
                        ? `偵測到 Gufo ${gufoInfo.version ? `v${gufoInfo.version}` : '未知版本'} · ${
                            gufoInfo.supports_inkling2
                              ? '已內建 inkling2'
                              : '尚未內建 inkling2（Inkling 2 Mini 需官方 v0.37.0+）'
                          } · ${
                            gufoInfo.supports_qwen4
                              ? '已內建 qwen4_35b_a3b 引擎'
                              : '尚未內建 qwen4_35b_a3b（Qwen4 需 v0.40.0+）'
                          } · ${
                            gufoInfo.supports_qwen_image
                              ? '已內建 qwen_image_21 引擎'
                              : '尚未內建 qwen_image_21（生圖需 v0.40.0+）'
                          } · ${
                            gufoInfo.supports_qwen3_reranker
                              ? '已內建 qwen3_reranker 引擎'
                              : '尚未內建 qwen3_reranker（重排需 v0.39.0+）'
                          }`
                        : '無法讀取 gufo --version 輸出'}
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ fontSize: 11.5, padding: '4px 10px' }}
                      disabled={gufoInfoLoading}
                      onClick={() => refreshGufoInfo(form.gufo_path)}
                    >
                      <RefreshCw size={12} />
                      <span>重新偵測版本</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 伺服器網路、磁碟快取與安全連線卡片 */}
          <div className="config-card">
            <div className="card-title">
              <Cpu size={18} color="#8b5cf6" />
              <span>網路綁定、快取與安全連線 (Server &amp; Security)</span>
            </div>
            <div className="card-subtitle">
              管理 OpenAI API 監聽位址與埠號、磁碟 KV 快取、API Key 驗證與內建 HTTPS 代理。
            </div>

            <div className="form-grid">
              {/* 監聽位址 (Bind Host) */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} color="#06b6d4" />
                    <span>監聽網路位址 (Bind Host)</span>
                  </span>
                  <span style={{ fontSize: 11, color: '#94a3b8' }}>
                    {form.host === '0.0.0.0' || form.host === '::' || !form.host.trim()
                      ? '監聽所有 IP（允許區域網路與本機連線）'
                      : form.host === '127.0.0.1' || form.host === '::1'
                      ? '僅限本機連線'
                      : `指定綁定 ${form.host}`}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1 }}
                    value={form.host}
                    placeholder="0.0.0.0 或 127.0.0.1"
                    disabled={isRunning}
                    onChange={(e) => handleChange('host', e.target.value)}
                  />
                  <button
                    type="button"
                    className={`btn ${form.host === '0.0.0.0' ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() => handleChange('host', '0.0.0.0')}
                    title="監聽所有 IPv4 網路介面"
                  >
                    0.0.0.0 (所有 IP)
                  </button>
                  <button
                    type="button"
                    className={`btn ${form.host === '127.0.0.1' ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ flexShrink: 0, padding: '7px 12px' }}
                    disabled={isRunning}
                    onClick={() => handleChange('host', '127.0.0.1')}
                    title="僅允許本機連線"
                  >
                    127.0.0.1 (僅本機)
                  </button>
                </div>
                <div style={hintStyle}>
                  預設為 <code>0.0.0.0</code> 以監聽所有本機與區域網路 IP（需注意 Windows 防火牆放行，對外建議設定下方 API Key）。
                </div>
              </div>

              {/* OpenAI API Port */}
              <div className="form-group">
                <div className="form-label">
                  <span>OpenAI API HTTP 埠號 (Port)</span>
                </div>
                <input
                  type="number"
                  className="form-input"
                  value={form.port}
                  disabled={isRunning}
                  onChange={(e) => handleChange('port', clampInt(e.target.value, 1, 65535))}
                />
              </div>

              {/* 磁碟 Prompt 快取 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span>磁碟 Prompt 快取 (--cache-disk)</span>
                </div>
                <label style={checkboxLabelStyle}>
                  <input
                    type="checkbox"
                    checked={form.cache_disk}
                    disabled={isRunning}
                    onChange={(e) => handleChange('cache_disk', e.target.checked)}
                  />
                  <span>將 prompt KV 快取寫入磁碟，重啟後或長 system prompt 可跳過重新 prefill</span>
                </label>
                {form.cache_disk && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <input
                      type="text"
                      className="form-input"
                      style={{ flex: 2 }}
                      placeholder="快取目錄 (相對路徑以 Gufo Studio 執行目錄為準)"
                      value={form.cache_disk_dir}
                      disabled={isRunning}
                      onChange={(e) => handleChange('cache_disk_dir', e.target.value)}
                    />
                    <input
                      type="number"
                      className="form-input"
                      style={{ flex: 1 }}
                      min={0}
                      step={1}
                      title="容量上限 (GiB)，0 = Gufo 預設"
                      placeholder="容量上限 GiB (0 = 預設)"
                      value={form.cache_disk_bytes ? round2(form.cache_disk_bytes / GIB) : 0}
                      disabled={isRunning}
                      onChange={(e) =>
                        handleChange('cache_disk_bytes', Math.round(clampNumber(e.target.value, 0, 4096, 0) * GIB))
                      }
                    />
                  </div>
                )}
              </div>

              {/* API Key 安全保護 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Shield size={14} color="#10b981" />
                    <span>API Key 金鑰保護 (Authorization Bearer Token)</span>
                  </span>
                  <span style={{ fontSize: 11, color: '#94a3b8' }}>
                    {form.api_key ? '已啟用金鑰驗證' : '留空表示無金鑰限制'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <div style={{ position: 'relative', flex: 1 }}>
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      className="form-input"
                      style={{ width: '100%', paddingRight: 36 }}
                      placeholder="可選，例如 sk-gufo-xxx (留空表示不限制存取)"
                      value={form.api_key || ''}
                      disabled={isRunning}
                      onChange={(e) => handleChange('api_key', e.target.value)}
                    />
                    <button
                      type="button"
                      style={{
                        position: 'absolute',
                        right: 8,
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'transparent',
                        border: 'none',
                        color: '#94a3b8',
                        cursor: 'pointer',
                      }}
                      onClick={() => setShowApiKey(!showApiKey)}
                      title={showApiKey ? '隱藏金鑰' : '顯示金鑰'}
                    >
                      {showApiKey ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={isRunning}
                    onClick={generateApiKey}
                    title="隨機生成高強度金鑰"
                  >
                    <Sparkles size={13} color="#06b6d4" />
                    <span>隨機生成</span>
                  </button>
                  {form.api_key && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={isRunning}
                      onClick={() => handleChange('api_key', '')}
                      title="清除金鑰"
                    >
                      <span>清除</span>
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 2 }}>
                  官方 <code>gufo-org/gufo</code> 已移除原生的 <code>--api-key</code> 參數，改由前置反向代理負責認證。設定 API Key 後，Gufo Studio 內建的 <strong>HTTPS (TLS) 反向代理</strong>（Port <code>{form.https_port}</code>）會強制驗證 <code>Authorization: Bearer &lt;KEY&gt;</code> 標頭。
                  {form.api_key &&
                    form.https_enabled &&
                    (!form.host?.trim() ||
                      form.host.trim() === '0.0.0.0' ||
                      form.host.trim() === '::' ||
                      form.host.trim() === '[::]') && (
                      <span style={{ color: '#34d399', display: 'block', marginTop: 4 }}>
                        🔒 安全鎖定已啟用：底層裸 HTTP 引擎啟動時會自動鎖定於本機迴環（
                        {form.host?.includes('::') ? '::1' : '127.0.0.1'}
                        ），區域網路用戶端僅能透過受 API Key 保護的 HTTPS 端點連線。
                      </span>
                    )}
                  {form.api_key && !form.https_enabled && (
                    <span style={{ color: '#f59e0b', display: 'block', marginTop: 4 }}>
                      ⚠️ 目前未啟用內建 HTTPS 代理，API Key 驗證暫時不會生效。
                    </span>
                  )}
                </div>
              </div>

              {/* HTTPS 安全連線設定 */}
              <div className="form-group" style={{ gridColumn: 'span 2' }}>
                <div className="form-label">
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Lock size={14} color="#38bdf8" />
                    <span>HTTPS 安全連線設定 (內建 TLS 反向代理)</span>
                  </span>
                  <span style={{ fontSize: 11, color: form.https_enabled ? '#10b981' : '#94a3b8' }}>
                    {form.https_enabled ? `已啟用 (Port ${form.https_port})` : '未啟用'}
                  </span>
                </div>
                <label style={checkboxLabelStyle}>
                  <input
                    type="checkbox"
                    checked={form.https_enabled}
                    disabled={isRunning}
                    onChange={(e) => handleChange('https_enabled', e.target.checked)}
                  />
                  <span>加開 HTTPS (TLS) 端點，將加密流量轉發至本地 Gufo 引擎（與 HTTP 同時運作）</span>
                </label>
                {form.https_enabled && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 8, alignItems: 'center' }}>
                      <div>
                        <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 4 }}>HTTPS 埠號</div>
                        <input
                          type="number"
                          className="form-input"
                          value={form.https_port}
                          min={1}
                          max={65535}
                          disabled={isRunning}
                          onChange={(e) => handleChange('https_port', clampInt(e.target.value, 1, 65535))}
                        />
                      </div>
                      <div>
                        <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 4 }}>
                          自訂 TLS 憑證 PEM（選填，留空將自動產生自簽憑證）
                        </div>
                        <div className="path-input-group">
                          <input
                            type="text"
                            className="form-input"
                            placeholder="留空 = 自動產生 gufo-studio.cert.pem"
                            value={form.https_cert_path || ''}
                            disabled={isRunning}
                            onChange={(e) => handleChange('https_cert_path', e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ flexShrink: 0, padding: '7px 12px' }}
                            disabled={isRunning}
                            onClick={() =>
                              handleBrowse('https_cert_path', '選擇 TLS 憑證檔 (PEM / CRT)', '憑證檔案 (*.pem;*.crt;*.cer)', [
                                'pem',
                                'crt',
                                'cer',
                              ])
                            }
                          >
                            <FolderOpen size={14} />
                            <span>瀏覽...</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 4 }}>
                        自訂 TLS 私鑰 PEM（選填，需與上方憑證成對提供）
                      </div>
                      <div className="path-input-group">
                        <input
                          type="text"
                          className="form-input"
                          placeholder="留空 = 自動產生 gufo-studio.key.pem"
                          value={form.https_key_path || ''}
                          disabled={isRunning}
                          onChange={(e) => handleChange('https_key_path', e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ flexShrink: 0, padding: '7px 12px' }}
                          disabled={isRunning}
                          onClick={() =>
                            handleBrowse('https_key_path', '選擇 TLS 私鑰檔 (PEM / KEY)', '私鑰檔案 (*.pem;*.key)', [
                              'pem',
                              'key',
                            ])
                          }
                        >
                          <FolderOpen size={14} />
                          <span>瀏覽...</span>
                        </button>
                      </div>
                    </div>

                    {!form.https_cert_path.trim() && !form.https_key_path.trim() && (
                      <>
                        <div>
                          <div style={{ fontSize: 11.5, color: '#94a3b8', marginBottom: 4 }}>
                            額外憑證 SAN（IP / 網域，選填、逗號分隔）
                          </div>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="例如: 192.168.122.122, gufo.local（留空仍會自動掃描本機介面 IP）"
                            value={form.https_sans || ''}
                            disabled={isRunning}
                            onChange={(e) => handleChange('https_sans', e.target.value)}
                          />
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <div style={hintStyle}>
                            未指定自訂憑證時，會自動建立包含 <code>localhost</code>、<code>127.0.0.1</code>、主機名稱、本機所有網路介面 IP 與上方 SAN 的自簽憑證
                            {status.https_cert_path ? <>（目前憑證：<code>{status.https_cert_path}</code>）</> : ''}。
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ fontSize: 12, padding: '5px 10px' }}
                            disabled={isRunning}
                            onClick={handleRegenerateCert}
                            title="依目前設定與本機介面重新產生自簽憑證"
                          >
                            <RefreshCw size={12} />
                            <span>重新產生自簽憑證</span>
                          </button>
                        </div>
                      </>
                    )}
                    {certRegenMsg && (
                      <div style={{ fontSize: 12, color: '#10b981' }}>{certRegenMsg}</div>
                    )}
                  </div>
                )}
              </div>

            </div>

            {/* 底部按鈕區 */}
            <div style={{ marginTop: 24, display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
              <button className="btn btn-secondary" onClick={onResetDefaults} disabled={isRunning}>
                <RotateCcw size={14} />
                <span>還原預設配置</span>
              </button>
              <button className="btn btn-primary" onClick={() => handleSave()} disabled={isRunning}>
                <Save size={14} />
                <span>{savedSuccess ? '已儲存！' : '儲存伺服器配置'}</span>
              </button>
            </div>
          </div>
        </>
      )}

      {/* 分頁二：系統啟動偏好設定 (Preferences) - 永遠開放調整，不受 isRunning 限制 */}
      {subTab === 'preferences' && (
        <>
          <div className="config-card">
            <div className="card-title">
              <SlidersHorizontal size={18} color="#10b981" />
              <span>系統啟動偏好設定 (Startup Preferences)</span>
              {prefSaved && (
                <span style={{ fontSize: 12, color: '#10b981', fontWeight: 500, marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Check size={14} /> 已自動儲存偏好
                </span>
              )}
            </div>
            <div className="card-subtitle">
              這些偏好設定隨時皆可直接切換（開關變更時立即自動儲存生效，無須停止伺服器）。
            </div>

            <div className="form-grid single-col" style={{ gap: 14 }}>
              {/* 啟動後是否自動開啟 GUI */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '14px 18px',
                  backgroundColor: 'var(--bg-primary)',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border-color)',
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                    啟動後自動顯示主視窗 (Open GUI on Startup)
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                    預設開啟。若關閉，應用程式啟動時將自動縮小隱藏於系統匣 (Tray)，點擊右下角系統匣圖示即可隨時喚出主視窗。
                  </div>
                </div>
                <input
                  type="checkbox"
                  style={{ width: 20, height: 20, cursor: 'pointer', accentColor: '#10b981', marginLeft: 16 }}
                  checked={form.auto_open_gui}
                  onChange={(e) => handlePreferenceChange('auto_open_gui', e.target.checked)}
                />
              </div>

              {/* 啟動後是否自動啟動伺服器 */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '14px 18px',
                  backgroundColor: 'var(--bg-primary)',
                  borderRadius: 'var(--radius-sm)',
                  border: '1px solid var(--border-color)',
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
                    啟動後自動開啟推論伺服器 (Auto-start Server on Startup)
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                    應用程式啟動完成後，立即自動加載指定模型並在背景運行 Gufo 推理引擎 (預設 Port {form.port})。
                  </div>
                </div>
                <input
                  type="checkbox"
                  style={{ width: 20, height: 20, cursor: 'pointer', accentColor: '#10b981', marginLeft: 16 }}
                  checked={form.auto_start_server}
                  onChange={(e) => handlePreferenceChange('auto_start_server', e.target.checked)}
                />
              </div>
            </div>
          </div>

          {/* 視窗狀態與環境資訊卡片 */}
          <div className="config-card">
            <div className="card-title">
              <Laptop size={18} color="#38bdf8" />
              <span>視窗位置與便攜環境 (Window & Environment)</span>
            </div>
            <div className="card-subtitle">
              Gufo Studio 已啟用視窗狀態智慧記憶與免安裝便攜架構。
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, color: 'var(--text-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <CheckCircle2 size={16} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>多螢幕智慧還原</strong>：系統會自動記住上次關閉或隱藏至系統匣時的視窗座標與大小；若偵測到外接螢幕拔除或座標超出顯示範圍，會自動安全回退至第一個螢幕（主螢幕）中央。
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <CheckCircle2 size={16} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>綠色便攜設計</strong>：所有配置檔案（<code>gufo-studio.config.json</code> 與 <code>gufo-studio.window.json</code>）皆存放於執行檔同層工作目錄，複製資料夾即可隨身攜帶使用。
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* 分頁三：網路搜尋設定 (WebSearch) */}
      {subTab === 'web_search' && (
        <WebSearchSettingsView
          config={webSearchConfig}
          onSaveConfig={onSaveWebSearchConfig}
        />
      )}

      {/* 分頁四：API 串接與效能速度指南 (API & Metrics) */}
      {subTab === 'api_guide' && (() => {
        const cleanHost = (form.host || '').trim().replace(/^\[|\]$/g, '');
        const isWildcard = cleanHost === '' || cleanHost === '0.0.0.0' || cleanHost === '::';
        const clientHost = cleanHost === '' || cleanHost === '0.0.0.0' ? '127.0.0.1' : cleanHost === '::' ? '[::1]' : cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost;
        const firstCustomSan = (form.https_sans || '').split(/[\s,;]+/).map((s) => s.trim()).find((s) => s && s !== '0.0.0.0' && s !== '::');
        const effectiveLan = firstCustomSan || status.lan_ip;
        const localHttpUrl = `http://${clientHost}:${form.port}/v1`;
        const localHttpsUrl = form.https_enabled ? `https://${clientHost}:${form.https_port}/v1` : null;
        const lanHttpUrl = isWildcard && effectiveLan ? `http://${effectiveLan}:${form.port}/v1` : null;
        const lanHttpsUrl = isWildcard && form.https_enabled && effectiveLan ? `https://${effectiveLan}:${form.https_port}/v1` : null;
        const codeSample1 = `import requests

url = "${localHttpUrl}/chat/completions"
${localHttpsUrl ? `# 或使用 HTTPS 端點: "${localHttpsUrl}/chat/completions"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}
payload = {
    "model": "${form.served_model_name}",
    "messages": [{"role": "user", "content": "請分析這份數據"}],
    "temperature": 0.0
}

data = requests.post(url, json=payload, headers=headers).json()

# 直接讀取底層 Gufo 原生計算的吞吐度量：
prefill_tps = data["timings"]["prompt_per_second"]       # Prefill 處理速度 (tok/s)
decode_tps  = data["timings"]["predicted_per_second"]    # 生成解碼速度 (tok/s)
prompt_ms   = data["timings"]["prompt_ms"]               # Prefill 耗時 (ms)
decode_ms   = data["timings"]["predicted_ms"]            # 生成耗時 (ms)

print(f"🚀 Prefill: {prefill_tps:.1f} tok/s | ⚡ Decode: {decode_tps:.1f} tok/s")`;
        const codeSample2 = `payload = {
    "model": "${form.served_model_name}",
    "messages": [{"role": "user", "content": "寫一篇短文"}],
    "stream": True,
    "stream_options": {"include_usage": True} # 開啟使用量與計時 Chunk
}

with requests.post(url, json=payload, headers=headers, stream=True) as resp:
    for line in resp.iter_lines():
        if line.startswith(b"data: ") and not line.endswith(b"[DONE]"):
            chunk = json.loads(line[6:])
            # 串流結束時的終端 Chunk 必定自帶 timings 物件：
            if "timings" in chunk:
                timings = chunk["timings"]
                print(f"\\nPrefill: {timings['prompt_per_second']:.1f} tok/s")
                print(f"Decode:  {timings['predicted_per_second']:.1f} tok/s")`;
        const isImageConfigured = isImageModelFamily(form.model_family);
        const sidecarImageUrl = `http://${clientHost}:${form.image_server?.port || 12225}/v1`;
        const effectiveImageHttpUrl = isImageConfigured ? localHttpUrl : sidecarImageUrl;
        const imageModelId = isImageConfigured
          ? form.served_model_name
          : form.image_server?.served_model_name || 'Qwen-Image-2.1-Turbo';
        const isTurboConfigured = isImageConfigured
          ? form.model_family === 'qwen-image-2.1-turbo'
          : form.image_server?.model_family === 'qwen-image-2.1-turbo';
        const imageGenSample = `import base64, requests

url = "${localHttpsUrl ? `${localHttpsUrl}/images/generations` : `${effectiveImageHttpUrl}/images/generations`}"
${localHttpsUrl ? `# 或直連生圖副引擎 HTTP: "${effectiveImageHttpUrl}/images/generations"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${imageModelId}",
    "prompt": "A red ceramic teapot on a wooden table, warm morning light",
    "size": "1024x1024",
    ${isTurboConfigured ? '"steps": 8,  # Turbo 固定 8 步（可省略，不可傳其他步數）' : '"steps": 40,'}
    "seed": 42
}

resp = requests.post(url, json=payload, headers=headers${localHttpsUrl && !form.https_cert_path.trim() ? `, verify="${status.https_cert_path || 'gufo-studio.cert.pem'}"` : ''}).json()
with open("output.png", "wb") as f:
    f.write(base64.b64decode(resp["data"][0]["b64_json"]))`;
        const imageEditSample = `curl --fail-with-body ${effectiveImageHttpUrl}/images/edits \\${form.api_key && !localHttpsUrl ? `\n  -H "Authorization: Bearer ${form.api_key}" \\` : ''}
  -F model=${imageModelId} \\
  -F "image[]=@object.png" \\
  -F "image[]=@room.png" \\
  -F "prompt=Place the object from the first image in the room from the second image" \\
  -F size=1024x1024 \\
  -F seed=42 > response.json`;
        const a1111Origin = (localHttpsUrl || effectiveImageHttpUrl).replace(/\/v1$/, '');
        const a1111Sample = `# Automatic1111 相容 API（可供 Open WebUI / SillyTavern 直接對接）：
# 查詢已註冊 LoRA：GET ${a1111Origin}/sdapi/v1/loras
# 文生圖：POST ${a1111Origin}/sdapi/v1/txt2img
# 圖生圖：POST ${a1111Origin}/sdapi/v1/img2img`;
        const sidecarRerankUrl = `http://${clientHost}:${form.rerank_server?.port || 12226}/v1`;
        const rerankModelId = form.rerank_server?.served_model_name || 'Qwen3-Reranker-0.6B';
        const rerankPythonSample = `import requests

url = "${localHttpsUrl ? `${localHttpsUrl}/rerank` : `${sidecarRerankUrl}/rerank`}"
${localHttpsUrl ? `# 或直連重排副引擎 HTTP: "${sidecarRerankUrl}/rerank"\n` : ''}headers = {"Content-Type": "application/json"}
${form.api_key && localHttpsUrl ? `headers["Authorization"] = "Bearer ${form.api_key}"\n` : ''}payload = {
    "model": "${rerankModelId}",
    "query": "AMD Strix Halo 的記憶體特性是什麼？",
    "documents": [
        "AMD Strix Halo 支援最高 96GB UMA 統一記憶體，適合本地大語言模型推論。",
        "今天台北天氣晴時多雲。"
    ],
    "top_n": 2,
    "return_documents": True
}

resp = requests.post(url, json=payload, headers=headers${localHttpsUrl && !form.https_cert_path.trim() ? `, verify="${status.https_cert_path || 'gufo-studio.cert.pem'}"` : ''}).json()
for item in resp["results"]:
    print(f"[{item['index']}] score={item['relevance_score']:.4f} | {item['document']['text']}")`;
        const rerankCurlSample = `curl --fail-with-body ${sidecarRerankUrl}/rerank \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${rerankModelId}","query":"local LLM inference","documents":["Gufo runs on AMD Strix Halo","Weather forecast today"],"top_n":2}'`;
        return (
        <>
          <div className="config-card">
            <div className="card-title">
              <Code size={18} color="#38bdf8" />
              <span>OpenAI 相容端點資訊 (API Endpoints)</span>
            </div>
            <div className="card-subtitle">
              Gufo 提供 100% 相容 OpenAI Chat Completions 標準規格的推論 API，目前綁定於 <code>{cleanHost || '0.0.0.0'}</code>。
            </div>

            <div className="selectable" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12, marginTop: 8 }}>
              <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>本機 HTTP Base URL</div>
                <div className="copy-row">
                  <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--accent-cyan)' }}>
                    {localHttpUrl}
                  </div>
                  <CopyButton text={localHttpUrl} title="複製本機 HTTP Base URL" />
                </div>
                {lanHttpUrl && (
                  <div className="copy-row">
                    <div className="copy-value" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                      LAN: {lanHttpUrl}
                    </div>
                    <CopyButton text={lanHttpUrl} title="複製 LAN HTTP Base URL" />
                  </div>
                )}
              </div>

              {localHttpsUrl && (
                <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>統一 HTTPS Base URL (自動分流 LLM + 生圖 + 重排)</div>
                  <div className="copy-row">
                    <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: '#38bdf8' }}>
                      {localHttpsUrl}
                    </div>
                    <CopyButton text={localHttpsUrl} title="複製本機 HTTPS Base URL" />
                  </div>
                  {lanHttpsUrl && (
                    <div className="copy-row">
                      <div className="copy-value" style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                        LAN: {lanHttpsUrl}
                      </div>
                      <CopyButton text={lanHttpsUrl} title="複製 LAN HTTPS Base URL" />
                    </div>
                  )}
                </div>
              )}

              <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>生圖副引擎 HTTP Base URL (Sidecar)</div>
                <div className="copy-row">
                  <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: '#fbbf24' }}>
                    {sidecarImageUrl}
                  </div>
                  <CopyButton text={sidecarImageUrl} title="複製生圖副引擎 HTTP Base URL" />
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>重排副引擎 HTTP Base URL (Rerank Sidecar)</div>
                <div className="copy-row">
                  <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: '#34d399' }}>
                    {sidecarRerankUrl}
                  </div>
                  <CopyButton text={sidecarRerankUrl} title="複製重排副引擎 HTTP Base URL" />
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>模型名稱 (Model Identifier)</div>
                <div className="copy-row">
                  <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--accent-emerald)' }}>
                    {form.served_model_name}
                  </div>
                  <CopyButton text={form.served_model_name} title="複製模型名稱" />
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: '12px 14px', borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>API Key 驗證</div>
                <div className="copy-row">
                  <div className="copy-value" style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: form.api_key ? 'var(--accent-amber)' : 'var(--text-muted)' }}>
                    {form.api_key ? 'Bearer ' + form.api_key.substring(0, 10) + '...' : '未啟用 (免金鑰開放連線)'}
                  </div>
                  {form.api_key && (
                    <div style={{ display: 'flex', gap: 4 }}>
                      <CopyButton text={form.api_key} label="Key" title="複製完整 API Key" />
                      <CopyButton text={'Bearer ' + form.api_key} label="Bearer" title="複製完整 Authorization 標頭值 (Bearer ...)" />
                    </div>
                  )}
                </div>
              </div>
            </div>
            {form.https_enabled && !form.https_cert_path.trim() && (
              <div className="selectable" style={{ ...hintStyle, marginTop: 10 }}>
                使用自動產生的自簽憑證時，於 <code>curl</code> 可加上 <code>--cacert gufo-studio.cert.pem</code>（或測試用 <code>-k</code>），Python <code>requests</code> 可傳入 <code>verify=&quot;{status.https_cert_path || 'gufo-studio.cert.pem'}&quot;</code>。
              </div>
            )}
          </div>

          {/* 方案 A：如何從 API 獲取推論速度與 Prefill 吞吐量 */}
          <div className="config-card">
            <div className="card-title">
              <Zap size={18} color="#f59e0b" />
              <span>如何在程式與 API 回應中讀取 token/s 與 Prefill 速度 (方案 A)</span>
            </div>
            <div className="card-subtitle">
              底層 Gufo 引擎在每次推論完成時，已於 JSON 回應中原生附帶了完整的時間與吞吐量指標。
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
              {/* 方法一：非串流 (JSON) */}
              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  1. 非串流呼叫 (Non-streaming JSON)
                </div>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
                  直接從回傳 JSON 的 <code>response["timings"]</code> 與 <code>response["usage"]</code> 取得精準的吞吐量數據：
                </p>
                <div className="code-block-wrap">
                  <CopyButton text={codeSample1} label="複製" title="複製程式碼" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#38bdf8', overflowX: 'auto' }}>{codeSample1}</pre>
                </div>
              </div>

              {/* 方法二：串流模式 (Streaming SSE) */}
              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  2. 串流呼叫 (Streaming SSE)
                </div>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>
                  在請求體加入 <code>{'stream_options: {"include_usage": true}'}</code>，或直接讀取最後一個 choice chunk 的 <code>timings</code>：
                </p>
                <div className="code-block-wrap">
                  <CopyButton text={codeSample2} label="複製" title="複製程式碼" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#a7f3d0', overflowX: 'auto' }}>{codeSample2}</pre>
                </div>
              </div>

              {/* 方法三：HTTP Header 首字延遲 */}
              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  3. HTTP 回應標頭首字延遲 (Server-Timing Header)
                </div>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  Gufo 每次回應時均附帶標準 <code>Server-Timing</code> 標頭：
                  <code className="selectable" style={{ display: 'block', background: 'var(--bg-secondary)', padding: '6px 10px', borderRadius: 4, marginTop: 6, color: '#fde047' }}>
                    Server-Timing: ttft;dur=10.500, inter_token;dur=31.250, max_inter_token;dur=45.100
                  </code>
                  可以直接讀取 <code>ttft</code>（Time To First Token 首字延遲，單位為毫秒）。
                </p>
              </div>
            </div>
          </div>

          {/* 影像生成與編輯 API 指南 (Qwen-Image-2.1 / Turbo) */}
          <div className="config-card">
            <div className="card-title">
              <Sparkles size={18} color="#34d399" />
              <span>Qwen-Image-2.1 / Turbo 生圖與編輯 API 指南</span>
            </div>
            <div className="card-subtitle">
              可啟用「生圖副引擎」在獨立 Port (<code>{form.image_server?.port || 12225}</code>) 同時運行 <code>{imageModelId}</code>；若使用統一 HTTPS 代理（Port <code>{form.https_port}</code>），代理會自動將 <code>/v1/images/*</code> 與 <code>/sdapi/*</code> 分流至生圖引擎，並於 <code>/v1/models</code> 合併回傳所有運行中模型。
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  1. 文生圖 (POST /v1/images/generations)
                </div>
                <div className="code-block-wrap">
                  <CopyButton text={imageGenSample} label="複製" title="複製文生圖範例" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#38bdf8', overflowX: 'auto' }}>{imageGenSample}</pre>
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  2. 多參考圖編輯 (POST /v1/images/edits，Multipart 上傳最多 10 張圖)
                </div>
                <div className="code-block-wrap">
                  <CopyButton text={imageEditSample} label="複製" title="複製編輯圖片 curl 範例" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#a7f3d0', overflowX: 'auto' }}>{imageEditSample}</pre>
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  3. Automatic1111 相容端點 (/sdapi/v1/*)
                </div>
                <div className="code-block-wrap">
                  <CopyButton text={a1111Sample} label="複製" title="複製 A1111 端點說明" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#fde047', overflowX: 'auto' }}>{a1111Sample}</pre>
                </div>
              </div>
            </div>
          </div>

          {/* 語意重排 API 指南 (Qwen3-Reranker-0.6B) */}
          <div className="config-card">
            <div className="card-title">
              <ArrowUpDown size={18} color="#34d399" />
              <span>Qwen3-Reranker-0.6B 語意重排 API 指南</span>
            </div>
            <div className="card-subtitle">
              可啟用「重排副引擎」在獨立 Port (<code>{form.rerank_server?.port || 12226}</code>) 運行 <code>{rerankModelId}</code>，相容 Cohere / Jina Rerank 規格（<code>POST /v1/rerank</code>、<code>/v1/reranking</code>、<code>/rerank</code>、<code>/v2/rerank</code>）。透過統一 HTTPS 代理（Port <code>{form.https_port}</code>）呼叫時會自動分流至重排引擎並整合進 <code>/v1/models</code>。
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 8 }}>
              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  1. Python 語意重排範例 (POST /v1/rerank)
                </div>
                <div className="code-block-wrap">
                  <CopyButton text={rerankPythonSample} label="複製" title="複製 Python Rerank 範例" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#38bdf8', overflowX: 'auto' }}>{rerankPythonSample}</pre>
                </div>
              </div>

              <div style={{ background: 'var(--bg-primary)', padding: 14, borderRadius: 8, border: '1px solid var(--border-color)' }}>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                  2. cURL 快速測試範例
                </div>
                <div className="code-block-wrap">
                  <CopyButton text={rerankCurlSample} label="複製" title="複製 cURL 測試指令" />
                  <pre className="selectable" style={{ background: 'var(--bg-secondary)', padding: '10px 12px', borderRadius: 6, fontSize: 12, fontFamily: 'var(--font-mono)', color: '#a7f3d0', overflowX: 'auto' }}>{rerankCurlSample}</pre>
                </div>
              </div>
            </div>
          </div>
        </>
        );
      })()}
    </div>
  );
};
