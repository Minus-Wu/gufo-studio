import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INITIAL_CONFIG,
  INITIAL_IMAGE_STATUS,
  INITIAL_STATUS,
  useStudioStore,
} from '../../store/useStudioStore';
import { GufoServerConfig, ImageModelProfile } from '../../types';
import { ImageView } from '../ImageView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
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
        imageStatus={INITIAL_IMAGE_STATUS}
        configuredModelFamily="qwen3.8-flash-next"
        configuredImageFamily="qwen-image-2.1-turbo"
        isImageStarting={false}
        onStartImageServer={noop}
        onStopImageServer={noop}
        onOpenImageEngineConfig={noop}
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
