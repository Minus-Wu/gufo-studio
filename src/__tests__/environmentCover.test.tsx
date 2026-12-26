import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { ToastProvider } from '../components/ToastProvider';
import { enginesWith } from '../engines/__tests__/engineTestUtils';
import { useStudioStore } from '../store/useStudioStore';
import { DEFAULT_PUBLIC_ENVIRONMENT, useWorkspaceStore } from '../store/useWorkspaceStore';
import type { EnvironmentState, Project } from '../types';
import { hasEnvironmentWork } from '../utils/environmentWork';

const { handlers, invokeMock } = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  },
}));
vi.mock('../components/ChatView', () => ({ ChatView: () => <div /> }));
// jsdom 不會載入圖片，縮圖永遠不會產生
vi.mock('../utils/imageEncoding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/imageEncoding')>()),
  createJpegThumbnailBase64: async () => 'THUMB',
}));

const pristine = useStudioStore.getState();
const PASSWORD = 'secret';
const project: Project = {
  id: 'p1',
  name: '機密專案',
  instructions: '',
  incognitoDefault: false,
  workspacePath: '',
  tabPrefs: null,
  environmentId: 'env_work',
  createdAt: 1,
  updatedAt: 1,
};
const workEnv = {
  id: 'env_work',
  name: '工作',
  isDefault: false,
  hasPassword: true,
  projectCount: 1,
  createdAt: 1,
  updatedAt: 1,
};

/** 模擬後端：與 `EnvironmentManager` 相同，忙碌時遮住，否則退回「公開」。 */
let backend: { env: string; busy: boolean; covered: boolean };
let requests: Array<{ signal: AbortSignal; answer: (b64: string) => void }>;
let saved: Array<{ projectId: string | null; env: string; working: boolean }>;
/** 引擎喚醒完成的時機，由測試控制。 */
let finishWake: () => void;

const envState = (): EnvironmentState => ({
  activeEnvironmentId: backend.env,
  environments: [DEFAULT_PUBLIC_ENVIRONMENT, workEnv],
  autoLockMinutes: 15,
  lockOnMinimize: true,
  covered: backend.covered,
});

const minimize = () =>
  act(async () => {
    if (backend.covered) return;
    if (backend.busy) {
      backend.covered = true;
      handlers.get('environment-covered')!({ payload: null });
    } else {
      backend.env = 'public';
      handlers.get('environment-locked')!({ payload: 'minimize' });
    }
  });

const cover = () => screen.queryByRole('dialog', { name: '環境「工作」已上鎖' });
const promptBox = () => screen.getByPlaceholderText(/^描述想生成的畫面/);

async function openImageTab() {
  render(
    <ToastProvider>
      <App />
    </ToastProvider>,
  );
  await waitFor(() => expect(handlers.has('environment-covered')).toBe(true));
  await waitFor(() => expect(useWorkspaceStore.getState().projects).toHaveLength(1));
  await screen.findByPlaceholderText(/^描述想生成的畫面/);
}

async function startImage() {
  fireEvent.change(promptBox(), { target: { value: '貓' } });
  fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
  await waitFor(() => expect(requests).toHaveLength(1));
  await waitFor(() => expect(backend.busy).toBe(true));
}

async function unlock(password: string) {
  fireEvent.change(within(cover()!).getByLabelText('密碼'), { target: { value: password } });
  await act(async () => {
    fireEvent.click(within(cover()!).getByRole('button', { name: '解鎖並返回' }));
  });
}

