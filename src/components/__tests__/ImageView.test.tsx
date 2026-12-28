import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_CONFIG,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { GufoServerConfig, ImageModelProfile } from '../../types';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { sendImageRequest } from '../../utils/imageRequest';
import { ImageView } from '../ImageView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// jsdom 不會載入圖片，縮圖永遠不會產生
vi.mock('../../utils/imageEncoding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/imageEncoding')>()),
  createJpegThumbnailBase64: async () => 'THUMB',
}));

const pristine = useStudioStore.getState();

const profile: ImageModelProfile = {
  id: 'img1',
  name: '生圖設定一',
  model_family: 'qwen-image-2.1',
  model_path: 'D:\\models\\one',
  served_model_name: 'One',
  steps_default: 40,
  loras: '',
  lora_defaults: '',
  extra_args: '',
};

let failSave: boolean;
let disk: GufoServerConfig | null;

const imageDraft = () => useStudioStore.getState().settingsDrafts.config.image_server;
const editImagePage = () =>
  useStudioStore.getState().updateSettingsDraft('config', (prev) => ({
    ...prev,
    port: 19999,
    image_server: { ...prev.image_server, model_path: 'D:\\unsaved' },
  }));

function pickProfile() {
  render(
    <ToastProvider>
      <ImageView
        status={INITIAL_STATUS}
        configuredModelFamily="qwen3.8-flash-next"
        configuredImageFamily="qwen-image-2.1-turbo"
      />
    </ToastProvider>,
  );
  fireEvent.change(screen.getByLabelText('快速切換生圖模型設定檔'), { target: { value: 'img1' } });
}

describe('ImageView 快速切換設定檔', () => {
  beforeEach(() => {
    failSave = false;
    disk = null;
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'save_config') {
        if (failSave) throw 'disk full';
        disk = payload!.config as GufoServerConfig;
        return null;
      }
      if (cmd === 'image_gallery_get_settings') return { autoSave: false };
      return cmd === 'image_gallery_list' ? [] : null;
    });
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        config: {
          ...INITIAL_CONFIG,
          image_server: { ...INITIAL_CONFIG.image_server, profiles: [profile] },
        },
      },
      true,
    );
  });

  it('沒有未儲存內容時直接切換', async () => {
    pickProfile();
    await screen.findByText('已切換生圖設定檔：生圖設定一');
    expect(disk?.image_server.model_path).toBe(profile.model_path);
  });

  it('寫入失敗時只顯示錯誤', async () => {
    failSave = true;
    pickProfile();
    await screen.findByText(/disk full/);
    expect(screen.queryByText(/已切換生圖設定檔/)).not.toBeInTheDocument();
  });

  it('生圖引擎頁有未儲存內容時先確認，切換後捨棄該頁草稿', async () => {
    editImagePage();
    pickProfile();
    fireEvent.click(await screen.findByRole('button', { name: '捨棄並切換' }));
    await screen.findByText('已切換生圖設定檔：生圖設定一');

    expect(disk?.image_server.model_path).toBe(profile.model_path);
    expect(imageDraft()).toBeUndefined();
    expect(useStudioStore.getState().settingsDrafts.config.port).toBe(19999);
  });

  it('取消切換時保留未儲存內容', async () => {
    editImagePage();
    pickProfile();
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByText('捨棄並切換')).not.toBeInTheDocument());

    expect(disk).toBeNull();
    expect(imageDraft()?.model_path).toBe('D:\\unsaved');
  });
});

describe('ImageView 取消生成', () => {
  const lora = { name: 'fix', path: 'fix.safetensors' };
  let finishRestart: (outcome: string) => void;
  let requests: Array<Record<string, unknown>>;
  let answer: (response: Response) => void;

  const startButton = () => screen.getByRole('button', { name: /^開始生成圖片/ });
  const setImageState = (state: 'running' | 'starting') =>
    act(() => useStudioStore.setState({ engines: enginesWith({ image: { state, pid: 42 } }) }));

  beforeEach(() => {
    requests = [];
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'restart_image_engine') {
        return new Promise((resolve) => (finishRestart = resolve));
      }
      if (cmd === 'get_engine_status') {
        return enginesWith({ image: { state: 'running', pid: 43 } }).image;
      }
      if (cmd === 'image_gallery_get_settings') return { outputDir: '', autoSave: false };
      return cmd === 'image_gallery_list' ? [] : null;
    });
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (!url.endsWith('/images/generations')) {
        return Promise.resolve(new Response(JSON.stringify([lora])));
      }
      requests.push(JSON.parse(init!.body as string));
      return new Promise<Response>((resolve, reject) => {
        answer = resolve;
        init!.signal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        engines: enginesWith({ image: { state: 'running', pid: 42 } }),
      },
      true,
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('等引擎重新啟動後才送出下一個請求，並保留使用者選的 LoRA', async () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    fireEvent.change(await screen.findByDisplayValue('沿用伺服器預設'), {
      target: { value: 'custom' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'fix' }));
    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), { target: { value: '貓' } });
    fireEvent.click(startButton());
    await waitFor(() => expect(requests).toHaveLength(1));
    const { served_model_name } = useStudioStore.getState().engines.image;
    expect(screen.getByText(new RegExp(`^${served_model_name} 圖像擴散採樣中`))).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^取消生成/ }));
    await screen.findByText(/已取消圖片生成。生圖引擎正在重新載入/);
    expect(invokeMock).toHaveBeenCalledWith('restart_image_engine', {
      role: 'image',
      pid: 42,
      reason: 'cancelled',
    });

    setImageState('starting');
    fireEvent.click(startButton());
    await screen.findByText(/就緒後將自動開始生成/);
    expect(requests).toHaveLength(1);

    await act(async () => finishRestart('restarted'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(screen.queryByText(/就緒後將自動開始生成/)).not.toBeInTheDocument();
    expect(requests[1].loras).toEqual([{ name: 'fix', scale: 0.8 }]);
    expect(invokeMock).not.toHaveBeenCalledWith('wake_sidecar_engine', expect.anything());

    await act(async () => answer(new Response('{"data":[{"b64_json":"QUJD"}]}')));
    expect(await screen.findByRole('img', { name: '貓' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'fix' })).toBeChecked();
  });

  it('從對話取消生圖時，同樣顯示等待中並保留 LoRA', async () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    fireEvent.change(await screen.findByDisplayValue('沿用伺服器預設'), {
      target: { value: 'custom' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'fix' }));
    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), { target: { value: '貓' } });

    const chat = new AbortController();
    await act(async () => {
      const stopped = sendImageRequest('image', 'http://engine/v1/images/generations', {
        body: '{}',
        signal: chat.signal,
      });
      chat.abort();
      await stopped.catch(() => {});
    });
    setImageState('starting');
    fireEvent.click(startButton());
    await screen.findByText(/就緒後將自動開始生成/);
    expect(requests).toHaveLength(1);

    await act(async () => finishRestart('restarted'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1].loras).toEqual([{ name: 'fix', scale: 0.8 }]);
    await act(async () => answer(new Response('{"data":[{"b64_json":"QUJD"}]}')));
  });

  it('引擎不是由本程式啟動時提醒手動重新啟動', async () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), { target: { value: '貓' } });
    fireEvent.click(startButton());
    await waitFor(() => expect(requests).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /^取消生成/ }));
    await screen.findByText(/已取消圖片生成/);
    await act(async () => finishRestart('manual'));
    expect(await screen.findByText(/請手動重新啟動引擎/)).toBeInTheDocument();
  });
});

