import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigSubTab,
  INITIAL_CONFIG,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import {
  ENGINE_PAGE_TABS,
  ENGINES,
  enginePort,
  rolesOnPage,
  SIDECAR_ROLES,
} from '../../engines/registry';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { GufoBinaryInfo, GufoServerConfig, HubModel, SidecarRole } from '../../types';
import { translate } from '../../utils/i18n';
import { LLM_FAMILY_CARDS, toProfileSnapshot } from '../../utils/modelProfiles';
import { DEFAULT_MCP_CONFIG } from '../../utils/toolCalling';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../utils/webSearchHelpers';
import { ConfigView } from '../ConfigView';
import { ToastProvider, useToast } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const pristine = useStudioStore.getState();
const noop = () => {};

let failSave: boolean;
let failStart: boolean;
/** `gufo model list` 回報的模型。 */
let hubModels: Array<Partial<HubModel>>;
/** 模型根目錄中存在的相對路徑。 */
let localFiles: string[];
let binaryInfo: Partial<GufoBinaryInfo> | null;
/** 磁碟上的設定，只有寫入成功才會改變。 */
let disk: GufoServerConfig;

const callsOf = (cmd: string) =>
  invokeMock.mock.calls.filter(([c]) => c === cmd).map(([, payload]) => payload);

