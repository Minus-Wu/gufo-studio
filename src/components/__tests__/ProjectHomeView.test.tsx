import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { Project } from '../../types';
import { ToastProvider } from '../ToastProvider';
import { ProjectHomeView } from '../workspace/ProjectHomeView';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const project: Project = {
  id: 'p1',
  name: '小說',
  instructions: '用第一人稱',
  incognitoDefault: false,
  createdAt: 1,
  updatedAt: 1,
};
const empty = { total: 0, items: [] };
const media = (kind: 'speech' | 'music', prompt: string) => ({
  id: `${kind}-1`,
  kind,
  projectId: 'p1',
  prompt,
  format: 'wav',
  details: {},
  elapsedMs: 1000,
  createdAt: 1,
});
const image = { id: 'img1', prompt: '封面' };
const overviewOf = (projectId: string | null) =>
  projectId === 'p1'
    ? {
        chat: { total: 7, items: [{ id: 's1', title: '第一章', preview: '開頭', updatedAt: 1 }] },
        image: { total: 1, items: [image] },
        speech: { total: 1, items: [media('speech', '朗讀稿')] },
        music: { total: 1, items: [media('music', '片頭曲')] },
        repos: {
          total: 1,
          items: [
            {
              id: 'r1',
              projectId: 'p1',
              displayName: 'novel-web',
              storageMode: 'managed',
              localPath: 'D:\\gufo-repos\\r1',
              remoteName: 'origin',
              remoteUrl: 'https://github.com/org/novel-web.git',
              remoteHistory: [],
              defaultBranch: 'main',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        writings: {
          total: 1,
          items: [
            {
              id: 'w1',
              projectId: 'p1',
              title: '星海紀事',
              kind: 'book',
              summary: '長篇科幻連載',
              tags: ['科幻'],
              status: 'draft',
              pinned: false,
              chapterCount: 3,
              loreCount: 2,
              totalWords: 1200,
              totalChars: 1300,
              preview: '長篇科幻連載',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
      }
    : { chat: empty, image: empty, speech: empty, music: empty, repos: empty, writings: empty };

const workspace = () => useWorkspaceStore.getState();
const section = (name: string) => within(screen.getByRole('region', { name }));
const renderHome = () =>
  render(
    <ToastProvider>
      <ProjectHomeView />
    </ToastProvider>,
  );

describe('ProjectHomeView', () => {
  beforeEach(() => {
    localStorage.clear();
    useStudioStore.setState({ locale: 'zh-TW', activeTab: 'project' });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.setState({ projects: [project], activeProjectId: 'p1' });
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, payload: { projectId: string | null }) =>
      cmd === 'project_overview' ? overviewOf(payload.projectId) : 'data:image/png;base64,',
    );
  });

  it('列出專案中的對話、圖片、語音與音樂，切換專案後換成該專案的內容', async () => {
    renderHome();
    expect(await screen.findByText('第一章')).toBeInTheDocument();
    expect(screen.getByText('用第一人稱')).toBeInTheDocument();
    expect(section('對話').getByRole('button', { name: '查看全部 7 項' })).toBeInTheDocument();
    expect(await section('圖片').findByAltText('封面')).toBeInTheDocument();
    expect(section('語音').getByText('朗讀稿')).toBeInTheDocument();
    expect(section('音樂').getByText('片頭曲')).toBeInTheDocument();
    expect(section('程式儲存庫').getByText('novel-web')).toBeInTheDocument();
    expect(section('文本創作').getByText('星海紀事')).toBeInTheDocument();

    fireEvent.click(section('文本創作').getByText('星海紀事'));
    await waitFor(() => expect(useStudioStore.getState().activeTab).toBe('writing'));
    expect(workspace().openRequest).toEqual({ tab: 'writing', workId: 'w1' });

    fireEvent.click(section('程式儲存庫').getByText('novel-web'));
    await waitFor(() => expect(useStudioStore.getState().activeTab).toBe('code'));
    expect(workspace().openRequest).toEqual({ tab: 'code', repoId: 'r1' });

    fireEvent.click(screen.getByRole('button', { name: '一般' }));
    expect(await screen.findByText('還沒有音樂。')).toBeInTheDocument();
    expect(screen.getByText('還沒有文本創作。')).toBeInTheDocument();
    expect(workspace().activeProjectId).toBeNull();
    expect(screen.queryByText('第一章')).not.toBeInTheDocument();
  });

  it('點選對話或圖片時，在對應的工作台開啟', async () => {
    renderHome();
    fireEvent.click(await screen.findByText('第一章'));
    await waitFor(() => expect(useStudioStore.getState().activeTab).toBe('chat'));
    expect(workspace().openRequest).toEqual({ tab: 'chat', sessionId: 's1' });

    fireEvent.click(await section('圖片').findByAltText('封面'));
    await waitFor(() => expect(useStudioStore.getState().activeTab).toBe('image'));
    expect(workspace().openRequest).toEqual({ tab: 'image', item: image });
  });

  it('無痕模式已有內容時，先確認才開啟已儲存的對話', async () => {
    useWorkspaceStore.setState({ incognito: true, incognitoHasContent: true });
    renderHome();
    fireEvent.click(await screen.findByText('第一章'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByText('結束無痕模式？')).not.toBeInTheDocument());
    expect(workspace()).toMatchObject({ incognito: true, openRequest: null });

    fireEvent.click(screen.getByText('第一章'));
    fireEvent.click(await screen.findByRole('button', { name: '捨棄並離開' }));
    await waitFor(() => expect(workspace().openRequest).not.toBeNull());
    expect(workspace().incognito).toBe(false);
  });

  it('回覆生成中不能切換專案或開啟其他對話', async () => {
    useWorkspaceStore.setState({ chatGenerating: true });
    renderHome();
    expect((await screen.findByText('第一章')).closest('button')).toBeDisabled();
    expect(screen.getByRole('button', { name: '一般' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '新對話' })).toBeDisabled();
  });

  it('讀取失敗時顯示原因', async () => {
    invokeMock.mockRejectedValue('database is locked');
    renderHome();
    expect(await screen.findByRole('alert')).toHaveTextContent('database is locked');
  });

  it('依該專案自訂順序顯示區塊，隱藏全部創作項目時提供還原預設', async () => {
    useWorkspaceStore.setState({
      projects: [
        {
          ...project,
          tabPrefs: {
            order: ['writing', 'code', 'project', 'chat', 'image', 'audio', 'music'],
            hidden: ['music', 'audio'],
          },
        },
      ],
      activeProjectId: 'p1',
    });
    renderHome();
    await screen.findByText('星海紀事');
    const headings = screen
      .getAllByRole('region')
      .map((el) => el.getAttribute('aria-label'));
    expect(headings).toEqual(['文本創作', '程式儲存庫', '對話', '圖片']);

    useWorkspaceStore.setState({
      projects: [
        {
          ...project,
          tabPrefs: {
            order: ['project', 'chat', 'image', 'audio', 'music', 'code', 'writing'],
            hidden: ['chat', 'image', 'audio', 'music', 'code', 'writing'],
          },
        },
      ],
      activeProjectId: 'p1',
    });
    expect(await screen.findByText('已隱藏所有創作項目')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '還原預設' }));
    expect(await screen.findByText('第一章')).toBeInTheDocument();
  });

  it('從總覽新增與編輯專案', async () => {
    renderHome();
    fireEvent.click(screen.getByRole('button', { name: '新增專案' }));
    expect(screen.getByLabelText('專案名稱')).toHaveValue('');
    fireEvent.click(screen.getAllByRole('button', { name: '關閉' })[0]);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '編輯專案' }));
    expect(screen.getByLabelText('專案名稱')).toHaveValue('小說');
  });
});