describe('ImageView 生圖前的記憶體檢查', () => {
  const GIB = 2 ** 30;
  const stopLabel = '停止語言引擎並生成';
  // 是否已同意會保留到對話引擎更換為止，所以每個測試使用不同的程序
  let nextPid = 100;
  let primaryPid: number | null;
  let availableGib: number;
  let failNext: boolean;
  let failStop: boolean;
  let requests: string[];
  const calls = (cmd: string) => invokeMock.mock.calls.filter(([name]) => name === cmd).length;

  beforeEach(() => {
    primaryPid = nextPid++;
    availableGib = 20;
    failNext = false;
    failStop = false;
    requests = [];
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'check_image_memory') {
        return {
          available_bytes: availableGib * GIB,
          required_bytes: 39 * GIB,
          primary_bytes: primaryPid ? 42 * GIB : 0,
          primary_pid: primaryPid,
        };
      }
      if (cmd === 'stop_server') {
        if (failStop) throw 'access denied';
        return INITIAL_STATUS;
      }
      if (cmd === 'restart_image_engine') return 'restarted';
      if (cmd === 'get_engine_status') {
        return enginesWith({ image: { state: 'running', pid: 43 } }).image;
      }
      if (cmd === 'image_gallery_get_settings') return { outputDir: '', autoSave: false };
      return cmd === 'image_gallery_list' ? [] : null;
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/images/generations')) return new Response('[]');
      requests.push((JSON.parse(init!.body as string) as { prompt: string }).prompt);
      if (failNext) {
        failNext = false;
        const error = { message: 'HIP out of memory', code: 'image_generation_failed' };
        return new Response(JSON.stringify({ error }), { status: 500 });
      }
      return new Response('{"data":[{"b64_json":"QUJD"}]}');
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        engines: enginesWith({ image: { state: 'running', pid: 42 } }),
      },
      true,
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const show = async (status = INITIAL_STATUS) => {
    const view = render(
      <ToastProvider>
        <ImageView
          status={status}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    // 等圖庫設定載入，否則會以預設的自動存檔處理圖片
    await act(async () => {});
    return view;
  };
  const generate = (prompt: string) => {
    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), { target: { value: prompt } });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
  };
  const click = async (name: string) =>
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));

  it('足夠時直接生成', async () => {
    availableGib = 60;
    await show();
    generate('貓');
    await screen.findByRole('img', { name: '貓' });
    expect(calls('check_image_memory')).toBe(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('可先停止對話引擎再生成', async () => {
    await show();
    generate('貓');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('需要約 39.0 GB 的虛擬記憶體，目前只剩 20.0 GB');
    expect(dialog).toHaveTextContent('GPU 記憶體也會計入這個額度');
    expect(dialog).toHaveTextContent('可釋放約 42.0 GB');
    expect(requests).toEqual([]);

    await click(stopLabel);
    await screen.findByRole('img', { name: '貓' });
    expect(calls('stop_server')).toBe(1);
  });

  it('停止失敗時不生成', async () => {
    failStop = true;
    await show();
    generate('貓');
    await click(stopLabel);
    await screen.findByText(/停止語言引擎失敗：access denied/);
    expect(requests).toEqual([]);
  });

  it('取消時不生成也不停止引擎', async () => {
    await show();
    generate('貓');
    await click('取消');
    await screen.findByText('已取消圖片生成。');
    expect(requests).toEqual([]);
    expect(calls('stop_server')).toBe(0);
  });

  it('選擇仍要生成後，同一座對話引擎不再詢問', async () => {
    await show();
    generate('貓');
    await click('仍要生成');
    await screen.findByRole('img', { name: '貓' });
    generate('狗');
    await screen.findByRole('img', { name: '狗' });
    expect(calls('stop_server')).toBe(0);
    expect(requests).toEqual(['貓', '狗']);
  });

  it('佇列只在開始時詢問一次；取消時任務保留為待執行', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: '批次貼上' }));
    fireEvent.change(screen.getByPlaceholderText(/^每行一個 Prompt/), {
      target: { value: '貓\n狗' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^加入 2/ }));

    fireEvent.click(screen.getByRole('button', { name: '開始執行 (2)' }));
    await click('取消');
    await screen.findByRole('button', { name: '開始執行 (2)' });
    expect(requests).toEqual([]);

    // 停止對話引擎後仍不足，後續任務也不可再停下來詢問
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (2)' }));
    await click(stopLabel);
    await waitFor(() => expect(requests).toEqual(['貓', '狗']));
    await screen.findByRole('button', { name: '開始執行 (0)' });
    expect(calls('stop_server')).toBe(1);
    expect(calls('check_image_memory')).toBe(2);
  });

  it('引擎中途失敗時顯示原因並重新啟動，再次生成前重新詢問', async () => {
    failNext = true;
    await show();
    generate('貓');
    await click('仍要生成');
    const error = await screen.findByText(/HTTP 500: HIP out of memory/);
    expect(error).toHaveTextContent('可能是虛擬記憶體不足');
    expect(calls('restart_image_engine')).toBe(1);
    expect(screen.getByText(/^生圖引擎正在重新載入/)).toBeInTheDocument();

    generate('貓');
    await click('仍要生成');
    await screen.findByRole('img', { name: '貓' });
    expect(calls('check_image_memory')).toBe(2);
    expect(screen.queryByText(/HTTP 500/)).not.toBeInTheDocument();
  });

  it('佇列開始時就以最大的尺寸檢查，途中不再詢問', async () => {
    const addJob = (prompt: string, size: string) => {
      const [w, h] = size.split('x');
      fireEvent.change(screen.getByLabelText('輸出寬度'), { target: { value: w } });
      fireEvent.change(screen.getByLabelText('輸出高度'), { target: { value: h } });
      fireEvent.click(screen.getByRole('button', { name: '批次貼上' }));
      fireEvent.change(screen.getByPlaceholderText(/^每行一個 Prompt/), {
        target: { value: prompt },
      });
      fireEvent.click(screen.getByRole('button', { name: /^加入 1/ }));
    };
    availableGib = 60;
    await show();
    addJob('貓', '1024x1024');
    addJob('狗', '2048x2048');
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (2)' }));
    await waitFor(() => expect(requests).toEqual(['貓', '狗']));
    await screen.findByRole('img', { name: '狗' });
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'check_image_memory')).toEqual([
      ['check_image_memory', { pixels: 2048 * 2048 }],
    ]);
  });

  it('佇列中引擎失敗時，下一個任務重新檢查記憶體', async () => {
    failNext = true;
    availableGib = 60;
    await show();
    fireEvent.click(screen.getByRole('button', { name: '批次貼上' }));
    fireEvent.change(screen.getByPlaceholderText(/^每行一個 Prompt/), {
      target: { value: '貓\n狗\n鳥' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^加入 3/ }));
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (3)' }));
    await waitFor(() => expect(requests).toEqual(['貓', '狗', '鳥']));
    await screen.findByRole('img', { name: '鳥' });
    expect(calls('restart_image_engine')).toBe(1);
    // 開始時一次，失敗後一次；成功的任務之間不重複檢查
    expect(calls('check_image_memory')).toBe(2);
  });

  it('佇列中停止對話引擎失敗時，下一個任務會再詢問', async () => {
    failStop = true;
    await show();
    fireEvent.click(screen.getByRole('button', { name: '批次貼上' }));
    fireEvent.change(screen.getByPlaceholderText(/^每行一個 Prompt/), {
      target: { value: '貓\n狗' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^加入 2/ }));
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (2)' }));
    await click(stopLabel);
    await waitFor(() => expect(calls('check_image_memory')).toBe(2));
    await click('取消');
    await screen.findByRole('button', { name: '開始執行 (1)' });
    expect(requests).toEqual([]);
  });

  it('對話引擎未執行時不提供停止', async () => {
    primaryPid = null;
    await show();
    generate('貓');
    expect(await screen.findByRole('dialog')).toHaveTextContent('建議先停止其他引擎');
    expect(screen.queryByRole('button', { name: stopLabel })).not.toBeInTheDocument();
    await click('仍要生成');
    await screen.findByRole('img', { name: '貓' });
  });

  it('由主引擎生圖時不檢查，避免停止正在使用的引擎', async () => {
    useStudioStore.setState({ engines: enginesWith({}) });
    await show({ ...INITIAL_STATUS, state: 'running', model_family: 'qwen-image-2.1-turbo' });
    generate('貓');
    await screen.findByRole('img', { name: '貓' });
    expect(calls('check_image_memory')).toBe(0);
  });

  it('詢問期間離開頁面時關閉視窗，不再生成', async () => {
    const view = await show();
    generate('貓');
    await screen.findByRole('dialog');
    // 保留 ToastProvider，只卸載生圖頁
    view.rerender(<ToastProvider>{null}</ToastProvider>);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(requests).toEqual([]);
    expect(calls('stop_server')).toBe(0);
  });
});

describe('ImageView 佇列', () => {
  it('任務立刻失敗時標示錯誤並繼續，不會重複執行同一個任務', async () => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: '', autoSave: false };
      return cmd === 'image_gallery_list' ? [] : null;
    });
    const engines = enginesWith({ image: { state: 'running', pid: 42 } });
    useStudioStore.setState({ ...pristine, locale: 'zh-TW', engines }, true);
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    fireEvent.change(await screen.findByLabelText('輸出寬度'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('輸出高度'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: '批次貼上' }));
    fireEvent.change(screen.getByPlaceholderText(/^每行一個 Prompt/), {
      target: { value: '貓\n狗\n鳥' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^加入 3/ }));
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (3)' }));
    expect(await screen.findByRole('button', { name: '開始執行 (0)' })).toBeInTheDocument();
    expect(screen.getAllByText(/ · 寬度與高度必須為 32 的倍數/)).toHaveLength(3);
  });
});