describe('生成途中自動上鎖', () => {
  beforeEach(() => {
    backend = { env: 'env_work', busy: false, covered: false };
    requests = [];
    saved = [];
    handlers.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'environment_state':
          return envState();
        case 'environment_set_busy':
          backend.busy = args!.busy as boolean;
          return null;
        case 'environment_cover':
          backend.covered = true;
          return null;
        case 'environment_uncover':
          if (args!.password !== PASSWORD) throw '密碼錯誤';
          backend.covered = false;
          return null;
        case 'environment_close_current':
          backend.env = 'public';
          backend.covered = false;
          return envState();
        case 'project_list':
          return backend.env === 'env_work' ? [project] : [];
        case 'image_gallery_get_settings':
          return { outputDir: '', autoSave: true };
        case 'image_gallery_save_item': {
          const req = args!.req as { projectId: string | null };
          saved.push({ projectId: req.projectId, env: backend.env, working: hasEnvironmentWork() });
          return { id: `img-${saved.length}`, projectId: req.projectId, metadata: {}, tags: [] };
        }
        case 'image_gallery_list':
        case 'image_gallery_list_tags':
        case 'get_config_file_issues':
        case 'code_list_repos':
          return [];
        case 'wake_sidecar_engine':
          return new Promise((resolve) => {
            finishWake = () =>
              resolve(enginesWith({ image: { state: 'running', pid: 42 } }).image);
          });
        case 'restart_image_engine':
          return 'restarted';
        case 'get_engine_status':
          return enginesWith({ image: { state: 'running', pid: 43 } }).image;
        case 'project_get_general_tab_prefs':
        case 'check_image_memory':
        case 'touch_sidecar_activity':
          return null;
        default:
          // 其餘初始化不影響這裡的流程
          return new Promise(() => {});
      }
    });
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (!url.endsWith('/images/generations')) {
        return Promise.resolve(new Response('[]'));
      }
      return new Promise<Response>((resolve, reject) => {
        requests.push({
          signal: init!.signal!,
          answer: (b64) => resolve(new Response(JSON.stringify({ data: [{ b64_json: b64 }] }))),
        });
        init!.signal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });
    useStudioStore.setState(
      {
        ...pristine,
        locale: 'zh-TW',
        activeTab: 'image',
        engines: enginesWith({ image: { state: 'running', pid: 42 } }),
      },
      true,
    );
    useWorkspaceStore.setState(
      {
        ...useWorkspaceStore.getInitialState(),
        activeEnvironmentId: 'env_work',
        environments: [DEFAULT_PUBLIC_ENVIRONMENT, workEnv],
        projects: [project],
        activeProjectId: 'p1',
      },
      true,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    useStudioStore.setState(pristine, true);
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it('生圖途中最小化只遮住畫面，完成後存回原專案，解鎖後工作台維持原狀', async () => {
    await openImageTab();
    const box = promptBox();
    await startImage();
    await minimize();

    expect(cover()).toBeInTheDocument();
    expect(document.body).toHaveClass('environment-covered');
    expect(within(cover()!).getByText(/工作仍在進行，不會中斷/)).toBeInTheDocument();
    expect(requests[0].signal.aborted).toBe(false);

    await act(async () => requests[0].answer('QUJD'));
    await waitFor(() =>
      expect(saved).toEqual([{ projectId: 'p1', env: 'env_work', working: true }]),
    );
    expect(await within(cover()!).findByText(/工作已結束/)).toBeInTheDocument();
    // 完成後再次最小化也不會離開環境
    await minimize();
    expect(backend.env).toBe('env_work');

    await unlock('wrong');
    expect(within(cover()!).getByRole('alert')).toHaveTextContent('密碼錯誤');
    await unlock(PASSWORD);
    expect(cover()).not.toBeInTheDocument();
    expect(document.body).not.toHaveClass('environment-covered');
    expect(promptBox()).toBe(box);
    expect(box).toHaveValue('貓');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1');
  });

  it('引擎仍在喚醒、尚未送出請求時最小化，也不會中斷', async () => {
    useStudioStore.setState({ engines: enginesWith({ image: { state: 'stopped' } }) });
    await openImageTab();
    fireEvent.change(promptBox(), { target: { value: '貓' } });
    fireEvent.click(screen.getByRole('button', { name: /^開始生成圖片/ }));
    await waitFor(() =>
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'wake_sidecar_engine')).toBe(true),
    );
    expect(requests).toHaveLength(0);
    expect(backend.busy).toBe(true);
    await minimize();
    expect(cover()).toBeInTheDocument();

    await act(async () => finishWake());
    await waitFor(() => expect(requests).toHaveLength(1));
    await act(async () => requests[0].answer('QUJD'));
    await waitFor(() =>
      expect(saved).toEqual([{ projectId: 'p1', env: 'env_work', working: true }]),
    );
  });

  it('佇列途中遮住時，後續任務照常執行並存檔', async () => {
    await openImageTab();
    for (const prompt of ['貓', '狗']) {
      fireEvent.change(promptBox(), { target: { value: prompt } });
      fireEvent.click(screen.getByRole('button', { name: '+ 加入目前任務' }));
    }
    fireEvent.click(screen.getByRole('button', { name: '開始執行 (2)' }));
    await waitFor(() => expect(requests).toHaveLength(1));
    await waitFor(() => expect(backend.busy).toBe(true));
    await minimize();

    await act(async () => requests[0].answer('QUJD'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(backend.busy).toBe(true);
    await act(async () => requests[1].answer('QUJD'));
    await waitFor(() => expect(saved).toHaveLength(2));
    await waitFor(() => expect(backend.busy).toBe(false));
    expect(saved.every((s) => s.projectId === 'p1' && s.env === 'env_work' && s.working)).toBe(true);
    expect(cover()).toBeInTheDocument();
  });

  it('遮住時快捷鍵無效；選擇離開時停止工作並退回公開', async () => {
    await openImageTab();
    await startImage();
    await minimize();

    fireEvent.keyDown(window, { key: '1', altKey: true });
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    expect(useStudioStore.getState().activeTab).toBe('image');
    expect(screen.queryByRole('dialog', { name: /命令/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    await act(async () => {
      fireEvent.click(within(cover()!).getByRole('button', { name: '停止工作並返回公開' }));
    });
    expect(cover()).not.toBeInTheDocument();
    expect(requests[0].signal.aborted).toBe(true);
    expect(backend.env).toBe('public');
    expect(useWorkspaceStore.getState().activeEnvironmentId).toBe('public');
    expect(saved).toEqual([]);
    fireEvent.keyDown(window, { key: '1', altKey: true });
    expect(useStudioStore.getState().activeTab).toBe('chat');
  });

  it('遮住時停止播放音訊，之後自動播放的內容也會暫停', async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const audio = document.body.appendChild(document.createElement('audio'));
    await openImageTab();
    await startImage();
    fireEvent(audio, new Event('play'));
    expect(pause).not.toHaveBeenCalled();

    await minimize();
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent(audio, new Event('play'));
    expect(pause).toHaveBeenCalledTimes(2);

    await unlock(PASSWORD);
    fireEvent(audio, new Event('play'));
    expect(pause).toHaveBeenCalledTimes(2);
    audio.remove();
    pause.mockRestore();
  });

  it('沒有工作時最小化，照舊立即退回公開', async () => {
    await openImageTab();
    await minimize();
    expect(cover()).not.toBeInTheDocument();
    expect(useWorkspaceStore.getState().activeEnvironmentId).toBe('public');
  });

  it('閒置逾時：有工作時遮住而不中斷，解鎖後重新計時；沒有工作時退回公開', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openImageTab();
    await startImage();
    await act(async () => vi.advanceTimersByTime(16 * 60_000));
    expect(cover()).toBeInTheDocument();
    expect(backend).toMatchObject({ env: 'env_work', covered: true });
    expect(requests[0].signal.aborted).toBe(false);

    await act(async () => requests[0].answer('QUJD'));
    await waitFor(() => expect(saved).toHaveLength(1));
    await act(async () => vi.advanceTimersByTime(60 * 60_000));
    expect(backend.env).toBe('env_work');

    await unlock(PASSWORD);
    await act(async () => vi.advanceTimersByTime(5 * 60_000));
    expect(backend.env).toBe('env_work');
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    expect(backend.env).toBe('public');
    expect(cover()).not.toBeInTheDocument();
  });

  it('重新載入介面後仍維持遮住；較早的環境狀態回應不會移除遮住的畫面', async () => {
    backend.covered = true;
    await openImageTab();
    await waitFor(() => expect(cover()).toBeInTheDocument());
    expect(within(cover()!).getByText(/工作已結束/)).toBeInTheDocument();

    backend.covered = false;
    await act(async () => void (await useWorkspaceStore.getState().loadEnvironmentState()));
    expect(cover()).toBeInTheDocument();
  });
});
