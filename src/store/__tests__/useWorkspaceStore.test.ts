import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Project } from '../../types';
import { useWorkspaceStore } from '../useWorkspaceStore';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const project = (id: string, incognitoDefault = false): Project => ({
  id,
  name: id,
  instructions: '',
  incognitoDefault,
  createdAt: 1,
  updatedAt: 1,
});

const store = () => useWorkspaceStore.getState();

describe('useWorkspaceStore', () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === 'project_list' ? [project('p1'), project('secret', true)] : null,
    );
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  });

  it('上次的專案已不存在時回到一般', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'gone' });
    await store().loadProjects();
    expect(store().activeProjectId).toBeNull();
    expect(store().incognito).toBe(false);
  });

  it('重新啟動後回到預設無痕的專案時，直接進入無痕模式', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'secret' });
    await store().loadProjects({ applyIncognitoDefault: true });
    expect(store()).toMatchObject({ activeProjectId: 'secret', incognito: true });
  });

  it('切換專案時依該專案的預設決定是否無痕，並記住選擇', async () => {
    await store().loadProjects();
    store().switchProject('secret');
    expect(store()).toMatchObject({ activeProjectId: 'secret', incognito: true });
    expect(localStorage.getItem('gufo_studio_project')).toBe('secret');
    store().switchProject('p1');
    expect(store()).toMatchObject({ activeProjectId: 'p1', incognito: false });
  });

  it('對話生成中不切換專案', async () => {
    await store().loadProjects();
    store().setChatGenerating(true);
    store().switchProject('p1');
    expect(store().activeProjectId).toBeNull();
  });

  it('刪除目前的專案後回到一般；失敗時不變動', async () => {
    await store().loadProjects();
    store().switchProject('p1');
    invokeMock.mockRejectedValueOnce('locked');
    await expect(store().deleteProject('p1', false)).rejects.toBe('locked');
    expect(store().activeProjectId).toBe('p1');

    await store().deleteProject('p1', false);
    expect(store()).toMatchObject({ activeProjectId: null, releasedProjectIds: ['p1'] });
    expect(store().projects.map((p) => p.id)).toEqual(['secret']);
    await store().deleteProject('secret', true);
    expect(store().releasedProjectIds).toEqual(['p1']);
  });
});