describe('ImageView 專案與無痕模式', () => {
  let gallery: Array<{ id: string; projectId: string | null; prompt: string }>;
  let answer: (response: Response) => void;
  let fetchSignal: AbortSignal | undefined;

  const element = (scope: { projectId?: string | null; incognito?: boolean }) => (
    <ToastProvider>
      <ImageView
        {...scope}
        status={INITIAL_STATUS}
        configuredModelFamily="qwen3.8-flash-next"
        configuredImageFamily="qwen-image-2.1-turbo"
      />
    </ToastProvider>
  );
  const generate = async (prompt: string) => {
    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), { target: { value: prompt } });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
    await waitFor(() => expect(fetchSignal).toBeDefined());
  };
  const imageReply = () => new Response('{"data":[{"b64_json":"QUJD"}]}');
  const savedRequests = () =>
    invokeMock.mock.calls
      .filter(([cmd]) => cmd === 'image_gallery_save_item')
      .map(([, payload]) => (payload as { req: { projectId: string | null } }).req);

  beforeEach(() => {
    gallery = [
      { id: 'g1', projectId: null, prompt: '一般的圖' },
      { id: 'g2', projectId: 'p2', prompt: '專案二的圖' },
    ];
    fetchSignal = undefined;
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_save_item') return { id: 'new', modelName: 'm' };
      if (cmd !== 'image_gallery_list') return null;
      return gallery
        .filter((item) => item.projectId === payload!.projectId)
        .map((item) => ({ ...item, loras: [], guidanceScale: 1, strength: 1, size: '', steps: 8 }));
    });
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (!url.endsWith('/images/generations')) return Promise.resolve(new Response('[]'));
      fetchSignal = init!.signal!;
      return new Promise<Response>((resolve, reject) => {
        answer = resolve;
        fetchSignal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState(
      { ...pristine, locale: 'zh-TW', engines: enginesWith({ image: { state: 'running' } }) },
      true,
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('生成途中切換專案時，圖片仍存到原本的專案，畫面維持新專案的圖庫', async () => {
    const { rerender } = render(element({ projectId: null }));
    await screen.findByText('一般的圖');
    await generate('貓');
    rerender(element({ projectId: 'p2' }));
    expect(screen.queryByText('一般的圖')).not.toBeInTheDocument();
    await screen.findByText('專案二的圖');

    await act(async () => answer(imageReply()));
    await waitFor(() => expect(savedRequests()).toEqual([expect.objectContaining({ projectId: null })]));
    await screen.findByText('專案二的圖');
    expect(screen.queryByText('一般的圖')).not.toBeInTheDocument();
  });

  it('無痕模式不讀寫圖庫，圖片只留在畫面上', async () => {
    render(element({ projectId: 'p2', incognito: true }));
    await generate('祕密');
    expect(useWorkspaceStore.getState().incognitoHasContent).toBe(true);
    await act(async () => answer(imageReply()));

    expect(await screen.findByRole('img', { name: '祕密' })).toBeInTheDocument();
    expect(invokeMock.mock.calls.filter(([cmd]) => String(cmd).startsWith('image_gallery'))).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: '匯出 PNG' }));
    expect(
      invokeMock.mock.calls
        .filter(([cmd]) => cmd === 'image_gallery_export_png')
        .map(([, payload]) => payload),
    ).toEqual([
      expect.objectContaining({ id: null, metadata: null, stripMetadata: true }),
    ]);
  });

  it('無痕圖片可手動保存至一般或指定專案，並標記為已保存', async () => {
    const first = render(element({ projectId: null, incognito: true }));
    await generate('貓貓');
    await act(async () => answer(imageReply()));
    await screen.findByRole('img', { name: '貓貓' });

    const beforeRev = useWorkspaceStore.getState().contentRevision;
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(savedRequests()).toEqual([expect.objectContaining({ projectId: null })]),
    );
    expect(useWorkspaceStore.getState().contentRevision).toBe(beforeRev + 1);
    const savedBtn = await screen.findByRole('button', { name: '已保存' });
    expect(savedBtn).toBeDisabled();
    expect(screen.getByText('已保存', { selector: '.image-card-badge' })).toBeInTheDocument();
    first.unmount();

    useWorkspaceStore.setState({
      projects: [
        { id: 'p1', name: '專案一', instructions: '', incognitoDefault: false, createdAt: 1, updatedAt: 1 },
        { id: 'p2', name: '專案二', instructions: '', incognitoDefault: false, createdAt: 2, updatedAt: 2 },
      ],
    });
    render(element({ projectId: 'p2', incognito: true }));
    await generate('狗狗');
    await act(async () => answer(imageReply()));
    await screen.findByRole('img', { name: '狗狗' });

    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const dialog = await screen.findByRole('dialog', { name: '選擇保存位置' });
    expect(within(dialog).getByRole('button', { name: '一般' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '專案一' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '專案二' }));
    await waitFor(() => expect(savedRequests()).toHaveLength(2));
    expect(savedRequests()[1]).toEqual(expect.objectContaining({ projectId: 'p2' }));
    expect(await screen.findByRole('button', { name: '已保存' })).toBeDisabled();
  });

  it('可從外部匯入含參數與純圖片 PNG 至目前專案圖庫，並拒絕非 PNG', async () => {
    const makePngFile = (name: string, width: number, height: number) => {
      const bytes = new Uint8Array(24);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const view = new DataView(bytes.buffer);
      view.setUint32(8, 13, false);
      bytes.set([0x49, 0x48, 0x44, 0x52], 12);
      view.setUint32(16, width, false);
      view.setUint32(20, height, false);
      return new File([bytes], name, { type: 'image/png', lastModified: 1_750_000_000_000 });
    };

    const metaPng = makePngFile('with-meta.png', 1344, 768);
    const cleanPng = makePngFile('clean.png', 1024, 1024);

    let readCount = 0;
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_read_png_metadata') {
        readCount += 1;
        if (readCount === 1) {
          return {
            prompt: 'imported forest',
            negativePrompt: 'blurry',
            modelName: 'Qwen-Image-2.1-Turbo',
            mode: 'generate',
            size: '1344x768',
            steps: 8,
            seed: 777,
            guidanceScale: 1.0,
            strength: 1.0,
            background: 'auto',
            loras: [],
          };
        }
        return null;
      }
      return baseImpl(cmd, payload);
    });

    const inc = render(element({ projectId: 'p2', incognito: true }));
    expect(screen.queryByRole('button', { name: '匯入' })).toBeNull();
    inc.unmount();

    render(element({ projectId: 'p2', incognito: false }));
    await screen.findByText('專案二的圖');
    const beforeRev = useWorkspaceStore.getState().contentRevision;
    const input = screen.getByLabelText(/^從外部匯入 PNG/) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [metaPng, cleanPng] } });

    await waitFor(() => expect(savedRequests()).toHaveLength(2));
    const reqs = savedRequests() as unknown as Array<{
      projectId: string | null;
      metadata: { prompt: string; size: string; steps: number; seed: number | null; modelName: string };
    }>;
    expect(reqs[0]).toMatchObject({
      projectId: 'p2',
      metadata: {
        prompt: 'imported forest',
        size: '1344x768',
        steps: 8,
        seed: 777,
        modelName: 'Qwen-Image-2.1-Turbo',
      },
    });
    expect(reqs[1]).toMatchObject({
      projectId: 'p2',
      metadata: {
        prompt: '',
        size: '1024x1024',
        steps: 0,
        seed: null,
        modelName: '',
      },
    });
    expect(useWorkspaceStore.getState().contentRevision).toBe(beforeRev + 1);
    expect(await screen.findByText(/已匯入 2 張圖片/)).toBeInTheDocument();

    // 拖放非 PNG 檔案不應呼叫寫入並顯示錯誤
    const badFile = new File([new Uint8Array([0xff, 0xd8, 0xff])], 'photo.jpg', {
      type: 'image/jpeg',
    });
    const galleryPanel = document.querySelector('.image-gallery-panel')!;
    fireEvent.drop(galleryPanel, { dataTransfer: { files: [badFile] } });
    expect(
      await screen.findByText('僅支援匯入合法的 PNG 圖片或 Gufo 作品包（.gufopkg）'),
    ).toBeInTheDocument();
    expect(savedRequests()).toHaveLength(2);
  });

  it('可匯入 .gufopkg 作品包、匯出完整作品包，並在套用參數時還原參考圖與遮罩', async () => {
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const bundleFile = new File([zipBytes], 'work.gufopkg', { type: 'application/octet-stream' });
    const mockRefs = [
      {
        name: 'subject.png',
        dataUrl: 'data:image/png;base64,QUJD',
        maskDataUrl: 'data:image/png;base64,TUFT',
      },
      {
        name: 'bg.jpg',
        dataUrl: 'data:image/jpeg;base64,REVG',
        maskDataUrl: null,
      },
    ];

    gallery = [
      {
        id: 'g2',
        projectId: 'p2',
        prompt: '有參考圖的作品',
        fileName: 'gufo-2.png',
        referenceCount: 2,
      } as unknown as (typeof gallery)[number],
    ];
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_save_item') return { id: 'imported', modelName: 'm', referenceCount: 2 };
      if (cmd === 'image_gallery_read_bundle') {
        return {
          base64Data: 'QUJD',
          metadata: {
            prompt: 'bundle prompt',
            negativePrompt: '',
            modelName: 'Qwen-Image-2.1-Turbo',
            mode: 'edit',
            size: '1024x1024',
            steps: 8,
            seed: 55,
            guidanceScale: 1.0,
            strength: 0.8,
            background: 'auto',
            loras: [],
          },
          elapsedMs: 3200,
          references: mockRefs,
        };
      }
      if (cmd === 'image_gallery_read_references') return mockRefs;
      if (cmd === 'image_gallery_export_bundle') return 'D:\\export\\gufo-2.gufopkg';
      if (cmd === 'image_gallery_get_thumbnail') return 'data:image/png;base64,QUJD';
      if (cmd === 'image_gallery_read_full') return 'data:image/png;base64,QUJD';
      if (cmd !== 'image_gallery_list') return null;
      return gallery
        .filter((item) => item.projectId === payload!.projectId)
        .map((item) => ({
          ...item,
          loras: [],
          guidanceScale: 1,
          strength: 1,
          size: '1024x1024',
          steps: 8,
        }));
    });

    render(element({ projectId: 'p2', incognito: false }));
    await screen.findByText('有參考圖的作品');
    expect(screen.getByText('2 張參考')).toBeInTheDocument();

    // 匯入 .gufopkg 作品包
    const input = screen.getByLabelText(/^從外部匯入 PNG/) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [bundleFile] } });
    await waitFor(() => expect(savedRequests()).toHaveLength(1));
    expect(savedRequests()[0]).toMatchObject({
      projectId: 'p2',
      elapsedMs: 3200,
      references: mockRefs,
      metadata: { prompt: 'bundle prompt', seed: 55 },
    });

    // 預覽視窗顯示「匯出作品包」
    fireEvent.click(screen.getByTitle('放大預覽'));
    const viewer = await screen.findByRole('dialog', { name: '圖片檢視' });
    fireEvent.click(within(viewer).getByRole('button', { name: '匯出作品包' }));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls
          .filter(([cmd]) => cmd === 'image_gallery_export_bundle')
          .map(([, p]) => p),
      ).toEqual([expect.objectContaining({ id: 'g2', defaultFilename: 'gufo-2.gufopkg' })]),
    );

    // 套用參數時連帶還原參考圖與遮罩
    fireEvent.click(within(viewer).getByRole('button', { name: '套用參數' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('image_gallery_read_references', { id: 'g2' }),
    );
    expect(await screen.findByRole('img', { name: 'subject.png' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'bg.jpg' })).toBeInTheDocument();
    expect(screen.getByTitle('點擊清除此遮罩')).toBeInTheDocument();
  });

  it('離開無痕模式時停止進行中的生成', async () => {
    const { unmount } = render(element({ incognito: true }));
    await generate('祕密');
    unmount();
    expect(fetchSignal!.aborted).toBe(true);
  });
});

