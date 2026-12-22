import { ReactNode } from 'react';
import { ExternalLink, LucideIcon } from 'lucide-react';
import { buildEngineCliPreview } from '../../engines/cliPreview';
import type { EnginePageProps } from '../../engines/enginePage';
import { ENGINES } from '../../engines/registry';
import { useEngineSettings } from '../../engines/useEngineSettings';
import { INITIAL_CONFIG, useStudioStore } from '../../store/useStudioStore';
import type { SidecarRole } from '../../types';
import { engineVisualState } from '../../utils/idleSchedule';
import { isManagedModelId } from '../../utils/modelHelpers';
import { pickFolder } from '../../utils/pickPath';
import { useT } from '../../utils/useI18n';
import { CommandPreview } from './CommandPreview';
import { EngineHeader } from './EngineHeader';
import { ModelPathField } from './ModelPathField';
import { SupportBanner } from './SupportBanner';
import { CheckField, NumberField, TextField } from './fields';

const MIB = 1024 ** 2;

interface EngineSettingsCardProps {
  role: SidecarRole;
  page: EnginePageProps;
  icon: LucideIcon;
  description: ReactNode;
  /** 標題列的其他按鈕。 */
  actions?: ReactNode;
  /** 支援狀態下方的補充，例如授權限制。 */
  supportNote?: ReactNode;
  /** 模型欄位之前的內容，例如模型種類。 */
  beforeModel?: ReactNode;
  /** 官方模型依選擇而不同時指定；null 代表沒有對應的官方模型。 */
  official?: { id: string; folder: string } | null;
  modelPlaceholder?: string;
  modelHint?: ReactNode;
  onBrowseModelFile?: () => void;
  /** 模型欄位之後的內容，例如模型診斷。 */
  afterModel?: ReactNode;
  /** 專屬欄位，與共通欄位排在同一個兩欄表格。 */
  children?: ReactNode;
  /** 專屬的開關。 */
  checks?: ReactNode;
}

/**
 * 主引擎以外每座引擎的設定卡片。共通項目的順序、名稱與停用條件都由這裡決定，
 * 各頁只提供專屬的內容。
 */
export const EngineSettingsCard: React.FC<EngineSettingsCardProps> = ({
  role,
  page,
  icon,
  description,
  actions,
  supportNote,
  beforeModel,
  official = ENGINES[role].officialModel,
  modelPlaceholder,
  modelHint,
  onBrowseModelFile,
  afterModel,
  children,
  checks,
}) => {
  const { t } = useT();
  const { nameKey, configField, extensions, since, workspaceTab } = ENGINES[role];
  const { server, status, isRunning, isStarting, portConflict, update, saveAndStart, stop } =
    useEngineSettings(role, page);
  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  const name = t(nameKey);
  const defaults = INITIAL_CONFIG[configField];
  const port = isRunning ? status.port : server.port;

  const browseModel = async () => {
    const selected = await pickFolder({
      title: t('modelPath.browseFolder'),
      current: isManagedModelId(server.model_path) ? page.form.models_root : server.model_path,
    });
    if (selected) update({ model_path: selected });
  };

  return (
    <div className="config-card engine-settings" role="group" aria-label={name}>
      <EngineHeader
        icon={icon}
        name={name}
        state={engineVisualState(status, page.form.sidecar_on_demand_wake)}
        port={port}
        endpoint={`http://127.0.0.1:${port}/v1`}
        description={description}
        errorMessage={status.error_message}
        isStarting={isStarting}
        startDisabled={!!portConflict}
        onStart={() => void saveAndStart()}
        onStop={() => void stop()}
        actions={
          <>
            {actions}
            {workspaceTab && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setActiveTab(workspaceTab)}
              >
                <ExternalLink size={12} />
                <span>{t('engine.openWorkspace')}</span>
              </button>
            )}
          </>
        }
      />

      <SupportBanner
        name={name}
        extensions={extensions}
        since={since}
        gufoInfo={page.gufoInfo}
        loading={page.gufoInfoLoading}
        onRefresh={page.onRefreshGufoInfo}
        onOpenModelHub={page.onOpenModelHub}
        note={supportNote}
      />

      {beforeModel}

      <ModelPathField
        value={server.model_path}
        placeholder={modelPlaceholder ?? official?.id}
        disabled={isRunning}
        hubModels={page.hubModels}
        official={official}
        hint={modelHint}
        browse="folder"
        onChange={(model_path) => update({ model_path })}
        onBrowse={() => void browseModel()}
        onBrowseFile={onBrowseModelFile}
        onOpenModelHub={page.onOpenModelHub}
      />
      {afterModel}

      <div className="form-grid">
        <TextField
          label={t('engine.servedName')}
          value={server.served_model_name}
          placeholder={defaults.served_model_name}
          disabled={isRunning}
          hint={t('engine.servedNameHint')}
          onChange={(served_model_name) => update({ served_model_name })}
        />
        <NumberField
          label={t('engine.port')}
          value={server.port}
          min={1}
          max={65535}
          fallback={defaults.port}
          disabled={isRunning}
          hint={t('portConflict.hint', { port: defaults.port })}
          error={portConflict}
          onChange={(value) => update({ port: value })}
        />
        {children}
        <NumberField
          label={t('engine.requestLimit')}
          value={Math.round((server.max_request_bytes / MIB) * 100) / 100}
          min={1}
          max={4096}
          fallback={defaults.max_request_bytes / MIB}
          disabled={isRunning}
          hint={t('engine.requestLimitHint', { size: defaults.max_request_bytes / MIB })}
          onChange={(value) => update({ max_request_bytes: value * MIB })}
        />
        <TextField
          label={t('engine.extraArgs')}
          value={server.extra_args}
          placeholder="--log-level debug"
          disabled={isRunning}
          hint={t('engine.extraArgsHint')}
          onChange={(extra_args) => update({ extra_args })}
        />
      </div>

      <div className="engine-checks">
        {checks}
        {/* 不影響執行中的引擎，因此運行中也可以修改 */}
        <CheckField
          label={t('engine.autoStart', { engine: name })}
          checked={server.auto_start}
          onChange={(auto_start) => update({ auto_start })}
        />
      </div>

      <CommandPreview command={buildEngineCliPreview(page.form, role)} />
    </div>
  );
};
