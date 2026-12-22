import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Package,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Save,
  Undo2,
} from 'lucide-react';
import {
  ExtensionListResult,
  HubAction,
  HubDoneEvent,
  HubExtension,
  HubLogEvent,
  HubModel,
  ModelListResult,
} from '../types';
import {
  FieldStatus,
  appendHubLog,
  formatBytes,
  installedComponentSummary,
  isModelInstalled,
} from '../utils/modelHub';
import { pickFolder } from '../utils/pickPath';
import { useT } from '../utils/useI18n';
import { usePathExists } from '../utils/usePathExists';
import { PathField } from './engine/fields';
import { SettingsActionBar } from './SettingsActionBar';
import { useConfirm, useToast } from './ToastProvider';

type DiagnoseSection = 'all' | 'inventory' | 'platform' | 'gpu' | 'npu' | 'extensions';

const DIAGNOSE_SECTIONS: { value: DiagnoseSection; label: string }[] = [
  { value: 'all', label: 'all（完整診斷）' },
  { value: 'inventory', label: 'inventory（硬體與系統清單）' },
  { value: 'platform', label: 'platform（平台與作業系統）' },
  { value: 'gpu', label: 'gpu（Radeon GPU / HIP 資訊）' },
  { value: 'npu', label: 'npu（XDNA NPU 資訊）' },
  { value: 'extensions', label: 'extensions（擴充模組清單）' },
];

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ModelHubViewProps {
  /** 畫面上的模型庫位置；空字串代表 gufo 的預設位置。 */
  storeDir: string;
  /** 已儲存的模型庫位置，也是清單與任務實際使用的位置。 */
  savedStoreDir: string;
  onChangeStoreDir: (dir: string) => void;
  savedSuccess: boolean;
  onSave: () => Promise<boolean>;
}