describe('ImageView 圖片檢視', () => {
  type Item = Record<string, unknown> & { id: string; seed: number; favorite: boolean; tags: string[] };
  let gallery: Item[];

  const viewer = () => screen.getByRole('dialog', { name: '圖片檢視' });
  /** 同一次生成的提示詞相同，所以用圖片來源辨識：貓3 是 id 為 cat3 的圖片。 */
  const findImage = (container: HTMLElement, name: string) =>
    within(container)
      .queryAllByRole('img')
      .find((img) => img.getAttribute('src')?.endsWith(name.replace('貓', ',cat'))) ?? null;
  const image = (name: string) => findImage(viewer(), name);
  const button = (name: string | RegExp) => within(viewer()).getByRole('button', { name });
  const press = (key: string, target: Element | Window = window) => fireEvent.keyDown(target, { key });
  const sides = () => within(viewer()).getAllByTitle(/^點選後/);
  const slider = () => within(viewer()).getByRole('slider');
  const batchItem = (n: number) => button(new RegExp(`^同一次生成的第 ${n} 張`));
  const zoomValue = () => within(viewer()).getByTitle(/^還原為符合視窗/).textContent;
  const wheel = (name: string, deltaY: number) => fireEvent.wheel(image(name)!, { deltaY });
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([cmd]) => cmd === command).map(([, payload]) => payload);

  /** 開啟圖庫中的一張圖片；圖庫由新到舊為 貓3、貓2、貓1。 */
  const open = async (name: string) => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    await waitFor(() => expect(findImage(document.body, name)).toBeInTheDocument());
    fireEvent.click(findImage(document.body, name)!);
    await waitFor(() => expect(image(name)).toBeInTheDocument());
  };

  beforeEach(() => {
    // 縮圖快取在測試之間共用，id 不可與其他測試重複
    gallery = [3, 2, 1].map((n) => ({
      id: `cat${n}`,
      fileName: `cat${n}.png`,
      prompt: '貓',
      negativePrompt: '',
      modelName: 'Turbo',
      size: '1024x1024',
      steps: 8,
      seed: 100 + n,
      guidanceScale: 1,
      strength: 1,
      loras: [],
      favorite: true,
      tags: ['精選'],
      sourceRefThumb: n === 1 ? null : 'data:image/png;base64,REF',
      elapsedMs: 900,
      createdAt: n,
    }));
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: '', autoSave: true };
      if (cmd === 'image_gallery_list_tags') return ['精選'];
      if (cmd === 'image_gallery_list') {
        const tag = String(payload?.tag || '').toLowerCase();
        return tag
          ? gallery.filter((it) => it.tags.some((t) => t.toLowerCase() === tag))
          : gallery;
      }
      if (cmd === 'image_gallery_update_tags') {
        const nextTags = payload!.tags as string[];
        gallery = gallery.map((it) =>
          it.id === payload!.id ? { ...it, tags: nextTags } : it,
        );
        return nextTags;
      }
      if (cmd === 'image_gallery_get_thumbnail') return `data:thumb,${payload!.id}`;
      if (cmd === 'image_gallery_read_full') return `data:full,${payload!.id}`;
      return null;
    });
    useWorkspaceStore.setState(
      {
        ...useWorkspaceStore.getInitialState(),
        projects: [{ id: 'p2', name: '專案二', createdAt: 1, updatedAt: 1 }] as never,
      },
      true,
    );
    useStudioStore.setState({ ...pristine, locale: 'zh-TW', activeTab: 'image' }, true);
  });

  it('以按鈕與方向鍵依圖庫順序切換，到兩端時停用', async () => {
    await open('貓3');
    expect(button(/^上一張/)).toBeDisabled();
    expect(within(viewer()).getByText('1 / 3')).toBeInTheDocument();

    fireEvent.click(button(/^下一張/));
    expect(image('貓2')).toBeInTheDocument();
    press('ArrowRight');
    expect(image('貓1')).toBeInTheDocument();
    await waitFor(() => expect(image('貓1')).toHaveAttribute('src', 'data:full,cat1'));
    expect(button(/^下一張/)).toBeDisabled();
    press('ArrowRight');
    press('ArrowLeft');
    expect(image('貓2')).toBeInTheDocument();
  });

  it('並排時只切換選取的一側，操作也套用到那一側', async () => {
    await open('貓3');
    fireEvent.click(button('並排'));
    expect(image('貓3')).toBeInTheDocument();
    expect(image('貓2')).toBeInTheDocument();

    press('ArrowRight');
    expect(image('貓3')).toBeInTheDocument();
    expect(image('貓2')).not.toBeInTheDocument();
    fireEvent.click(button('匯出 PNG'));
    expect(calls('image_gallery_export_png')).toEqual([
      expect.objectContaining({ id: 'cat1', stripMetadata: true }),
    ]);

    fireEvent.click(sides()[0]);
    fireEvent.click(button('匯出 PNG'));
    expect(calls('image_gallery_export_png')).toEqual([
      expect.objectContaining({ id: 'cat1', stripMetadata: true }),
      expect.objectContaining({ id: 'cat3', stripMetadata: true }),
    ]);
    fireEvent.click(sides()[1]);

    fireEvent.click(button('並排'));
    expect(image('貓1')).toBeInTheDocument();
    expect(image('貓3')).not.toBeInTheDocument();
  });

  it('切換圖片後維持前後對比，拖曳桿上的方向鍵不切換圖片', async () => {
    await open('貓3');
    fireEvent.click(button('前後對比'));
    expect(within(viewer()).getByRole('img', { name: '參考原圖' })).toHaveAttribute(
      'src',
      'data:image/png;base64,REF',
    );
    press('ArrowRight', slider());
    expect(slider()).toHaveAttribute('aria-valuenow', '52');
    expect(within(viewer()).getByText('1 / 3')).toBeInTheDocument();
    press('ArrowRight');
    expect(within(viewer()).getByText('2 / 3')).toBeInTheDocument();
    expect(slider()).toBeInTheDocument();
  });

  it('可將同一次生成的任意兩張重疊對比', async () => {
    await open('貓3');
    fireEvent.click(button('重疊對比'));
    expect(slider()).toBeInTheDocument();
    expect(image('貓3')).toBeInTheDocument();
    expect(image('貓2')).toBeInTheDocument();
    expect(within(viewer()).queryByRole('img', { name: '參考原圖' })).not.toBeInTheDocument();

    fireEvent.click(batchItem(3));
    expect(image('貓1')).toBeInTheDocument();
    expect(image('貓2')).not.toBeInTheDocument();

    // 游標停在分隔線上時也能縮放；雙擊的第一下會把分隔線移到游標下
    fireEvent.wheel(slider(), { deltaY: -100 });
    expect(zoomValue()).toBe('122%');
    fireEvent.doubleClick(slider());
    expect(zoomValue()).toBe('100%');
    fireEvent.doubleClick(slider());
    expect(zoomValue()).toBe('300%');

    // 點選已在左側的圖片，之後改為切換左側
    fireEvent.click(batchItem(1));
    fireEvent.click(batchItem(2));
    expect(image('貓2')).toBeInTheDocument();
    expect(image('貓3')).not.toBeInTheDocument();
    expect(image('貓1')).toBeInTheDocument();
    fireEvent.click(button('匯出 PNG'));
    expect(calls('image_gallery_export_png')).toEqual([
      expect.objectContaining({ id: 'cat2', stripMetadata: true }),
    ]);
    fireEvent.click(button('含參數匯出'));
    expect(calls('image_gallery_export_png')).toEqual([
      expect.objectContaining({ id: 'cat2', stripMetadata: true }),
      expect.objectContaining({ id: 'cat2', stripMetadata: false }),
    ]);
  });

  it('只列出同一次生成的圖片', async () => {
    gallery[2].elapsedMs = 800;
    await open('貓3');
    expect(within(viewer()).getAllByRole('button', { name: /^同一次生成的第/ })).toHaveLength(2);
    press('ArrowRight');
    press('ArrowRight');
    expect(image('貓1')).toBeInTheDocument();
    expect(within(viewer()).queryByRole('group', { name: '同一次生成' })).not.toBeInTheDocument();
  });

  it('以滾輪、按鈕與鍵盤縮放，並排的兩張一起縮放', async () => {
    await open('貓3');
    expect(zoomValue()).toBe('100%');
    // 必須阻止預設行為，否則背後的頁面會跟著捲動
    expect(wheel('貓3', -100)).toBe(false);
    expect(zoomValue()).toBe('122%');
    fireEvent.click(button(/^放大/));
    expect(zoomValue()).toBe('153%');
    press('0');
    expect(zoomValue()).toBe('100%');

    fireEvent.click(button('並排'));
    wheel('貓2', -100);
    expect(image('貓2')!.style.transform).toContain('scale(1.22');
    expect(image('貓3')!.style.transform).toBe(image('貓2')!.style.transform);
  });

  it('切換同一次生成的圖片時保留縮放，換到其他次時還原', async () => {
    gallery[2].elapsedMs = 800;
    await open('貓3');
    wheel('貓3', -100);
    press('ArrowRight');
    expect(image('貓2')).toBeInTheDocument();
    expect(zoomValue()).toBe('122%');
    press('ArrowRight');
    expect(image('貓1')).toBeInTheDocument();
    expect(zoomValue()).toBe('100%');
  });

  it('尺寸為 auto 時，切換到下一張仍沿用已知的比例，畫面不會跳動', async () => {
    gallery.forEach((item) => (item.size = 'auto'));
    await open('貓3');
    const ratio = (name: string) => image(name)!.style.getPropertyValue('--image-ratio');
    expect(ratio('貓3')).toBe('');
    Object.defineProperties(image('貓3')!, {
      naturalWidth: { value: 600 },
      naturalHeight: { value: 800 },
    });
    fireEvent.load(image('貓3')!);
    expect(ratio('貓3')).toBe('0.75');
    press('ArrowRight');
    expect(ratio('貓2')).toBe('0.75');
    expect(image('貓2')).toHaveClass('has-ratio');
  });

  it('從視窗內拖曳到外面放開時不會關閉', async () => {
    await open('貓3');
    const backdrop = viewer().parentElement!;
    fireEvent.pointerDown(screen.getByText('匯出 PNG'));
    fireEvent.click(backdrop);
    expect(image('貓3')).toBeInTheDocument();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('篩選標籤時移除該標籤，仍可從原本的位置繼續切換', async () => {
    await open('貓2');
    const tagBar = await screen.findByRole('group', { name: '標籤' });
    fireEvent.click(within(tagBar).getByRole('button', { name: '#精選' }));
    await waitFor(() => expect(within(viewer()).getByText('2 / 3')).toBeInTheDocument());

    fireEvent.click(button('標籤'));
    const tagDialog = await screen.findByRole('dialog', { name: '管理標籤' });
    fireEvent.click(within(tagDialog).getByRole('button', { name: '移除標籤 精選' }));
    fireEvent.click(within(tagDialog).getByRole('button', { name: '儲存標籤' }));

    await waitFor(() => {
      expect(within(viewer()).queryByText('2 / 3')).not.toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: '管理標籤' })).not.toBeInTheDocument();
    });
    press('ArrowRight');
    expect(image('貓1')).toBeInTheDocument();
  });

  it('卡片操作列皆為純圖示按鈕且附 Tooltip，支援單張刪除且不再顯示收藏功能', async () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );
    await waitFor(() => expect(findImage(document.body, '貓3')).toBeInTheDocument());

    expect(screen.queryByTitle('只顯示已收藏的圖片')).toBeNull();
    expect(screen.queryByTitle('加入收藏')).toBeNull();
    expect(screen.queryByTitle('取消收藏')).toBeNull();

    const firstCard = findImage(document.body, '貓3')!.closest('.image-gallery-card')!;
    const actionButtons = Array.from(firstCard.querySelectorAll('.image-gallery-card-actions button'));
    expect(actionButtons).toHaveLength(7);
    for (const btn of actionButtons) {
      expect(btn.textContent?.trim()).toBe('');
      expect(btn.getAttribute('title')?.length).toBeGreaterThan(0);
    }

    fireEvent.click(within(firstCard as HTMLElement).getByRole('button', { name: '刪除圖片' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '刪除圖片' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '刪除檔案' }));
    await waitFor(() =>
      expect(calls('image_gallery_delete_item')).toEqual([{ id: 'cat3', deleteFile: true }]),
    );
  });

  it('提供 onSendToCode 時，卡片與預覽視窗都能讀取原圖並傳送到程式對話', async () => {
    const onSendToCode = vi.fn();
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
          onSendToCode={onSendToCode}
        />
      </ToastProvider>,
    );
    await waitFor(() => expect(findImage(document.body, '貓3')).toBeInTheDocument());

    const firstCard = findImage(document.body, '貓3')!.closest('.image-gallery-card')!;
    fireEvent.click(within(firstCard as HTMLElement).getByRole('button', { name: '傳送到程式對話' }));
    await waitFor(() =>
      expect(onSendToCode).toHaveBeenCalledWith({
        url: 'data:full,cat3',
        name: 'cat3.png',
      }),
    );

    // 預覽視窗也支援傳送到程式對話並自動關閉視窗
    fireEvent.click(findImage(document.body, '貓2')!.closest('button')!);
    const dialog = await screen.findByRole('dialog', { name: '圖片檢視' });
    fireEvent.click(within(dialog).getByRole('button', { name: '傳送到程式對話' }));
    await waitFor(() => {
      expect(onSendToCode).toHaveBeenCalledWith({
        url: 'data:full,cat2',
        name: 'cat2.png',
      });
      expect(screen.queryByRole('dialog', { name: '圖片檢視' })).not.toBeInTheDocument();
    });
  });

  it('Esc 先關閉上方的視窗，再關閉檢視', async () => {
    await open('貓3');
    fireEvent.click(button('移到其他專案'));
    const moveDialog = () => screen.queryByRole('dialog', { name: '移到其他專案' });
    expect(moveDialog()).toBeInTheDocument();
    press('ArrowRight');
    press('Escape');
    expect(moveDialog()).not.toBeInTheDocument();
    expect(image('貓3')).toBeInTheDocument();
    press('Escape');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('切換到其他分頁或無痕模式時不處理按鍵', async () => {
    await open('貓3');
    act(() => useStudioStore.setState({ activeTab: 'chat' }));
    press('ArrowRight');
    act(() => useStudioStore.setState({ activeTab: 'image' }));
    act(() => useWorkspaceStore.setState({ incognito: true }));
    press('Escape');
    act(() => useWorkspaceStore.setState({ incognito: false }));
    expect(image('貓3')).toBeInTheDocument();
    press('ArrowRight');
    expect(image('貓2')).toBeInTheDocument();
  });
});