/** 與 App 相同的接線方式；可卸載設定頁，模擬切換主分頁。 */
function Harness({ running, httpsRunning }: { running: boolean; httpsRunning: boolean }) {
  const toast = useToast();
  const [visible, setVisible] = useState(true);
  const s = useStudioStore();
  const start = async (fn: () => Promise<unknown>) => {
    await fn().catch(noop);
  };
  return (
    <>
      <button onClick={() => setVisible((v) => !v)}>切換主分頁</button>
      {visible && (
        <ConfigView
          config={s.config}
          status={{
            ...INITIAL_STATUS,
            state: running ? 'running' : 'stopped',
            lan_ip: '192.168.1.20',
            https_running: httpsRunning,
          }}
          isStarting={false}
          onStartServer={() => void start(s.startServer)}
          onStopServer={noop}
          onSaveConfig={async (patch) => {
            try {
              await s.saveConfig(patch);
              return true;
            } catch (err) {
              toast.error(`無法儲存設定檔到磁碟：${err}`);
              return false;
            }
          }}
          onResetDefaults={() => void start(s.resetDefaults)}
          isRunning={running}
          ragConfig={s.ragConfig}
          onSaveRagConfig={s.saveRagConfig}
          onSaveWebSearchConfig={s.saveWebSearchConfig}
          activeSubTab={s.configSubTab}
          onSubTabChange={s.setConfigSubTab}
        />
      )}
    </>
  );
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

async function renderConfig(
  tab: ConfigSubTab,
  { running = false, httpsRunning = false }: { running?: boolean; httpsRunning?: boolean } = {},
) {
  useStudioStore.setState({ configSubTab: tab });
  render(
    <ToastProvider>
      <Harness running={running} httpsRunning={httpsRunning} />
    </ToastProvider>,
  );
  await flush();
}

const goTo = async (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${label}`) }));
  await flush();
};
const remount = async () => {
  fireEvent.click(screen.getByText('切換主分頁'));
  fireEvent.click(screen.getByText('切換主分頁'));
  await flush();
};
const portInput = () => screen.getByDisplayValue(/^(12223|19999)$/);
const editPort = () => fireEvent.change(portInput(), { target: { value: '19999' } });
const discardButton = () => screen.queryByRole('button', { name: '捨棄變更' });

describe('ConfigView 設定儲存', () => {
  beforeEach(() => {
    failSave = false;
    failStart = false;
    hubModels = [];
    localFiles = [];
    binaryInfo = null;
    disk = structuredClone(INITIAL_CONFIG);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      switch (cmd) {
        case 'save_config':
          if (failSave) throw 'disk full';
          disk = payload!.config as GufoServerConfig;
          return null;
        case 'reset_config':
          if (failSave) throw 'backup failed';
          disk = structuredClone(INITIAL_CONFIG);
          return { config: structuredClone(INITIAL_CONFIG), backup_name: 'config.json.bak-1' };
        case 'start_server':
          return { ...INITIAL_STATUS, state: 'running' };
        case 'start_engine':
          if (failStart) throw 'model not found';
          return enginesWith({ [payload!.role as SidecarRole]: { state: 'running' } })[
            payload!.role as SidecarRole
          ];
        case 'stop_engine':
        case 'get_engine_status':
          return enginesWith({})[payload!.role as SidecarRole];
        case 'inspect_gufo_binary':
          return binaryInfo;
        case 'find_local_model': {
          const found = (payload as { names: string[] }).names.find((n) => localFiles.includes(n));
          return found ? `D:\\Models\\${found}` : null;
        }
        case 'hub_list_models':
          return { store: disk.model_store_dir || 'C:\\gufo\\models', problems: [], models: hubModels };
        case 'hub_list_extensions':
          return { store: 'C:\\gufo\\extensions', problems: [], extensions: [] };
        case 'check_path_exists':
          return true;
        case 'mcp_save_config':
        case 'web_search_save_config':
        case 'rag_save_config':
          return payload!.config;
        case 'mcp_get_config':
          return DEFAULT_MCP_CONFIG;
        case 'mcp_list_servers_status':
        case 'mcp_list_all_tools':
          return [];
        default:
          return null;
      }
    });
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        config: structuredClone(INITIAL_CONFIG),
        mcpConfig: DEFAULT_MCP_CONFIG,
        webSearchConfig: DEFAULT_WEB_SEARCH_CONFIG,
      },
      true,
    );
  });

  it('寫入失敗時不顯示已儲存，並保留編輯內容', async () => {
    await renderConfig('server');
    editPort();
    failSave = true;
    fireEvent.click(screen.getByText('儲存伺服器配置'));
    await screen.findByText(/disk full/);

    expect(screen.queryByText('已儲存！')).not.toBeInTheDocument();
    expect(portInput()).toHaveValue(19999);
    expect(useStudioStore.getState().config.port).toBe(12223);

    failSave = false;
    fireEvent.click(screen.getByText('儲存伺服器配置'));
    await screen.findByText('已儲存！');
    expect(disk.port).toBe(19999);
    expect(discardButton()).not.toBeInTheDocument();
  });

  it('切換主分頁再回來，未儲存的內容與標示仍在', async () => {
    await renderConfig('server');
    expect(discardButton()).not.toBeInTheDocument();
    editPort();
    await remount();

    expect(portInput()).toHaveValue(19999);
    expect(screen.getByRole('button', { name: /伺服器與網路.*未儲存/ })).toBeInTheDocument();

    fireEvent.click(discardButton()!);
    expect(portInput()).toHaveValue(12223);
    expect(discardButton()).not.toBeInTheDocument();
    expect(callsOf('save_config')).toEqual([]);
  });

  it('其他頁未儲存的修改不影響本頁的埠號檢查與指令預覽', async () => {
    await renderConfig('server');
    fireEvent.change(portInput(), { target: { value: '12224' } });
    await goTo('嵌入引擎');
    expect(screen.queryByText(/衝突/)).not.toBeInTheDocument();

    // 對話引擎實際使用的仍是已儲存的 12223
    fireEvent.change(screen.getByDisplayValue('12224'), { target: { value: '12223' } });
    expect(screen.getByText('與語言引擎的埠號 (12223) 衝突')).toBeInTheDocument();
    expect(screen.getByText(/serve embedding .*--port 12223/)).toBeInTheDocument();
  });

  it('模型根目錄由伺服器頁儲存，只寫入有變更的欄位', async () => {
    await renderConfig('server');
    fireEvent.change(screen.getByLabelText('模型根目錄'), { target: { value: 'E:\\AI' } });
    fireEvent.click(screen.getByText('儲存伺服器配置'));
    await screen.findByText('已儲存！');
    expect(disk).toEqual({ ...INITIAL_CONFIG, models_root: 'E:\\AI' });
  });

  it('指令預覽使用已儲存的執行檔路徑', async () => {
    await renderConfig('server');
    fireEvent.change(screen.getByDisplayValue(INITIAL_CONFIG.gufo_path), {
      target: { value: 'C:\\draft\\gufo.exe' },
    });
    await goTo('嵌入引擎');
    expect(screen.getByText(/serve embedding /)).not.toHaveTextContent('draft');
    await goTo('伺服器與網路');
    expect(screen.getByDisplayValue('C:\\draft\\gufo.exe')).toBeInTheDocument();
  });

  it('在語言引擎頁編輯與儲存後，其他頁的草稿仍在', async () => {
    await renderConfig('server');
    editPort();
    await goTo('語言引擎');
    fireEvent.click(screen.getByText('儲存語言引擎設定'));
    await screen.findByText('已儲存！');
    expect(disk.port).toBe(12223);
    await goTo('伺服器與網路');
    expect(portInput()).toHaveValue(19999);
  });

  it('套用官方推薦參數不會清掉其他頁的草稿', async () => {
    await renderConfig('server');
    editPort();
    await goTo('語言引擎');
    const card = document.querySelectorAll('.model-family-card:not(.active)')[0];
    fireEvent.click(card);
    await waitFor(() =>
      expect(useStudioStore.getState().settingsDrafts.config).toHaveProperty('model_family'),
    );
    expect(useStudioStore.getState().settingsDrafts.config.port).toBe(19999);
  });

  const draftConfig = () => useStudioStore.getState().settingsDrafts.config;
  const familyCard = (title: string) =>
    screen.getByText(title, { selector: '.model-family-title' }).closest('button')!;

  // 漏掉專屬的處理時，會變成「自訂模型」而不會有任何錯誤
  it.each(LLM_FAMILY_CARDS.filter((card) => card.id !== INITIAL_CONFIG.model_family))(
    '點選 $title 的卡片會切換到該模型',
    async ({ id, title }) => {
      await renderConfig('model');
      fireEvent.click(familyCard(title));
      await waitFor(() => expect(draftConfig()).toHaveProperty('model_family', id));
      expect(familyCard(title)).toHaveTextContent('目前選擇');
    },
  );

  it('選擇 Qwythos 時帶入本機套件，並改為選擇資料夾', async () => {
    const folder = 'Loom\\Qwythos-9B-abliterated-Q8_0';
    localFiles = [folder];
    await renderConfig('model');
    fireEvent.click(familyCard('Qwythos-9B'));
    await screen.findByDisplayValue(`D:\\Models\\${folder}`);
    expect(screen.queryByText(/多模態視覺模型/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('選擇資料夾'));
    await waitFor(() => expect(callsOf('select_folder')).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '儲存語言引擎設定' }));
    await waitFor(() => expect(disk.model_family).toBe('qwythos-9b'));
    expect(disk).toMatchObject({
      model_path: `D:\\Models\\${folder}`,
      served_model_name: 'qwythos-9b',
      speculative: 'mtp',
      mtp_path: '',
      vision_path: '',
      sessions: 1,
      extra_args: '--cache-ram-bytes off',
    });
  });

  it('找不到 Qwythos 套件時提示要自行選擇', async () => {
    await renderConfig('model');
    fireEvent.click(familyCard('Qwythos-9B'));
    expect(await screen.findByText(/找不到套件，請在下方選擇套件資料夾/)).toBeInTheDocument();
  });

  it.each([
    ['model', '儲存語言引擎設定', 'save_config'],
    ['image_engine', '儲存生圖引擎設定', 'save_config'],
    ['rerank_engine', '儲存重排引擎設定', 'save_config'],
    ['embedding_engine', '儲存嵌入引擎設定', 'save_config'],
    ['audio_engine', '儲存語音引擎設定', 'save_config'],
    ['music_engine', '儲存音樂引擎設定', 'save_config'],
    ['model_hub', '儲存模型庫設定', 'save_config'],
    ['server', '儲存伺服器配置', 'save_config'],
    ['web_search', '儲存網路搜尋設定', 'web_search_save_config'],
    ['mcp_tools', '儲存工具策略', 'mcp_save_config'],
  ] as const)('%s 頁的儲存按鈕在固定儲存列，且可以儲存', async (tab, label, cmd) => {
    await renderConfig(tab);
    const button = screen.getByRole('button', { name: label });
    const bar = button.closest('.settings-bar');
    expect(bar).not.toBeNull();
    // sticky 只在父元素範圍內有效，放進卡片就不會固定在畫面底部
    expect(bar!.closest('.config-card')).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(callsOf(cmd)).toHaveLength(1));
  });

  it('切換偏好開關不會寫入其他頁未儲存的修改', async () => {
    await renderConfig('server');
    editPort();
    await goTo('系統偏好');
    const toggle = screen.getAllByRole('checkbox')[0];
    const before = useStudioStore.getState().config.auto_open_gui;
    fireEvent.click(toggle);
    await waitFor(() => expect(disk.auto_open_gui).toBe(!before));

    expect(disk.port).toBe(12223);
    await goTo('伺服器與網路');
    expect(portInput()).toHaveValue(19999);
  });

  it('儲存單一頁面不會寫入其他頁未儲存的修改', async () => {
    await renderConfig('server');
    editPort();
    await goTo('生圖引擎');
    fireEvent.click(screen.getByText('儲存生圖引擎設定'));
    await screen.findByText('已儲存！');

    expect(disk.port).toBe(12223);
    await goTo('伺服器與網路');
    expect(portInput()).toHaveValue(19999);
  });

  it('連續切換兩個偏好都會保留', async () => {
    await renderConfig('preferences');
    const { auto_open_gui, auto_start_server } = useStudioStore.getState().config;
    const [first, second] = screen.getAllByRole('checkbox');
    fireEvent.click(first);
    fireEvent.click(second);
    await waitFor(() => expect(callsOf('save_config')).toHaveLength(2));
    await flush();
    expect(disk.auto_open_gui).toBe(!auto_open_gui);
    expect(disk.auto_start_server).toBe(!auto_start_server);
  });

  it('偏好寫入失敗時還原開關並提示', async () => {
    await renderConfig('preferences');
    failSave = true;
    const toggle = screen.getAllByRole<HTMLInputElement>('checkbox')[0];
    const before = toggle.checked;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(!before);
    await screen.findByText(/disk full/);
    await waitFor(() => expect(toggle.checked).toBe(before));
  });

  it('自訂閒置分鐘數輸入後立即顯示，並存下最後的值', async () => {
    await renderConfig('preferences');
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '4' } });
    expect(input).toHaveValue(4);
    fireEvent.change(input, { target: { value: '45' } });
    expect(input).toHaveValue(45);
    await waitFor(() => expect(disk.sidecar_idle_unload_minutes).toBe(45));
    await flush();
    expect(input).toHaveValue(45);
  });

  it('儲存並啟動：以新設定啟動', async () => {
    await renderConfig('model');
    fireEvent.change(screen.getByDisplayValue(INITIAL_CONFIG.served_model_name), {
      target: { value: 'my-model' },
    });
    fireEvent.click(screen.getByRole('button', { name: /啟動語言引擎|儲存並啟動/ }));
    await waitFor(() => expect(callsOf('start_server')).toHaveLength(1));
    expect(callsOf('start_server')[0].config.served_model_name).toBe('my-model');
  });

  it('儲存並啟動：儲存失敗時不啟動', async () => {
    await renderConfig('model');
    failSave = true;
    fireEvent.click(screen.getByRole('button', { name: /啟動語言引擎|儲存並啟動/ }));
    await screen.findByText(/disk full/);
    await flush();
    expect(callsOf('start_server')).toEqual([]);
  });

  it.each([
    ['image_engine', 'image', '儲存並啟動生圖引擎', '停止生圖引擎'],
    ['rerank_engine', 'rerank', '儲存並啟動重排引擎', '停止重排引擎'],
    ['embedding_engine', 'embedding', '儲存並啟動嵌入引擎', '停止嵌入引擎'],
    ['audio_engine', 'asr', '儲存並啟動語音辨識引擎', '停止語音辨識引擎'],
    ['audio_engine', 'tts', '儲存並啟動語音合成引擎', '停止語音合成引擎'],
    ['music_engine', 'music', '儲存並啟動音樂引擎', '停止音樂引擎'],
  ] as const)('%s 頁先儲存再啟動 %s，之後可以停止', async (tab, role, startLabel, stopLabel) => {
    await renderConfig(tab);
    failSave = true;
    fireEvent.click(screen.getByRole('button', { name: startLabel }));
    await screen.findByText(/disk full/);
    await flush();
    expect(callsOf('start_engine')).toEqual([]);

    failSave = false;
    fireEvent.click(screen.getByRole('button', { name: startLabel }));
    fireEvent.click(await screen.findByRole('button', { name: stopLabel }));
    await screen.findByRole('button', { name: startLabel });
    expect(callsOf('start_engine')).toEqual([{ role }]);
    expect(callsOf('stop_engine')).toEqual([{ role }]);
  });

  it.each(ENGINE_PAGE_TABS)('%s 有對應的設定頁，並可編輯該頁所有引擎的設定', async (tab) => {
    await renderConfig(tab);
    for (const role of rolesOnPage(tab)) {
      fireEvent.change(screen.getByDisplayValue(String(enginePort(INITIAL_CONFIG, role))), {
        target: { value: '19999' },
      });
      const draft = useStudioStore.getState().settingsDrafts.config;
      expect(draft?.[ENGINES[role].configField]).toMatchObject({ port: 19999 });
    }
  });

  it.each(SIDECAR_ROLES)('%s 的設定卡片具備所有共通項目', async (role) => {
    const { configTab, configField, nameKey } = ENGINES[role];
    const name = translate('zh-TW', nameKey);
    await renderConfig(configTab);
    const card = within(screen.getByRole('group', { name }));
    for (const label of ['模型', '對外模型名稱', 'HTTP 埠號', '單次請求上限 (MiB)', '額外參數（選填）']) {
      expect(card.getByLabelText(label)).toBeEnabled();
    }
    for (const button of [`儲存並啟動${name}`, '重新偵測', '模型庫', '選擇資料夾']) {
      expect(card.getAllByRole('button', { name: button }).length).toBeGreaterThan(0);
    }
    expect(card.getByText('複製端點')).toBeInTheDocument();
    expect(card.getByText('複製指令')).toBeInTheDocument();

    fireEvent.click(card.getByLabelText(`開啟 Gufo Studio 時自動啟動${name}`));
    fireEvent.change(card.getByLabelText('單次請求上限 (MiB)'), { target: { value: '32' } });
    expect(useStudioStore.getState().settingsDrafts.config[configField]).toEqual({
      ...INITIAL_CONFIG[configField],
      auto_start: !INITIAL_CONFIG[configField].auto_start,
      max_request_bytes: 32 * 1024 ** 2,
    });
  });

  it.each(SIDECAR_ROLES)('%s 運行中鎖定模型與埠號，仍可修改自動啟動', async (role) => {
    const { configTab, nameKey } = ENGINES[role];
    const name = translate('zh-TW', nameKey);
    useStudioStore.setState({ engines: enginesWith({ [role]: { state: 'running' } }) });
    await renderConfig(configTab);
    const card = within(screen.getByRole('group', { name }));
    for (const label of ['模型', '對外模型名稱', 'HTTP 埠號', '單次請求上限 (MiB)', '額外參數（選填）']) {
      expect(card.getByLabelText(label)).toBeDisabled();
    }
    expect(card.getByLabelText(`開啟 Gufo Studio 時自動啟動${name}`)).toBeEnabled();
  });

  it('啟動語音辨識引擎時，不寫入語音合成引擎未儲存的修改', async () => {
    await renderConfig('audio_engine');
    fireEvent.change(screen.getByDisplayValue('12228'), { target: { value: '19998' } });
    fireEvent.change(screen.getByDisplayValue('12227'), { target: { value: '19997' } });
    fireEvent.click(screen.getByRole('button', { name: '儲存並啟動語音辨識引擎' }));
    await waitFor(() => expect(callsOf('start_engine')).toEqual([{ role: 'asr' }]));
    expect(disk.asr_server.port).toBe(19997);
    expect(disk.tts_server.port).toBe(12228);
    expect(screen.getByDisplayValue('19998')).toBeInTheDocument();
  });

  it('切換音樂模型版本時，模型與對外名稱一起變更', async () => {
    await renderConfig('music_engine');
    fireEvent.change(screen.getByLabelText('官方模型版本'), { target: { value: 'yue2-3b-legacy' } });
    expect(useStudioStore.getState().settingsDrafts.config.music_server).toMatchObject({
      model_path: 'yue2-3b-legacy',
      served_model_name: 'yue2-3b-legacy',
    });
  });

  it('官方模型尚未安裝時，可前往模型庫安裝', async () => {
    hubModels = [
      { id: 'qwen3-asr', status: 'available', downloadable: true, default_bytes: 4.4e9, components: [] },
      { id: 'qwen3-tts', status: 'installed', downloadable: true, default_bytes: 5e9, components: [] },
    ];
    await renderConfig('audio_engine');
    expect(await screen.findByText('官方模型 · 尚未安裝（4.4 GB）')).toBeInTheDocument();
    expect(screen.getByText('官方模型 · 已安裝')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '前往模型庫安裝' }));
    expect(useStudioStore.getState().configSubTab).toBe('model_hub');
  });

  it('官方模型未安裝但本機已有同款模型時，說明會使用本機模型', async () => {
    hubModels = [
      { id: 'qwen3-asr', status: 'available', downloadable: true, default_bytes: 4.4e9, components: [] },
      { id: 'qwen3-tts', status: 'available', downloadable: true, default_bytes: 5e9, components: [] },
    ];
    localFiles = ['Qwen3-ASR-1.7B\\config.json'];
    await renderConfig('audio_engine');
    const asr = within(screen.getByRole('group', { name: '語音辨識引擎' }));
    expect(
      await asr.findByText('官方模型未安裝，將使用本機的 Qwen3-ASR-1.7B'),
    ).toBeInTheDocument();
    expect(asr.getByRole('button', { name: '前往模型庫安裝' })).toHaveClass('btn-secondary');

    const tts = within(screen.getByRole('group', { name: '語音合成引擎' }));
    expect(tts.getByText('官方模型 · 尚未安裝（5.0 GB）')).toBeInTheDocument();
    expect(tts.getByRole('button', { name: '前往模型庫安裝' })).toHaveClass('btn-primary');
  });

  it('同頁引擎的新埠號尚未儲存時，仍以已儲存的埠號檢查衝突', async () => {
    await renderConfig('audio_engine');
    fireEvent.change(screen.getByDisplayValue('12228'), { target: { value: '19998' } });
    fireEvent.change(screen.getByDisplayValue('12227'), { target: { value: '12228' } });
    // 只儲存語音辨識引擎時，語音合成引擎的埠號還是 12228
    expect(screen.getByRole('button', { name: '儲存並啟動語音辨識引擎' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '儲存語音引擎設定' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '儲存並啟動語音辨識引擎' })).toBeEnabled(),
    );
    expect(disk.asr_server.port).toBe(12228);
    expect(disk.tts_server.port).toBe(19998);
  });

  it.each([
    ['0.39.0', '需要 Gufo v0.40.0 以上，請更新 gufo.exe。'],
    ['0.43.0', '缺少需要的擴充，請到模型庫安裝；清單中沒有時，請更新 gufo.exe。'],
  ])('gufo %s 沒有嵌入擴充時，說明原因', async (version, reason) => {
    binaryInfo = { version, supports_embedding_gemma2: false };
    await renderConfig('embedding_engine');
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByText(`Gufo v${version} 無法使用嵌入引擎`)).toBeInTheDocument();
  });

  it('自動偵測找不到模型時，保留原本的路徑', async () => {
    await renderConfig('rerank_engine');
    fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'E:\\my-reranker' } });
    fireEvent.click(screen.getByRole('button', { name: '自動偵測' }));
    await screen.findByText('模型根目錄中沒有 Qwen3-Reranker-0.6B');
    expect(callsOf('find_local_model')).toEqual([{ names: ['Qwen3-Reranker-0.6B'] }]);
    expect(screen.getByLabelText('模型')).toHaveValue('E:\\my-reranker');
  });

  it('模型庫位置儲存後重新讀取清單，儲存前不可安裝', async () => {
    hubModels = [
      { id: 'qwen3-asr', status: 'available', downloadable: true, default_bytes: 4.4e9, components: [] },
    ];
    await renderConfig('model_hub');
    expect(screen.getByText('目前使用：C:\\gufo\\models')).toBeInTheDocument();
    const install = screen.getByRole('button', { name: '安裝' });
    expect(install).toBeEnabled();

    fireEvent.change(screen.getByLabelText('模型庫位置'), { target: { value: 'E:\\store' } });
    expect(install).toBeDisabled();
    expect(callsOf('hub_list_models')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '儲存模型庫設定' }));
    expect(await screen.findByText('目前使用：E:\\store')).toBeInTheDocument();
    expect(disk).toEqual({ ...INITIAL_CONFIG, model_store_dir: 'E:\\store' });
    expect(install).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '恢復預設' }));
    expect(screen.getByLabelText('模型庫位置')).toHaveValue('');
  });

  it('引擎啟動失敗時提示原因', async () => {
    failStart = true;
    await renderConfig('audio_engine');
    fireEvent.click(screen.getByRole('button', { name: '儲存並啟動語音合成引擎' }));
    await screen.findByText('啟動語音合成引擎失敗：model not found');
    expect(useStudioStore.getState().activeTab).toBe('logs');
    expect(screen.getByRole('button', { name: '儲存並啟動語音合成引擎' })).toBeEnabled();
  });

  it('區域網路要設定 API Key 才能連入，並顯示連線網址', async () => {
    await renderConfig('server');
    expect(screen.getAllByText('尚未設定 API Key，只接受本機連線').length).toBeGreaterThan(0);
    expect(screen.queryByText(/區域網路的裝置請連到/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '隨機生成' }));
    expect(screen.getByText('區域網路可透過 HTTPS 連線')).toBeInTheDocument();
    expect(
      screen.getByText('區域網路的裝置請連到：https://192.168.1.20:12443/v1'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /127\.0\.0\.1/ }));
    expect(screen.getByText('只接受本機連線')).toBeInTheDocument();
    expect(screen.queryByText(/區域網路的裝置請連到/)).toBeNull();
  });

  it.each([true, false])('其他引擎讓 HTTPS 執行中 (%s) 時，提醒變更要重新啟動才生效', async (httpsRunning) => {
    await renderConfig('server', { httpsRunning });
    expect(screen.queryAllByText(/要重新啟動 Gufo Studio 才會生效/)).toHaveLength(
      httpsRunning ? 1 : 0,
    );
  });

  it('API 指南不提供區域網路的 HTTP 網址', async () => {
    await renderConfig('api_guide');
    expect(screen.queryByText(/192\.168\.1\.20/)).toBeNull();
    act(() =>
      useStudioStore.setState((s) => ({ config: { ...s.config, api_key: 'sk-lan' } })),
    );
    expect(screen.getByText('LAN: https://192.168.1.20:12443/v1')).toBeInTheDocument();
    expect(screen.queryByText(/http:\/\/192\.168/)).toBeNull();
  });

  it('停止引擎不受設定寫入失敗影響', async () => {
    useStudioStore.setState({ engines: enginesWith({ image: { state: 'running' } }) });
    await renderConfig('image_engine');
    failSave = true;
    fireEvent.click(screen.getByRole('button', { name: /停止生圖/ }));
    await waitFor(() => expect(callsOf('stop_engine')).toEqual([{ role: 'image' }]));
    expect(callsOf('save_config')).toEqual([]);
  });

  it('引擎運行中仍可捨棄未儲存的變更', async () => {
    useStudioStore.getState().updateSettingsDraft('config', (prev) => ({ ...prev, port: 19999 }));
    await renderConfig('server', { running: true });
    fireEvent.click(discardButton()!);
    expect(portInput()).toHaveValue(12223);
  });

  it('切換模型設定檔只取代對話引擎頁的內容', async () => {
    const profile = { ...toProfileSnapshot('p1', '設定檔一', INITIAL_CONFIG), context: 65536 };
    useStudioStore.setState({ config: { ...INITIAL_CONFIG, model_profiles: [profile] } });
    const store = useStudioStore.getState();
    store.updateSettingsDraft('config', (prev) => ({ ...prev, port: 19999, context: 1 }));
    await store.switchProfileAndRestart('p1');

    expect(disk.context).toBe(65536);
    expect(disk.active_profile_id).toBe('p1');
    expect(disk.port).toBe(12223);
    expect(useStudioStore.getState().settingsDrafts.config).toEqual({ port: 19999 });
  });

  it('建立設定檔失敗後重試，不會重複建立', async () => {
    await renderConfig('model');
    fireEvent.click(screen.getByRole('button', { name: /另存|新增設定檔|儲存為/ }));
    fireEvent.change(screen.getByPlaceholderText(/設定檔|名稱/), { target: { value: '我的設定' } });
    failSave = true;
    const form = screen.getByPlaceholderText(/設定檔|名稱/).closest('form')!;
    fireEvent.submit(form);
    await screen.findByText(/disk full/);
    failSave = false;
    fireEvent.submit(form);
    await waitFor(() => expect(callsOf('save_config')).toHaveLength(2));
    await flush();
    expect(disk.model_profiles.filter((p) => p.name === '我的設定')).toHaveLength(1);
    expect(discardButton()).not.toBeInTheDocument();
  });

  it.each(['server', 'model'] as const)('%s 頁還原預設前先確認，取消時不變更', async (tab) => {
    await renderConfig(tab);
    fireEvent.click(screen.getByText('還原預設配置'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await flush();
    expect(callsOf('reset_config')).toEqual([]);

    fireEvent.click(screen.getByText('還原預設配置'));
    fireEvent.click(await screen.findByRole('button', { name: '備份並還原' }));
    await waitFor(() => expect(callsOf('reset_config')).toHaveLength(1));
  });

  it('還原預設的確認內容列出自訂設定檔數量，不計入系統自動保存的快照', async () => {
    const profiles = ['p1', 'p2', '__family_custom'].map((id) =>
      toProfileSnapshot(id, id, INITIAL_CONFIG),
    );
    useStudioStore.setState({ config: { ...INITIAL_CONFIG, model_profiles: profiles } });
    await renderConfig('server');
    fireEvent.click(screen.getByText('還原預設配置'));
    expect(await screen.findByText(/對話 2 個、生圖 0 個/)).toBeInTheDocument();
  });

  it('還原預設配置會清除未儲存的內容', async () => {
    await renderConfig('server');
    editPort();
    fireEvent.click(screen.getByText('還原預設配置'));
    fireEvent.click(await screen.findByRole('button', { name: '備份並還原' }));
    await waitFor(() => expect(portInput()).toHaveValue(12223));
    expect(discardButton()).not.toBeInTheDocument();
  });

  it('還原預設失敗時保留設定與未儲存的內容', async () => {
    failSave = true;
    await renderConfig('server');
    editPort();
    fireEvent.click(screen.getByText('還原預設配置'));
    fireEvent.click(await screen.findByRole('button', { name: '備份並還原' }));
    await waitFor(() => expect(callsOf('reset_config')).toHaveLength(1));
    await flush();
    expect(portInput()).toHaveValue(19999);
    expect(discardButton()).toBeInTheDocument();
  });

  it('網路搜尋與 MCP 策略的未儲存內容也會保留', async () => {
    await renderConfig('web_search');
    const allowlist = screen.getByText(/^網域白名單/).parentElement!.querySelector('textarea')!;
    fireEvent.change(allowlist, { target: { value: 'example.com' } });
    await goTo('工具與 MCP');
    fireEvent.click(screen.getByRole('checkbox', { name: /^web_search/i }));
    await goTo('網路搜尋');
    expect(screen.getByDisplayValue('example.com')).toBeInTheDocument();

    fireEvent.click(discardButton()!);
    expect(screen.queryByDisplayValue('example.com')).not.toBeInTheDocument();
    await goTo('工具與 MCP');
    expect(screen.getByRole('checkbox', { name: /^web_search/i })).not.toBeChecked();
  });
});