export const ModelHubView: React.FC<ModelHubViewProps> = ({
  storeDir,
  savedStoreDir,
  onChangeStoreDir,
  savedSuccess,
  onSave,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();

  const [modelsData, setModelsData] = useState<ModelListResult | null>(null);
  const [extensionsData, setExtensionsData] = useState<ExtensionListResult | null>(null);
  const [loadingLists, setLoadingLists] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [taskRunning, setTaskRunning] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeTaskLabel, setActiveTaskLabel] = useState<string>('');
  const [taskLogs, setTaskLogs] = useState<string[]>([]);

  const [diagSection, setDiagSection] = useState<DiagnoseSection>('all');
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState<unknown>(null);
  const [diagError, setDiagError] = useState<string | null>(null);

  const logBoxRef = useRef<HTMLPreElement | null>(null);

  const storeExists = usePathExists(storeDir);
  const storeChanged = storeDir !== savedStoreDir;
  const storeStatus: FieldStatus = !storeDir.trim()
    ? { tone: 'muted', text: t('hub.storeDefault') }
    : storeExists
      ? { tone: 'ok', text: t('hub.storeFound') }
      : { tone: 'warn', text: t('hub.storeMissing') };

  const browseStore = async () => {
    const selected = await pickFolder({
      title: t('hub.storeBrowse'),
      current: storeDir || modelsData?.store,
      absolute: true,
    });
    if (selected) onChangeStoreDir(selected);
  };

  const refreshLists = useCallback(async () => {
    setLoadingLists(true);
    setListError(null);
    try {
      const [mRes, eRes, running] = await Promise.all([
        invoke<ModelListResult>('hub_list_models'),
        invoke<ExtensionListResult>('hub_list_extensions'),
        invoke<boolean>('hub_task_running'),
      ]);
      setModelsData(mRes);
      setExtensionsData(eRes);
      setTaskRunning(running);
    } catch (err: unknown) {
      setListError(errMsg(err));
    } finally {
      setLoadingLists(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      invoke<ModelListResult>('hub_list_models'),
      invoke<ExtensionListResult>('hub_list_extensions'),
      invoke<boolean>('hub_task_running'),
    ])
      .then(([mRes, eRes, running]) => {
        if (cancelled) return;
        setModelsData(mRes);
        setExtensionsData(eRes);
        setTaskRunning(running);
        setListError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListError(errMsg(err));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingLists(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [savedStoreDir]);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [taskLogs]);

  useEffect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    listen<HubLogEvent>('gufo-hub-log', (ev) => {
      if (disposed) return;
      const prefix = ev.payload.stream === 'stderr' ? '[stderr] ' : '';
      setTaskLogs((prev) => appendHubLog(prev, `${prefix}${ev.payload.line}`));
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      })
      .catch((err) => console.error('訂閱 gufo-hub-log 失敗:', err));

    listen<HubDoneEvent>('gufo-hub-done', (ev) => {
      if (disposed) return;
      const { success, cancelled, exit_code } = ev.payload;
      setTaskRunning(false);
      setActiveTaskId(null);

      if (cancelled) {
        setTaskLogs((prev) => appendHubLog(prev, '[系統] 任務已由使用者取消。'));
        toast.info('模型庫任務已取消');
      } else if (success) {
        setTaskLogs((prev) => appendHubLog(prev, '[系統] 任務執行完成。'));
        toast.success('模型庫任務已完成');
      } else {
        setTaskLogs((prev) =>
          appendHubLog(prev, `[錯誤] 任務結束，離開碼：${exit_code ?? '未知'}`)
        );
        toast.error(`模型庫任務失敗（離開碼：${exit_code ?? '未知'}）`);
      }

      void refreshLists();
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      })
      .catch((err) => console.error('訂閱 gufo-hub-done 失敗:', err));

    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [refreshLists, toast]);

  const startTask = async (action: HubAction, target: string | undefined, label: string) => {
    if (taskRunning) return;
    setTaskLogs((prev) => appendHubLog(prev, `> 開始執行：${label}`));
    setTaskRunning(true);
    setActiveTaskLabel(label);
    try {
      const taskId = await invoke<string>('hub_start_task', {
        action,
        target: target ?? null,
      });
      setActiveTaskId(taskId);
    } catch (err: unknown) {
      setTaskRunning(false);
      setActiveTaskLabel('');
      const msg = errMsg(err);
      setTaskLogs((prev) => appendHubLog(prev, `[錯誤] 無法啟動任務：${msg}`));
      toast.error(`無法啟動模型庫任務：${msg}`);
    }
  };

  const handleCancelTask = async () => {
    try {
      await invoke<boolean>('hub_cancel_task');
    } catch (err: unknown) {
      toast.error(`取消任務失敗：${errMsg(err)}`);
    }
  };

  const handleRemoveModel = async (m: HubModel) => {
    const ok = await confirm({
      title: `移除模型「${m.id}」`,
      message:
        `確定要移除模型「${m.id}」嗎？這會刪除未被其他模型共用的權重檔案。\n` +
        '提醒：若有引擎正在使用此模型，請先停止該引擎再移除。',
      confirmText: '確定移除',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    await startTask('model_remove', m.id, `移除模型 ${m.id}`);
  };

  const handleRemoveExtension = async (ext: HubExtension) => {
    const ok = await confirm({
      title: `移除擴充「${ext.name}」`,
      message: `確定要移除擴充套件「${ext.name}」嗎？`,
      confirmText: '確定移除',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    await startTask('extension_remove', ext.name, `移除擴充 ${ext.name}`);
  };

  const handleRunDiagnose = async () => {
    setDiagLoading(true);
    setDiagError(null);
    try {
      const res = await invoke<unknown>('hub_diagnose', { section: diagSection });
      setDiagResult(res);
    } catch (err: unknown) {
      setDiagError(errMsg(err));
      setDiagResult(null);
    } finally {
      setDiagLoading(false);
    }
  };

  return (
    <>
      {/* 頂部狀態與商店資訊 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Package size={18} color="var(--text-sky)" />
            <span>{t('hub.title')}</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 12px' }}
            disabled={loadingLists}
            onClick={() => void refreshLists()}
          >
            <RefreshCw size={13} className={loadingLists ? 'spin-icon' : ''} />
            <span>{loadingLists ? t('common.loading') : t('common.refresh')}</span>
          </button>
        </div>
        <div className="card-subtitle">
          直接透過本機 <code>gufo.exe</code> 下載與管理官方模型、擴充套件，並檢查硬體；進度會顯示在下方主控台。
        </div>

        <div className="form-grid single-col">
          <PathField
            label={t('hub.modelsStore')}
            value={storeDir}
            placeholder={t('hub.storePlaceholder')}
            status={storeStatus}
            disabled={taskRunning}
            browseLabel={t('modelPath.browseFolder')}
            onChange={onChangeStoreDir}
            onBrowse={() => void browseStore()}
            hint={
              <>
                <div className="selectable">
                  {t('hub.storeInUse', { path: modelsData?.store || t('hub.notLoaded') })}
                </div>
                <div>{t('hub.storeHint')}</div>
                {storeChanged && <div>{t('hub.storeMoveHint')}</div>}
              </>
            }
            actions={
              <button
                type="button"
                className="btn btn-secondary"
                disabled={taskRunning || !storeDir}
                onClick={() => onChangeStoreDir('')}
              >
                <Undo2 size={14} />
                <span>{t('hub.storeReset')}</span>
              </button>
            }
          />
          <div className="form-group">
            <div className="form-label">{t('hub.extensionsStore')}</div>
            <div className="form-hint selectable">{extensionsData?.store || t('hub.notLoaded')}</div>
          </div>
        </div>

        {listError && (
          <div className="rag-banner error" style={{ marginTop: 12 }}>
            <AlertCircle size={15} />
            <span>{listError}</span>
          </div>
        )}

        {extensionsData?.registry_error && (
          <div className="rag-banner error" style={{ marginTop: 12 }}>
            <AlertCircle size={15} />
            <span>擴充註冊表警示：{extensionsData.registry_error}</span>
          </div>
        )}
      </div>

      {/* 即時任務主控台 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Terminal size={18} color="var(--text-green)" />
            <span>
              任務輸出主控台
              {taskRunning && activeTaskLabel ? ` · 執行中：${activeTaskLabel}` : ''}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {activeTaskId && (
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                {activeTaskId}
              </span>
            )}
            {taskRunning && (
              <button
                type="button"
                className="btn btn-danger"
                style={{ fontSize: 12, padding: '5px 12px' }}
                onClick={() => void handleCancelTask()}
              >
                <Square size={12} />
                <span>取消任務</span>
              </button>
            )}
            {taskLogs.length > 0 && !taskRunning && (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ fontSize: 12, padding: '4px 10px' }}
                onClick={() => setTaskLogs([])}
              >
                <span>清除輸出</span>
              </button>
            )}
          </div>
        </div>
        <pre
          ref={logBoxRef}
          className="selectable"
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-color)',
            borderRadius: 8,
            padding: '10px 12px',
            margin: 0,
            minHeight: 96,
            maxHeight: 220,
            overflowY: 'auto',
            fontSize: 12,
            lineHeight: 1.5,
            fontFamily: 'var(--font-mono)',
            color: 'var(--text-secondary)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {taskLogs.length > 0
            ? taskLogs.join('\n')
            : '尚未執行下載、驗證或擴充管理任務。點擊下方模型或擴充項目操作按鈕後將在此串流輸出。'}
        </pre>
      </div>

      {/* 官方模型清單 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Package size={18} color="var(--text-purple)" />
            <span>{t('hub.modelsTitle', { count: modelsData?.models.length ?? 0 })}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              disabled={taskRunning || loadingLists}
              onClick={() => void startTask('model_verify', undefined, '驗證全部已安裝模型')}
            >
              <ShieldCheck size={13} />
              <span>全部驗證</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              disabled={taskRunning || loadingLists}
              onClick={() => void startTask('model_update', undefined, '更新全部已安裝模型')}
            >
              <RefreshCw size={13} />
              <span>全部更新</span>
            </button>
          </div>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="metrics-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th>模型 ID</th>
                <th>說明</th>
                <th>擴充</th>
                <th>容量</th>
                <th>元件</th>
                <th>狀態</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {(modelsData?.models ?? []).map((m) => {
                const installed = isModelInstalled(m);
                return (
                  <tr key={m.id}>
                    <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{m.id}</td>
                    <td style={{ color: 'var(--text-secondary)', maxWidth: 320 }}>{m.description}</td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-muted)' }}>
                      {m.extension}
                    </td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                      {formatBytes(m.default_bytes)}
                    </td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                      {installedComponentSummary(m)}
                    </td>
                    <td>
                      <span className={`cache-badge ${installed ? 'ram' : 'miss'}`}>
                        {installed ? '已安裝' : m.status || 'available'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        {!installed && m.downloadable && (
                          <button
                            type="button"
                            className="btn btn-emerald"
                            style={{ fontSize: 11.5, padding: '4px 10px' }}
                            disabled={taskRunning || storeChanged}
                            title={storeChanged ? t('hub.saveStoreFirst') : undefined}
                            onClick={() => void startTask('model_install', m.id, `安裝模型 ${m.id}`)}
                          >
                            <Download size={12} />
                            <span>安裝</span>
                          </button>
                        )}
                        {installed && (
                          <>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ fontSize: 11.5, padding: '4px 8px' }}
                              disabled={taskRunning}
                              onClick={() => void startTask('model_verify', m.id, `驗證模型 ${m.id}`)}
                              title="檢查已安裝檔案的 SHA-256"
                            >
                              <ShieldCheck size={12} />
                              <span>驗證</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ fontSize: 11.5, padding: '4px 8px' }}
                              disabled={taskRunning}
                              onClick={() => void startTask('model_update', m.id, `更新模型 ${m.id}`)}
                              title="更新至目前擴充鎖定版本"
                            >
                              <RefreshCw size={12} />
                              <span>更新</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger"
                              style={{ fontSize: 11.5, padding: '4px 8px' }}
                              disabled={taskRunning}
                              onClick={() => void handleRemoveModel(m)}
                              title="移除此模型權重檔案"
                            >
                              <Trash2 size={12} />
                              <span>移除</span>
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loadingLists && (modelsData?.models.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16 }}>
                    尚無模型資料
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 擴充套件清單 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Puzzle size={18} color="var(--text-amber)" />
            <span>{t('hub.extensionsTitle', { count: extensionsData?.extensions.length ?? 0 })}</span>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            style={{ fontSize: 12, padding: '5px 10px' }}
            disabled={taskRunning || loadingLists}
            onClick={() => void startTask('extension_update', undefined, '更新全部擴充套件')}
          >
            <RefreshCw size={13} />
            <span>全部更新</span>
          </button>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table className="metrics-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th>名稱</th>
                <th>版本</th>
                <th>狀態</th>
                <th>最新發行版</th>
                <th>說明 / 備註</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {(extensionsData?.extensions ?? []).map((ext) => {
                const canInstall = !ext.builtin && !ext.installed && Boolean(ext.newest);
                const installTarget = ext.newest ? `${ext.name}@${ext.newest}` : ext.name;
                return (
                  <tr key={ext.name}>
                    <td style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{ext.name}</td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                      {ext.version || '—'}
                    </td>
                    <td>
                      {ext.builtin ? (
                        <span className="cache-badge ram">內建</span>
                      ) : ext.installed ? (
                        <span className="cache-badge ram">已安裝</span>
                      ) : ext.reason ? (
                        <span className="cache-badge miss">不適用</span>
                      ) : (
                        <span className="cache-badge miss">可安裝</span>
                      )}
                    </td>
                    <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                      {ext.newest || '—'}
                    </td>
                    <td style={{ maxWidth: 380 }}>
                      {ext.description && (
                        <div style={{ color: 'var(--text-secondary)', fontSize: 12.5 }}>
                          {ext.description}
                        </div>
                      )}
                      {ext.reason && (
                        <div style={{ color: 'var(--text-muted)', fontSize: 11.5, marginTop: 2 }}>
                          {ext.reason}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        {canInstall && (
                          <button
                            type="button"
                            className="btn btn-emerald"
                            style={{ fontSize: 11.5, padding: '4px 10px' }}
                            disabled={taskRunning}
                            onClick={() =>
                              void startTask(
                                'extension_install',
                                installTarget,
                                `安裝擴充 ${installTarget}`
                              )
                            }
                          >
                            <Download size={12} />
                            <span>安裝</span>
                          </button>
                        )}
                        {ext.installed && !ext.builtin && (
                          <button
                            type="button"
                            className="btn btn-danger"
                            style={{ fontSize: 11.5, padding: '4px 8px' }}
                            disabled={taskRunning}
                            onClick={() => void handleRemoveExtension(ext)}
                          >
                            <Trash2 size={12} />
                            <span>移除</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loadingLists && (extensionsData?.extensions.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 16 }}>
                    尚無擴充模組資料
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 系統與硬體診斷 (gufo diagnose) */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Activity size={18} color="var(--text-sky)" />
            <span>{t('hub.diagnoseTitle')}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="form-input"
              style={{ width: 'auto', minWidth: 220 }}
              value={diagSection}
              disabled={diagLoading}
              onChange={(e) => setDiagSection(e.target.value as DiagnoseSection)}
            >
              {DIAGNOSE_SECTIONS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 12, padding: '6px 14px' }}
              disabled={diagLoading}
              onClick={() => void handleRunDiagnose()}
            >
              {diagLoading ? <Loader2 size={13} className="spin-icon" /> : <CheckCircle2 size={13} />}
              <span>{diagLoading ? t('hub.diagnosing') : t('hub.runDiagnose')}</span>
            </button>
          </div>
        </div>
        <div className="card-subtitle">
          呼叫 <code>gufo diagnose --json --section {diagSection}</code> 檢查本機硬體架構、GPU / NPU 驅動與記憶體資訊。
        </div>

        {diagError && (
          <div className="rag-banner error" style={{ marginBottom: 10 }}>
            <AlertCircle size={15} />
            <span>{diagError}</span>
          </div>
        )}

        {diagResult !== null && (
          <pre
            className="selectable"
            style={{
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-color)',
              borderRadius: 8,
              padding: '12px 14px',
              margin: 0,
              maxHeight: 340,
              overflow: 'auto',
              fontSize: 12,
              lineHeight: 1.5,
              fontFamily: 'var(--font-mono)',
              color: 'var(--text-secondary)',
            }}
          >
            {JSON.stringify(diagResult, null, 2)}
          </pre>
        )}
      </div>

      <SettingsActionBar>
        <button
          type="button"
          className="btn btn-primary"
          disabled={taskRunning}
          onClick={() => void onSave()}
        >
          <Save size={14} />
          <span>
            {savedSuccess
              ? t('engine.saved')
              : t('engine.save', { engine: t('configNavShort.hub') })}
          </span>
        </button>
      </SettingsActionBar>
    </>
  );
};