describe('ImageView 版面、反向提示詞與寬高輸入', () => {
  const pristine = useStudioStore.getState();

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_list') return [];
      return null;
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState(
      { ...pristine, locale: 'zh-TW', engines: enginesWith({ image: { state: 'running' } }) },
      true,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('直接顯示反向提示詞並移除 Ctrl+Enter 提示；寬高可自由組合、互換與重設 auto', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    expect(screen.getByLabelText('反向提示詞')).toBeInTheDocument();
    expect(screen.queryByText(/Ctrl\+Enter/)).toBeNull();

    const width = screen.getByLabelText('輸出寬度') as HTMLInputElement;
    const height = screen.getByLabelText('輸出高度') as HTMLInputElement;
    fireEvent.change(screen.getByLabelText('正向提示詞'), { target: { value: 'a cat' } });
    fireEvent.change(width, { target: { value: '1344' } });
    fireEvent.change(height, { target: { value: '768' } });

    fireEvent.click(screen.getByRole('button', { name: '互換寬高' }));
    expect(width.value).toBe('768');
    expect(height.value).toBe('1344');

    fireEvent.change(height, { target: { value: '' } });
    expect(screen.getByText('請同時填寫寬度與高度，或兩欄皆留空使用 auto。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^開始生成圖片/ })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '改為 auto' }));
    expect(width.value).toBe('');
    expect(height.value).toBe('');
    expect(screen.getByRole('button', { name: /^開始生成圖片/ })).toBeEnabled();
  });

  it('對話引擎運行時，正向與反向提示詞旁皆可點擊 AI 潤飾並回填對應欄位', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const isNeg = body.messages?.[0]?.content.includes('negative prompt');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: isNeg ? 'blurry, watermark, low quality' : 'vivid ceramic teapot, warm sun',
              },
            },
          ],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ToastProvider>
        <ImageView
          status={{
            ...INITIAL_STATUS,
            state: 'running',
            model_family: 'qwen4-35b-a3b',
            served_model_name: 'qwen4-35b-a3b',
            endpoint: 'http://127.0.0.1:12223/v1',
          }}
          configuredModelFamily="qwen4-35b-a3b"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    fireEvent.change(posInput, { target: { value: '茶壺' } });

    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾正向提示詞' }));
    await waitFor(() => expect(posInput.value).toBe('vivid ceramic teapot, warm sun'));

    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾反向提示詞' }));
    await waitFor(() => expect(negInput.value).toBe('blurry, watermark, low quality'));
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions')),
    ).toHaveLength(2);
  });

  it('有參考圖時以編輯指令潤飾，並捨棄反向提示詞被截斷的最後一項', async () => {
    const bodies: Array<{ max_tokens: number; messages: Array<{ content: string }> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.endsWith('/chat/completions')) return new Response('{}');
        bodies.push(JSON.parse(String(init?.body)));
        const choice =
          bodies.length === 1
            ? { message: { content: 'Change the sign to "深夜食堂"' }, finish_reason: 'stop' }
            : { message: { content: 'blurry, Blurry, watermark, extra fin' }, finish_reason: 'length' };
        return new Response(JSON.stringify({ choices: [choice] }));
      }),
    );

    const { container } = render(
      <ToastProvider>
        <ImageView
          status={{
            ...INITIAL_STATUS,
            state: 'running',
            served_model_name: 'qwythos',
            endpoint: 'http://127.0.0.1:12223/v1',
          }}
          configuredModelFamily="custom"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const picker = container.querySelector('input[type="file"][multiple]') as HTMLInputElement;
    fireEvent.change(picker, {
      target: { files: [new File(['png'], 'sign.png', { type: 'image/png' })] },
    });
    await screen.findByAltText('sign.png');

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    fireEvent.change(posInput, { target: { value: '招牌改成「深夜食堂」' } });

    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾正向提示詞' }));
    await waitFor(() => expect(posInput.value).toBe('Change the sign to "深夜食堂"'));
    expect(bodies[0].messages[0].content).toContain('The user uploaded one image');
    expect(bodies[0].messages[1].content).toBe('招牌改成「深夜食堂」');

    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾反向提示詞' }));
    await waitFor(() => expect(negInput.value).toBe('blurry, watermark'));
    expect(bodies[1].max_tokens).toBe(180);
  });

  it('正向與反向提示詞皆使用風格下拉選單套用詞彙且不再展開標籤雲', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    const posSelect = screen.getByLabelText('正向風格') as HTMLSelectElement;
    const negSelect = screen.getByLabelText('反向風格') as HTMLSelectElement;

    expect(screen.queryByRole('button', { name: /\+ 電影質感寫實/ })).toBeNull();

    fireEvent.change(posSelect, { target: { value: 'cinematic' } });
    expect(posInput.value).toContain('cinematic photography');
    expect(negInput.value).toContain('blurry, lowres');
    expect(posSelect.value).toBe('');

    const afterPosNeg = negInput.value;
    fireEvent.change(negSelect, { target: { value: 'no-text-watermark' } });
    expect(negInput.value).toContain('text, watermark, signature');
    expect(negInput.value.startsWith(afterPosNeg)).toBe(true);
    expect(negSelect.value).toBe('');

    // 重複選擇同一反向風格不會重複附加
    const once = negInput.value;
    fireEvent.change(negSelect, { target: { value: 'no-text-watermark' } });
    expect(negInput.value).toBe(once);
  });

  it('正向與反向提示詞經 AI 潤飾後，可透過按鈕與 Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z 復原與重做', async () => {
    let posRefineCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith('/chat/completions')) return new Response('{}');
        const body = JSON.parse(String(init?.body || '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const isNeg = body.messages?.[0]?.content.includes('negative prompt');
        if (isNeg) {
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: 'blurry, watermark, bad anatomy' } }],
            }),
          );
        }
        posRefineCount += 1;
        const content =
          posRefineCount === 1
            ? 'vivid ceramic teapot, warm morning light'
            : 'vivid ceramic teapot on oak table, cinematic lighting, 8k';
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
      }),
    );

    render(
      <ToastProvider>
        <ImageView
          status={{
            ...INITIAL_STATUS,
            state: 'running',
            model_family: 'qwen4-35b-a3b',
            served_model_name: 'qwen4-35b-a3b',
            endpoint: 'http://127.0.0.1:12223/v1',
          }}
          configuredModelFamily="qwen4-35b-a3b"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    const undoPosBtn = screen.getByRole('button', { name: '復原正向提示詞' });
    const redoPosBtn = screen.getByRole('button', { name: '重做正向提示詞' });
    const undoNegBtn = screen.getByRole('button', { name: '復原反向提示詞' });
    const redoNegBtn = screen.getByRole('button', { name: '重做反向提示詞' });

    expect(undoPosBtn).toBeDisabled();
    expect(redoPosBtn).toBeDisabled();
    expect(undoNegBtn).toBeDisabled();
    expect(redoNegBtn).toBeDisabled();

    fireEvent.change(posInput, { target: { value: '茶壺' } });
    expect(undoPosBtn).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾正向提示詞' }));
    await waitFor(() => expect(posInput.value).toBe('vivid ceramic teapot, warm morning light'));

    // 潤飾結果後手動微調，再潤飾一次，確認每一步皆獨立保留
    fireEvent.change(posInput, {
      target: { value: 'vivid ceramic teapot, warm morning light, steam' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾正向提示詞' }));
    await waitFor(() =>
      expect(posInput.value).toBe('vivid ceramic teapot on oak table, cinematic lighting, 8k'),
    );

    // 按鈕復原兩步再重做
    fireEvent.click(undoPosBtn);
    expect(posInput.value).toBe('vivid ceramic teapot, warm morning light, steam');
    fireEvent.click(undoPosBtn);
    expect(posInput.value).toBe('vivid ceramic teapot, warm morning light');
    fireEvent.click(undoPosBtn);
    expect(posInput.value).toBe('茶壺');

    fireEvent.click(redoPosBtn);
    expect(posInput.value).toBe('vivid ceramic teapot, warm morning light');

    // Ctrl+Y 與 Ctrl+Shift+Z 重做、Ctrl+Z 復原
    fireEvent.keyDown(posInput, { key: 'y', ctrlKey: true });
    expect(posInput.value).toBe('vivid ceramic teapot, warm morning light, steam');
    fireEvent.keyDown(posInput, { key: 'Z', ctrlKey: true, shiftKey: true });
    expect(posInput.value).toBe('vivid ceramic teapot on oak table, cinematic lighting, 8k');
    fireEvent.keyDown(posInput, { key: 'z', ctrlKey: true });
    expect(posInput.value).toBe('vivid ceramic teapot, warm morning light, steam');

    // 反向提示詞獨立歷史紀錄（英文項目會被 cleanRefinedPrompt 保留在前方）
    fireEvent.change(negInput, { target: { value: 'lowres' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 潤飾反向提示詞' }));
    await waitFor(() => expect(negInput.value).toBe('lowres, blurry, watermark, bad anatomy'));
    fireEvent.click(undoNegBtn);
    expect(negInput.value).toBe('lowres');
    fireEvent.click(redoNegBtn);
    expect(negInput.value).toBe('lowres, blurry, watermark, bad anatomy');
  });

  it('套用風格預設可復原與重做，且未變動的反向提示詞不會產生多餘紀錄', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    const posSelect = screen.getByLabelText('正向風格') as HTMLSelectElement;
    const negSelect = screen.getByLabelText('反向風格') as HTMLSelectElement;
    const undoPosBtn = screen.getByRole('button', { name: '復原正向提示詞' });
    const redoPosBtn = screen.getByRole('button', { name: '重做正向提示詞' });
    const undoNegBtn = screen.getByRole('button', { name: '復原反向提示詞' });

    fireEvent.change(posInput, { target: { value: 'a lantern' } });
    fireEvent.change(posSelect, { target: { value: 'cinematic' } });
    const styledPos = posInput.value;
    const styledNeg = negInput.value;
    expect(styledPos).toContain('cinematic photography');
    expect(styledNeg).toContain('blurry, lowres');

    // 復原正向風格套用
    fireEvent.click(undoPosBtn);
    expect(posInput.value).toBe('a lantern');
    fireEvent.click(redoPosBtn);
    expect(posInput.value).toBe(styledPos);

    // 反向風格重複套用同一項不會產生多餘紀錄
    fireEvent.change(negSelect, { target: { value: 'no-text-watermark' } });
    const onceNeg = negInput.value;
    fireEvent.change(negSelect, { target: { value: 'no-text-watermark' } });
    fireEvent.click(undoNegBtn);
    expect(negInput.value).toBe(styledNeg);
    fireEvent.click(screen.getByRole('button', { name: '重做反向提示詞' }));
    expect(negInput.value).toBe(onceNeg);
  });

  it('輸入法組字中按下 Ctrl+Z 不會觸發提示詞復原', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const posInput = screen.getByLabelText('正向提示詞') as HTMLTextAreaElement;
    fireEvent.change(posInput, { target: { value: '台灣夜景' } });

    fireEvent.keyDown(posInput, { key: 'z', ctrlKey: true, keyCode: 229 });
    expect(posInput.value).toBe('台灣夜景');

    fireEvent.keyDown(posInput, { key: 'z', ctrlKey: true });
    expect(posInput.value).toBe('');
  });

  it('CFG 直接配對顯示於反向提示詞旁，並依數值顯示生效提醒與快速啟用按鈕', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const negInput = screen.getByLabelText('反向提示詞') as HTMLTextAreaElement;
    const cfgInput = screen.getByLabelText('CFG (guidance_scale)') as HTMLInputElement;
    expect(cfgInput.value).toBe('1');
    expect(screen.getByText(/反向提示詞需 CFG > 1 才生效/)).toBeInTheDocument();

    fireEvent.change(negInput, { target: { value: 'blurry, watermark' } });
    expect(screen.getByText(/目前 CFG = 1，反向提示詞不會生效/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '設為 2.0' }));
    expect(cfgInput.value).toBe('2');
    expect(screen.getByText(/已啟用真 CFG/)).toBeInTheDocument();

    const advToggle = screen.getByRole('button', { name: '進階參數 (重繪強度 / Strength)' });
    fireEvent.click(advToggle);
    expect(screen.getByLabelText('重繪強度 (strength)')).toBeInTheDocument();
    expect(screen.getAllByLabelText('CFG (guidance_scale)')).toHaveLength(1);
  });

  it('寬高滑桿會自動磁吸貼近預設刻度，點擊刻度可跳轉，從 auto 拖曳會補齊另一軸為 1024', () => {
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

    const width = screen.getByLabelText('輸出寬度') as HTMLInputElement;
    const height = screen.getByLabelText('輸出高度') as HTMLInputElement;
    const widthSlider = screen.getByLabelText('輸出寬度滑桿') as HTMLInputElement;
    const heightSlider = screen.getByLabelText('輸出高度滑桿') as HTMLInputElement;

    // 先回到 auto，驗證從 auto 拖曳單軸會補齊另一軸
    fireEvent.click(screen.getByRole('button', { name: '改為 auto' }));
    expect(width.value).toBe('');
    expect(height.value).toBe('');

    fireEvent.change(widthSlider, { target: { value: '1005' } });
    expect(width.value).toBe('1024');
    expect(height.value).toBe('1024');

    // 靠近 768 刻度自動貼近
    fireEvent.change(heightSlider, { target: { value: '780' } });
    expect(height.value).toBe('768');

    // 點擊刻度直接設定尺寸
    fireEvent.click(screen.getByRole('button', { name: '寬度設為 1344' }));
    expect(width.value).toBe('1344');

    // 方向鍵以 32 為步進微調，不卡在磁吸區
    fireEvent.keyDown(widthSlider, { key: 'ArrowRight' });
    expect(width.value).toBe('1376');
  });
});

