import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_CONFIG,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { GufoServerConfig, ImageModelProfile } from '../../types';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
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
const noop = () => {};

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
        onOpenModelConfig={noop}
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
        onOpenModelConfig={noop}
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
  });

  it('離開無痕模式時停止進行中的生成', async () => {
    const { unmount } = render(element({ incognito: true }));
    await generate('祕密');
    unmount();
    expect(fetchSignal!.aborted).toBe(true);
  });
});