describe('ImageView 圖庫批次管理', () => {
  type Item = Record<string, unknown> & { id: string; fileName: string; prompt: string; seed: number };
  let gallery: Item[];

  const pristine = useStudioStore.getState();
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([cmd]) => cmd === command).map(([, payload]) => payload);
  const selectButtons = () => screen.getAllByRole('button', { name: /選取此圖片$/ });
  const batchBar = () => screen.getByRole('toolbar', { name: '批次管理' });

  const renderGallery = (props?: { projectId?: string | null; incognito?: boolean }) =>
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
          projectId={props?.projectId ?? null}
          incognito={props?.incognito ?? false}
        />
      </ToastProvider>,
    );

  beforeEach(() => {
    gallery = [
      {
        id: 'batch-a',
        fileName: 'a.png',
        prompt: '日出山脈',
        negativePrompt: '',
        modelName: 'Turbo',
        size: '1024x1024',
        steps: 8,
        seed: 101,
        guidanceScale: 1,
        strength: 1,
        loras: [],
        favorite: false,
        sourceRefThumb: null,
        elapsedMs: 500,
        createdAt: 3000,
      },
      {
        id: 'batch-b',
        fileName: 'b.png',
        prompt: '夜景港口',
        negativePrompt: '',
        modelName: 'Turbo',
        size: '1024x1024',
        steps: 8,
        seed: 202,
        guidanceScale: 1,
        strength: 1,
        loras: [],
        favorite: false,
        sourceRefThumb: null,
        elapsedMs: 950,
        createdAt: 1000,
      },
      {
        id: 'batch-c',
        fileName: 'c.png',
        prompt: '海邊燈塔',
        negativePrompt: '',
        modelName: 'Turbo',
        size: '1024x1024',
        steps: 8,
        seed: 303,
        guidanceScale: 1,
        strength: 1,
        loras: [],
        favorite: false,
        sourceRefThumb: null,
        elapsedMs: 1200,
        createdAt: 500,
      },
    ];
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_list') return gallery;
      if (cmd === 'image_gallery_get_thumbnail') return `data:thumb,${payload!.id}`;
      if (cmd === 'image_gallery_read_full') return `data:full,${payload!.id}`;
      if (cmd === 'image_gallery_move_item') return null;
      if (cmd === 'image_gallery_delete_item') return null;
      return null;
    });
    useWorkspaceStore.setState(
      {
        ...useWorkspaceStore.getInitialState(),
        projects: [{ id: 'p2', name: '專案二', createdAt: 1, updatedAt: 1 }] as never,
      },
      true,
    );
    useStudioStore.setState(
      { ...pristine, locale: 'zh-TW', activeTab: 'image', engines: enginesWith({ image: { state: 'running' } }) },
      true,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('可選取剛好 2 張不同批次圖片進行並排與重疊比對，1 張或 3 張時停用比對按鈕', async () => {
    renderGallery();
    await screen.findByText('日出山脈');

    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    expect(within(batchBar()).getByText('已選 0 張')).toBeInTheDocument();
    expect(within(batchBar()).getByRole('button', { name: '並排比對' })).toBeDisabled();
    expect(within(batchBar()).getByRole('button', { name: '重疊比對' })).toBeDisabled();

    // 選取第 1 張：序號 1，仍不可比對
    fireEvent.click(selectButtons()[0]);
    expect(within(batchBar()).getByText('已選 1 張')).toBeInTheDocument();
    expect(selectButtons()[0]).toHaveTextContent('1');
    expect(within(batchBar()).getByRole('button', { name: '並排比對' })).toBeDisabled();

    // 選取第 2 張（不同批次）：序號 2，可比對
    fireEvent.click(selectButtons()[1]);
    expect(within(batchBar()).getByText('已選 2 張')).toBeInTheDocument();
    expect(selectButtons()[1]).toHaveTextContent('2');
    expect(within(batchBar()).getByRole('button', { name: '並排比對' })).toBeEnabled();
    expect(within(batchBar()).getByRole('button', { name: '重疊比對' })).toBeEnabled();

    // 選取第 3 張：超過 2 張，比對按鈕再度停用
    fireEvent.click(selectButtons()[2]);
    expect(within(batchBar()).getByText('已選 3 張')).toBeInTheDocument();
    expect(within(batchBar()).getByRole('button', { name: '並排比對' })).toBeDisabled();
    expect(within(batchBar()).getByRole('button', { name: '重疊比對' })).toBeDisabled();

    // 取消第 2 張，留下第 1 與第 3 張（序號重排為 1, 2）並開啟並排比對
    fireEvent.click(selectButtons()[1]);
    expect(selectButtons()[0]).toHaveTextContent('1');
    expect(selectButtons()[2]).toHaveTextContent('2');
    fireEvent.click(within(batchBar()).getByRole('button', { name: '並排比對' }));

    const viewer = await screen.findByRole('dialog', { name: '圖片檢視' });
    await waitFor(() => {
      const srcs = within(viewer)
        .getAllByRole('img')
        .map((img) => img.getAttribute('src'));
      expect(srcs).toEqual(['data:full,batch-a', 'data:full,batch-c']);
    });

    // 在預覽視窗切換至重疊對比，仍保留原本兩張（CompareSlider DOM 順序為右圖在前、左圖在後）
    fireEvent.click(within(viewer).getByRole('button', { name: '重疊對比' }));
    expect(within(viewer).getByRole('slider')).toBeInTheDocument();
    expect(
      within(viewer)
        .getAllByRole('img')
        .map((img) => img.getAttribute('src')),
    ).toEqual(['data:full,batch-c', 'data:full,batch-a']);
  });

  it('支援全選、取消全選與批次移動至指定專案', async () => {
    renderGallery();
    await screen.findByText('日出山脈');

    const beforeRevision = useWorkspaceStore.getState().contentRevision;
    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    fireEvent.click(within(batchBar()).getByRole('button', { name: '全選' }));
    expect(within(batchBar()).getByText('已選 3 張')).toBeInTheDocument();

    fireEvent.click(within(batchBar()).getByRole('button', { name: '取消全選' }));
    expect(within(batchBar()).getByText('已選 0 張')).toBeInTheDocument();

    fireEvent.click(selectButtons()[0]);
    fireEvent.click(selectButtons()[2]);
    fireEvent.click(within(batchBar()).getByRole('button', { name: '移動' }));

    const moveDialog = await screen.findByRole('dialog', { name: '移到其他專案' });
    expect(within(moveDialog).getByText('已選取 2 張已存檔圖片')).toBeInTheDocument();
    fireEvent.click(within(moveDialog).getByRole('button', { name: '專案二' }));

    await waitFor(() =>
      expect(calls('image_gallery_move_item')).toEqual([
        { id: 'batch-a', projectId: 'p2', fromProjectKey: '' },
        { id: 'batch-c', projectId: 'p2', fromProjectKey: '' },
      ]),
    );
    await waitFor(() => {
      expect(screen.queryByText('日出山脈')).not.toBeInTheDocument();
      expect(screen.queryByText('海邊燈塔')).not.toBeInTheDocument();
      expect(screen.getByText('夜景港口')).toBeInTheDocument();
    });
    expect(useWorkspaceStore.getState().contentRevision).toBeGreaterThan(beforeRevision);
  });

  it('批次刪除需經確認，確認後刪除本機檔案並更新清單', async () => {
    renderGallery();
    await screen.findByText('日出山脈');

    const beforeRevision = useWorkspaceStore.getState().contentRevision;
    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    fireEvent.click(selectButtons()[0]);
    fireEvent.click(selectButtons()[1]);
    fireEvent.click(within(batchBar()).getByRole('button', { name: '刪除' }));

    const confirmDialog = await screen.findByRole('dialog', { name: '批次刪除圖片' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '刪除 2 張' }));

    await waitFor(() =>
      expect(calls('image_gallery_delete_item')).toEqual([
        { id: 'batch-a', deleteFile: true },
        { id: 'batch-b', deleteFile: true },
      ]),
    );
    await waitFor(() => {
      expect(screen.queryByText('日出山脈')).not.toBeInTheDocument();
      expect(screen.queryByText('夜景港口')).not.toBeInTheDocument();
      expect(screen.getByText('海邊燈塔')).toBeInTheDocument();
    });
    expect(useWorkspaceStore.getState().contentRevision).toBeGreaterThan(beforeRevision);
  });

  it('無痕模式下批次管理可進行倆倆比對與批次刪除，且不顯示移動按鈕也不寫入磁碟', async () => {
    let seq = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).endsWith('/loras')) {
        return new Response(JSON.stringify({ data: [] }));
      }
      seq += 1;
      return new Response(
        JSON.stringify({
          data: [{ b64_json: seq === 1 ? 'INC1' : 'INC2', seed: 1000 + seq }],
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    useWorkspaceStore.setState({ incognito: true });

    renderGallery({ incognito: true });
    const promptInput = screen.getByLabelText('正向提示詞');
    fireEvent.change(promptInput, { target: { value: '無痕圖一' } });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
    await screen.findByText('無痕圖一');

    fireEvent.change(promptInput, { target: { value: '無痕圖二' } });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
    await screen.findByText('無痕圖二');

    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    expect(within(batchBar()).queryByRole('button', { name: '移動' })).toBeNull();

    fireEvent.click(selectButtons()[0]);
    fireEvent.click(selectButtons()[1]);
    fireEvent.click(within(batchBar()).getByRole('button', { name: '重疊比對' }));

    const viewer = await screen.findByRole('dialog', { name: '圖片檢視' });
    expect(within(viewer).getByRole('slider')).toBeInTheDocument();
    // 新圖在前（left=INC2）、舊圖在後（right=INC1）；CompareSlider DOM 順序為右圖在前
    expect(
      within(viewer)
        .getAllByRole('img')
        .map((img) => img.getAttribute('src')),
    ).toEqual(['data:image/png;base64,INC1', 'data:image/png;base64,INC2']);
    fireEvent.click(within(viewer).getByTitle('關閉預覽'));

    fireEvent.click(within(batchBar()).getByRole('button', { name: '刪除' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '批次刪除圖片' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '刪除 2 張' }));

    await waitFor(() => {
      expect(screen.queryByRole('img', { name: '無痕圖一' })).not.toBeInTheDocument();
      expect(screen.queryByRole('img', { name: '無痕圖二' })).not.toBeInTheDocument();
    });
    expect(calls('image_gallery_delete_item')).toEqual([]);
    expect(calls('image_gallery_move_item')).toEqual([]);
    expect(calls('image_gallery_save_item')).toEqual([]);
  });
});

describe('ImageView 圖庫標籤管理', () => {
  type Item = Record<string, unknown> & {
    id: string;
    fileName: string;
    prompt: string;
    tags: string[];
  };
  let gallery: Item[];
  let projectTags: string[];

  const pristine = useStudioStore.getState();
  const calls = (command: string) =>
    invokeMock.mock.calls.filter(([cmd]) => cmd === command).map(([, payload]) => payload);
  const batchBar = () => screen.getByRole('toolbar', { name: '批次管理' });

  const renderGallery = (props?: { incognito?: boolean }) =>
    render(
      <ToastProvider>
        <ImageView
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
          projectId={null}
          incognito={props?.incognito ?? false}
        />
      </ToastProvider>,
    );

  beforeEach(() => {
    gallery = [
      {
        id: 'tag-1',
        fileName: 'tag1.png',
        prompt: '海邊日落',
        negativePrompt: '',
        modelName: 'Turbo',
        size: '1024x1024',
        steps: 8,
        seed: 1,
        guidanceScale: 1,
        strength: 1,
        loras: [],
        favorite: false,
        sourceRefThumb: null,
        tags: ['風景'],
        elapsedMs: 500,
        createdAt: 2000,
      },
      {
        id: 'tag-2',
        fileName: 'tag2.png',
        prompt: '街頭人像',
        negativePrompt: '',
        modelName: 'Turbo',
        size: '1024x1024',
        steps: 8,
        seed: 2,
        guidanceScale: 1,
        strength: 1,
        loras: [],
        favorite: false,
        sourceRefThumb: null,
        tags: ['人像', '精選'],
        elapsedMs: 500,
        createdAt: 1000,
      },
    ];
    projectTags = ['人像', '精選', '風景'];
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_list_tags') return projectTags;
      if (cmd === 'image_gallery_list') {
        const tagFilter = String(payload?.tag || '').toLowerCase();
        return tagFilter
          ? gallery.filter((it) => it.tags.some((t) => t.toLowerCase() === tagFilter))
          : gallery;
      }
      if (cmd === 'image_gallery_get_thumbnail') return `data:thumb,${payload!.id}`;
      if (cmd === 'image_gallery_read_full') return `data:full,${payload!.id}`;
      if (cmd === 'image_gallery_update_tags') {
        const next = payload!.tags as string[];
        gallery = gallery.map((it) => (it.id === payload!.id ? { ...it, tags: next } : it));
        return next;
      }
      if (cmd === 'image_gallery_batch_update_tags') {
        const ids = payload!.ids as string[];
        const addTags = payload!.addTags as string[];
        const removeTags = new Set((payload!.removeTags as string[]).map((t) => t.toLowerCase()));
        const result: Record<string, string[]> = {};
        gallery = gallery.map((it) => {
          if (!ids.includes(it.id)) return it;
          const kept = it.tags.filter((t) => !removeTags.has(t.toLowerCase()));
          const merged = Array.from(new Set([...kept, ...addTags]));
          result[it.id] = merged;
          return { ...it, tags: merged };
        });
        return result;
      }
      return null;
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useStudioStore.setState(
      { ...pristine, locale: 'zh-TW', activeTab: 'image', engines: enginesWith({ image: { state: 'running' } }) },
      true,
    );
  });

  it('支援單張編輯標籤，並同步顯示於卡片與預覽視窗', async () => {
    renderGallery();
    await screen.findByText('海邊日落');

    const editBtns = screen.getAllByRole('button', { name: '管理標籤' });
    fireEvent.click(editBtns[0]);

    const dialog = await screen.findByRole('dialog', { name: '管理標籤' });
    const input = within(dialog).getByPlaceholderText(/輸入標籤/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '#海邊, 夕陽' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存標籤' }));

    await waitFor(() =>
      expect(calls('image_gallery_update_tags')).toEqual([
        { id: 'tag-1', tags: ['風景', '海邊', '夕陽'] },
      ]),
    );
    await screen.findAllByText('#海邊');
    expect(screen.getAllByText('#夕陽').length).toBeGreaterThanOrEqual(1);

    // 開啟預覽視窗可看到標籤與「標籤」按鈕
    fireEvent.click(screen.getAllByTitle('放大預覽')[0]);
    const viewer = await screen.findByRole('dialog', { name: '圖片檢視' });
    expect(within(viewer).getByRole('button', { name: '標籤' })).toBeInTheDocument();
    expect(within(viewer).getByText('#海邊')).toBeInTheDocument();
    expect(within(viewer).getByText('#夕陽')).toBeInTheDocument();
  });

  it('可透過標籤篩選列與卡片標籤篩選圖片並清除篩選', async () => {
    renderGallery();
    await screen.findByText('海邊日落');

    const tagBar = await screen.findByRole('group', { name: '標籤' });
    fireEvent.click(within(tagBar).getByRole('button', { name: '#人像' }));

    await waitFor(() => {
      expect(screen.queryByText('海邊日落')).not.toBeInTheDocument();
      expect(screen.getByText('街頭人像')).toBeInTheDocument();
    });
    const listCalls = calls('image_gallery_list');
    expect(listCalls[listCalls.length - 1]).toMatchObject({ tag: '人像' });

    fireEvent.click(within(tagBar).getByRole('button', { name: '全部標籤' }));
    await waitFor(() => {
      expect(screen.getByText('海邊日落')).toBeInTheDocument();
      expect(screen.getByText('街頭人像')).toBeInTheDocument();
    });
  });

  it('支援批次新增與移除標籤並同步更新內容版本', async () => {
    renderGallery();
    await screen.findByText('海邊日落');
    const beforeRevision = useWorkspaceStore.getState().contentRevision;

    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    const selects = screen.getAllByRole('button', { name: /選取此圖片$/ });
    fireEvent.click(selects[0]);
    fireEvent.click(selects[1]);
    fireEvent.click(within(batchBar()).getByRole('button', { name: '標籤' }));

    const dialog = await screen.findByRole('dialog', { name: '批次管理標籤' });
    const input = within(dialog).getByPlaceholderText(/輸入標籤/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '2026' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '#精選' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '套用標籤' }));

    await waitFor(() =>
      expect(calls('image_gallery_batch_update_tags')).toEqual([
        { id: undefined, ids: ['tag-1', 'tag-2'], addTags: ['2026'], removeTags: ['精選'] },
      ].map(({ ids, addTags, removeTags }) => ({ ids, addTags, removeTags }))),
    );
    await waitFor(() => {
      expect(screen.getAllByText('#2026').length).toBeGreaterThanOrEqual(2);
    });
    expect(useWorkspaceStore.getState().contentRevision).toBeGreaterThan(beforeRevision);
  });

  it('無痕模式不顯示標籤篩選列也不呼叫標籤指令', () => {
    useWorkspaceStore.setState({ incognito: true });
    renderGallery({ incognito: true });
    expect(screen.queryByRole('group', { name: '標籤' })).toBeNull();
    expect(calls('image_gallery_list_tags')).toEqual([]);
  });
});

describe('ImageView 樹狀目錄管理', () => {
  type FolderRow = {
    id: string;
    parentId: string | null;
    name: string;
    sortOrder: number;
    createdAt: number;
    updatedAt: number;
  };
  type GalleryRow = Record<string, unknown> & {
    id: string;
    fileName: string;
    prompt: string;
    folderId: string | null;
    tags: string[];
  };

  let folders: FolderRow[];
  let gallery: GalleryRow[];

  const calls = (cmd: string) =>
    invokeMock.mock.calls.filter(([name]) => name === cmd).map(([, payload]) => payload);

  const makeItem = (id: string, prompt: string, folderId: string | null): GalleryRow => ({
    id,
    filePath: `D:\\out\\${id}.png`,
    fileName: `${id}.png`,
    hasThumb: false,
    prompt,
    negativePrompt: '',
    modelName: 'Turbo',
    mode: 'generate',
    size: '1024x1024',
    steps: 8,
    seed: 1,
    guidanceScale: 1,
    strength: 1,
    background: 'auto',
    loras: [],
    elapsedMs: 100,
    favorite: false,
    referenceCount: 0,
    tags: [],
    folderId,
    createdAt: 1000,
  });

  const computeCounts = () => {
    const byFolder: Record<string, number> = {};
    let unclassified = 0;
    for (const item of gallery) {
      if (item.folderId) {
        byFolder[item.folderId] = (byFolder[item.folderId] ?? 0) + 1;
      } else {
        unclassified += 1;
      }
    }
    return { total: gallery.length, unclassified, byFolder };
  };

  const renderTreeView = (props: { projectId?: string | null; incognito?: boolean } = {}) =>
    render(
      <ToastProvider>
        <ImageView
          projectId={props.projectId ?? 'proj-1'}
          incognito={props.incognito ?? false}
          status={INITIAL_STATUS}
          configuredModelFamily="qwen3.8-flash-next"
          configuredImageFamily="qwen-image-2.1-turbo"
        />
      </ToastProvider>,
    );

  beforeEach(() => {
    window.localStorage.removeItem('gufo.imageGallery.showFolderTree');
    window.localStorage.removeItem('gufo.imageGallery.collapsedFolders');
    folders = [
      { id: 'fld-root', parentId: null, name: '角色', sortOrder: 0, createdAt: 1, updatedAt: 1 },
      { id: 'fld-sub', parentId: 'fld-root', name: '主角', sortOrder: 0, createdAt: 2, updatedAt: 2 },
    ];
    gallery = [
      makeItem('img-u', '未分類風景', null),
      makeItem('img-r', '角色草圖', 'fld-root'),
      makeItem('img-s', '主角定稿', 'fld-sub'),
    ];

    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_get_settings') return { outputDir: 'D:\\out', autoSave: true };
      if (cmd === 'image_gallery_list_tags') return [];
      if (cmd === 'image_gallery_folder_list') return [...folders];
      if (cmd === 'image_gallery_folder_counts') return computeCounts();
      if (cmd === 'image_gallery_list') {
        const fid = payload?.folderId as string | null;
        const inc = payload?.includeSubfolders !== false;
        if (!fid) return [...gallery];
        if (fid === '__unclassified__') return gallery.filter((it) => !it.folderId);
        if (inc && fid === 'fld-root') {
          return gallery.filter((it) => it.folderId === 'fld-root' || it.folderId === 'fld-sub');
        }
        return gallery.filter((it) => it.folderId === fid);
      }
      if (cmd === 'image_gallery_folder_create') {
        const created: FolderRow = {
          id: 'fld-new',
          parentId: (payload?.parentId as string | null) ?? null,
          name: String(payload?.name ?? ''),
          sortOrder: folders.length,
          createdAt: 3,
          updatedAt: 3,
        };
        folders = [...folders, created];
        return created;
      }
      if (cmd === 'image_gallery_folder_rename') {
        const target = folders.find((f) => f.id === payload?.id)!;
        const updated = { ...target, name: String(payload?.name ?? '') };
        folders = folders.map((f) => (f.id === updated.id ? updated : f));
        return updated;
      }
      if (cmd === 'image_gallery_folder_move') {
        const target = folders.find((f) => f.id === payload?.id)!;
        const updated = { ...target, parentId: (payload?.parentId as string | null) ?? null };
        folders = folders.map((f) => (f.id === updated.id ? updated : f));
        return updated;
      }
      if (cmd === 'image_gallery_folder_delete') {
        const delId = String(payload?.id);
        folders = folders.filter((f) => f.id !== delId && f.parentId !== delId);
        gallery = gallery.map((it) =>
          it.folderId === delId || (delId === 'fld-root' && it.folderId === 'fld-sub')
            ? { ...it, folderId: null }
            : it,
        );
        return null;
      }
      if (cmd === 'image_gallery_move_to_folder') {
        const ids = payload?.ids as string[];
        const targetFolderId = (payload?.folderId as string | null) ?? null;
        gallery = gallery.map((it) => (ids.includes(it.id) ? { ...it, folderId: targetFolderId } : it));
        return ids.length;
      }
      if (cmd === 'image_gallery_save_item') {
        const req = payload?.req as { metadata: { prompt: string }; folderId?: string | null };
        const saved = makeItem('img-created', req.metadata.prompt, req.folderId ?? null);
        gallery = [saved, ...gallery];
        return saved;
      }
      if (cmd === 'image_gallery_get_thumbnail') return `data:thumb,${payload!.id}`;
      return null;
    });

    useWorkspaceStore.setState(
      { ...useWorkspaceStore.getInitialState(), activeProjectId: 'proj-1', incognito: false },
      true,
    );
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        engines: enginesWith({ image: { state: 'running', pid: 42 } }),
      },
      true,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('顯示資料夾樹與計數，支援篩選與包含子資料夾切換', async () => {
    renderTreeView();
    const sidebar = await screen.findByRole('complementary', { name: '資料夾' });
    await within(sidebar).findByText('角色');
    await screen.findByText('未分類風景');

    expect(within(sidebar).getByRole('button', { name: /全部圖片\s*3/ })).toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: /未分類\s*1/ })).toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: /角色\s*2/ })).toBeInTheDocument();

    fireEvent.click(within(sidebar).getByRole('button', { name: /角色\s*2/ }));
    await waitFor(() => {
      expect(screen.queryByText('未分類風景')).not.toBeInTheDocument();
      expect(screen.getByText('角色草圖')).toBeInTheDocument();
      expect(screen.getByText('主角定稿')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText('包含子資料夾'));
    await waitFor(() => {
      expect(screen.getByText('角色草圖')).toBeInTheDocument();
      expect(screen.queryByText('主角定稿')).not.toBeInTheDocument();
    });

    fireEvent.click(within(sidebar).getByRole('button', { name: /未分類\s*1/ }));
    await waitFor(() => {
      expect(screen.getByText('未分類風景')).toBeInTheDocument();
      expect(screen.queryByText('角色草圖')).not.toBeInTheDocument();
    });
    const listCalls = calls('image_gallery_list') as Array<Record<string, unknown>>;
    expect(listCalls[listCalls.length - 1]).toMatchObject({ folderId: '__unclassified__' });
  });

  it('支援新增、編輯與刪除資料夾（刪除時切回全部圖片並保留圖片）', async () => {
    renderTreeView();
    const sidebar = await screen.findByRole('complementary', { name: '資料夾' });
    await within(sidebar).findByText('角色');

    // 新增
    fireEvent.click(within(sidebar).getByRole('button', { name: '新增資料夾' }));
    const createDialog = await screen.findByRole('dialog', { name: '新增資料夾' });
    fireEvent.change(within(createDialog).getByLabelText('資料夾名稱'), { target: { value: '場景' } });
    fireEvent.click(within(createDialog).getByRole('button', { name: '建立' }));
    await waitFor(() =>
      expect(calls('image_gallery_folder_create')).toEqual([
        { projectId: 'proj-1', name: '場景', parentId: null },
      ]),
    );
    await within(sidebar).findByText('場景');

    // 編輯：重新命名並移動上層
    fireEvent.click(within(sidebar).getByRole('button', { name: '編輯資料夾：場景' }));
    const editDialog = await screen.findByRole('dialog', { name: '編輯資料夾' });
    fireEvent.change(within(editDialog).getByLabelText('資料夾名稱'), { target: { value: '背景' } });
    fireEvent.change(within(editDialog).getByLabelText('上層資料夾'), { target: { value: 'fld-root' } });
    fireEvent.click(within(editDialog).getByRole('button', { name: '儲存' }));
    await waitFor(() => {
      expect(calls('image_gallery_folder_rename')).toEqual([{ id: 'fld-new', name: '背景' }]);
      expect(calls('image_gallery_folder_move')).toEqual([{ id: 'fld-new', parentId: 'fld-root' }]);
    });

    // 先選取角色資料夾再刪除，刪除後應自動切回全部圖片
    fireEvent.click(within(sidebar).getByRole('button', { name: /^角色\s*\d+$/ }));
    fireEvent.click(within(sidebar).getByRole('button', { name: '刪除資料夾：角色' }));
    const confirmBtn = await screen.findByRole('button', { name: '刪除' });
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(calls('image_gallery_folder_delete')).toEqual([{ id: 'fld-root' }]),
    );
    await waitFor(() => {
      expect(screen.getByText('主角定稿')).toBeInTheDocument();
      expect(screen.getByText('未分類風景')).toBeInTheDocument();
    });
  });

  it('在資料夾內生圖會自動帶入目前選取的 folderId', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.endsWith('/images/generations')) return new Response('[]');
      return new Response('{"data":[{"b64_json":"QUJD"}]}');
    });

    renderTreeView();
    const sidebar = await screen.findByRole('complementary', { name: '資料夾' });
    await within(sidebar).findByText('主角');

    fireEvent.click(within(sidebar).getByRole('button', { name: /主角\s*1/ }));
    await waitFor(() => expect(screen.getByText('主角定稿')).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(/^描述想生成的畫面/), {
      target: { value: '新角色立繪' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));

    await waitFor(() => {
      const saveCalls = calls('image_gallery_save_item') as Array<{
        req: { projectId: string | null; folderId: string | null };
      }>;
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0].req).toMatchObject({ projectId: 'proj-1', folderId: 'fld-sub' });
    });
  });

  it('支援單張與批次移至資料夾彈窗以及拖曳圖片卡片歸類', async () => {
    renderTreeView();
    const sidebar = await screen.findByRole('complementary', { name: '資料夾' });
    await within(sidebar).findByText('角色');
    await screen.findByText('未分類風景');

    // 單張移至資料夾
    const moveButtons = screen.getAllByRole('button', { name: '移至資料夾' });
    fireEvent.click(moveButtons[0]);
    const dialog = await screen.findByRole('dialog', { name: '移至資料夾' });
    fireEvent.change(within(dialog).getByLabelText('移至資料夾'), { target: { value: 'fld-sub' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '移動' }));
    await waitFor(() =>
      expect(calls('image_gallery_move_to_folder')).toContainEqual({
        projectId: 'proj-1',
        ids: ['img-u'],
        folderId: 'fld-sub',
      }),
    );

    // 拖曳圖片卡片到資料夾
    const card = screen.getByText('角色草圖').closest('.image-gallery-card')!;
    const dropRow = within(sidebar).getByRole('button', { name: /^主角\s*\d+$/ }).closest('.image-folder-row')!;
    const dt = {
      effectAllowed: 'move',
      dropEffect: 'move',
      types: ['text/plain'],
      setData: vi.fn(),
      getData: vi.fn(),
    };
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(dropRow, { dataTransfer: dt });
    fireEvent.drop(dropRow, { dataTransfer: dt });
    await waitFor(() =>
      expect(calls('image_gallery_move_to_folder')).toContainEqual({
        projectId: 'proj-1',
        ids: ['img-r'],
        folderId: 'fld-sub',
      }),
    );

    // 批次移至資料夾
    fireEvent.click(screen.getByRole('button', { name: '批次管理' }));
    const selects = screen.getAllByRole('button', { name: /選取此圖片$/ });
    fireEvent.click(selects[0]);
    fireEvent.click(selects[1]);
    fireEvent.click(within(screen.getByRole('toolbar', { name: '批次管理' })).getByRole('button', { name: '移至資料夾' }));
    const batchDialog = await screen.findByRole('dialog', { name: '移至資料夾' });
    fireEvent.change(within(batchDialog).getByLabelText('移至資料夾'), { target: { value: '' } });
    fireEvent.click(within(batchDialog).getByRole('button', { name: '移動' }));
    await waitFor(() =>
      expect(calls('image_gallery_move_to_folder')).toContainEqual({
        projectId: 'proj-1',
        ids: ['img-u', 'img-r'],
        folderId: null,
      }),
    );
  });

  it('無痕模式不顯示資料夾樹且不呼叫資料夾指令', () => {
    useWorkspaceStore.setState({ incognito: true });
    renderTreeView({ incognito: true });
    expect(screen.queryByRole('complementary', { name: '資料夾' })).toBeNull();
    expect(calls('image_gallery_folder_list')).toEqual([]);
    expect(calls('image_gallery_folder_counts')).toEqual([]);
  });
});
