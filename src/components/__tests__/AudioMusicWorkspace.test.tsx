import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { MediaItem } from '../../types';
import { hasEnvironmentWork } from '../../utils/environmentWork';
import { AudioView } from '../AudioView';
import { MusicView } from '../MusicView';
import { ToastProvider } from '../ToastProvider';

/** 模擬後端的作品庫。 */
let stored: MediaItem[];
let saveError: string | null;
/** 每次存檔當下是否仍登記為進行中的工作；沒有登記時，自動上鎖會關閉環境而存檔失敗。 */
let workingAtSave: boolean[];
const invokeMock = vi.fn(async (cmd: string, payload: unknown): Promise<unknown> => {
  const args = payload as { projectId: string | null; kind: string; ids: string[] };
  switch (cmd) {
    case 'media_save_item': {
      workingAtSave.push(hasEnvironmentWork());
      if (saveError) throw saveError;
      const body = payload as Uint8Array;
      const length = new DataView(body.buffer).getUint32(0, true);
      const draft = JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
      const item = { ...draft, id: `saved-${stored.length}`, createdAt: stored.length };
      stored.push(item);
      return item;
    }
    case 'media_list':
      return stored.filter((it) => it.projectId === args.projectId && it.kind === args.kind);
    case 'media_delete_items':
      stored = stored.filter((it) => !args.ids.includes(it.id));
      return null;
    case 'media_read_audio':
      return new ArrayBuffer(4);
    default:
      return null;
  }
});
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, payload: unknown) => invokeMock(cmd, payload),
}));
const saveCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === 'media_save_item');

type Scope = { projectId?: string | null; incognito?: boolean };
const audio = (scope: Scope) => (
  <ToastProvider>
    <AudioView {...scope} status={INITIAL_STATUS} defaultTtsVoice="" onSendTextToChat={() => {}} />
  </ToastProvider>
);
const music = (scope: Scope) => (
  <ToastProvider>
    <MusicView {...scope} status={INITIAL_STATUS} />
  </ToastProvider>
);

let requests: Array<{ url: string; method: string; signal?: AbortSignal | null }>;
let respond: (url: string, init: RequestInit) => Promise<Response>;

beforeEach(() => {
  requests = [];
  stored = [];
  saveError = null;
  workingAtSave = [];
  invokeMock.mockClear();
  respond = async () => new Response('{}');
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    requests.push({ url, method: init.method ?? 'GET', signal: init.signal });
    return respond(url, init);
  });
  URL.createObjectURL = vi.fn(() => 'blob:audio');
  URL.revokeObjectURL = vi.fn();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  useStudioStore.setState({
    locale: 'zh-TW',
    engines: enginesWith({
      tts: { state: 'running', endpoint: 'http://tts' },
      music: { state: 'running', endpoint: 'http://music' },
    }),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('語音工作台', () => {
  const synthesizeButton = () => screen.getByRole('button', { name: /合成語音|開始合成/ });
  const speechRequest = () => requests.find((r) => r.url.endsWith('/audio/speech'));

  it('合成途中切換專案時，紀錄只出現在原本的專案', async () => {
    let finish!: (response: Response) => void;
    respond = (url) =>
      url.endsWith('/audio/speech')
        ? new Promise((resolve) => (finish = resolve))
        : Promise.resolve(new Response('{}'));
    const { rerender } = render(audio({ projectId: 'p1' }));
    fireEvent.click(synthesizeButton());
    await waitFor(() => expect(speechRequest()).toBeDefined());
    rerender(audio({ projectId: 'p2' }));
    await act(async () => finish(new Response('wav')));

    await screen.findByText(/語音合成完成/);
    expect(screen.queryByText(/合成紀錄（/)).not.toBeInTheDocument();
    rerender(audio({ projectId: 'p1' }));
    expect(await screen.findByText('合成紀錄（1）')).toBeInTheDocument();
    // 切換回來時不可自動播放
    expect(document.querySelector('audio')).toBeNull();
  });

  it('作品存到專案，重新開啟後仍可播放與刪除', async () => {
    respond = async (url) => new Response(url.endsWith('/audio/speech') ? 'wav' : '{}');
    const { unmount } = render(audio({ projectId: 'p1' }));
    fireEvent.click(synthesizeButton());
    await waitFor(() => expect(document.querySelector('audio')).not.toBeNull());
    expect(stored).toMatchObject([{ kind: 'speech', projectId: 'p1', format: 'wav' }]);
    expect(workingAtSave).toEqual([true]);
    await waitFor(() => expect(hasEnvironmentWork()).toBe(false));
    unmount();

    render(audio({ projectId: 'p1' }));
    fireEvent.click(await screen.findByRole('button', { name: '播放' }));
    await waitFor(() => expect(document.querySelector('audio')).not.toBeNull());
    expect(invokeMock).toHaveBeenCalledWith('media_read_audio', { id: 'saved-0' });

    fireEvent.click(screen.getByRole('button', { name: '刪除' }));
    expect(stored).toHaveLength(1);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(screen.queryByText(/合成紀錄（/)).not.toBeInTheDocument());
    expect(stored).toEqual([]);
  });

  it('儲存失敗時保留在畫面上並標示未儲存', async () => {
    saveError = 'disk full';
    respond = async (url) => new Response(url.endsWith('/audio/speech') ? 'wav' : '{}');
    render(audio({ projectId: 'p1' }));
    fireEvent.click(synthesizeButton());
    expect(await screen.findByText('未儲存')).toBeInTheDocument();
    expect(screen.getByText(/disk full/)).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('audio')).not.toBeNull());
  });

  it('無痕模式的作品不寫入磁碟，但可手動保存且刪除時不刪磁碟副本', async () => {
    respond = async (url) => new Response(url.endsWith('/audio/speech') ? 'wav' : '{}');
    render(audio({ projectId: 'p1', incognito: true }));
    fireEvent.click(synthesizeButton());
    expect(await screen.findByText('合成紀錄（1）')).toBeInTheDocument();
    expect(saveCalls()).toEqual([]);

    const beforeRev = useWorkspaceStore.getState().contentRevision;
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveCalls()).toHaveLength(1));
    expect(stored).toMatchObject([{ kind: 'speech', projectId: null, format: 'wav' }]);
    expect(useWorkspaceStore.getState().contentRevision).toBe(beforeRev + 1);
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();

    // 在無痕移除只清記憶體，不可刪除已保存的磁碟副本
    fireEvent.click(screen.getByRole('button', { name: '刪除' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '刪除' }));
    await waitFor(() => expect(screen.queryByText(/合成紀錄（/)).not.toBeInTheDocument());
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'media_delete_items')).toEqual([]);
    expect(stored).toHaveLength(1);
  });

  it('離開無痕模式時中止合成', async () => {
    respond = () => new Promise(() => {});
    const { unmount } = render(audio({ incognito: true }));
    fireEvent.click(synthesizeButton());
    await waitFor(() => expect(speechRequest()).toBeDefined());
    expect(useWorkspaceStore.getState().incognitoHasContent).toBe(true);
    unmount();
    expect(speechRequest()!.signal!.aborted).toBe(true);
  });
});

describe('音樂工作台', () => {
  const cancelled = () =>
    requests.filter((r) => r.method === 'DELETE').map((r) => r.url);
  const start = () => fireEvent.click(screen.getByRole('button', { name: '生成歌曲' }));

  it('離開無痕模式時取消引擎中的工作', async () => {
    respond = async () => new Response('{"id":"job1","status":"queued"}');
    const { unmount } = render(music({ incognito: true }));
    start();
    await screen.findByRole('button', { name: /取消/ });
    unmount();
    expect(cancelled()).toEqual(['http://music/audio/music/job1']);
  });

  it('送出後、取得工作編號前就離開，仍會取消該工作', async () => {
    let finish!: (response: Response) => void;
    respond = (_url, init) =>
      init.method === 'POST'
        ? new Promise((resolve) => (finish = resolve))
        : Promise.resolve(new Response('{}'));
    const { unmount } = render(music({ incognito: true }));
    start();
    await waitFor(() => expect(finish).toBeDefined());
    unmount();
    await act(async () => finish(new Response('{"id":"job2","status":"queued"}')));
    await waitFor(() => expect(cancelled()).toEqual(['http://music/audio/music/job2']));
  });

  const finishJob = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(music({ projectId: 'p1' }));
    start();
    await screen.findByRole('button', { name: /取消/ });
    await act(() => vi.advanceTimersByTimeAsync(1600));
  };

  it('完成的歌曲連同歌詞與樂譜存到專案，不自動播放', async () => {
    respond = async (url, init) => {
      if (init.method === 'POST') return new Response('{"id":"job3","status":"queued"}');
      if (url.endsWith('/content')) return new Response('wav');
      if (url.endsWith('/score')) return new Response('X:1');
      return new Response('{"id":"job3","status":"completed","seed":42}');
    };
    await finishJob();
    await screen.findByText(/歌曲生成完成/);
    expect(stored).toMatchObject([
      { kind: 'music', projectId: 'p1', format: 'wav', details: { score: 'X:1', seed: 42 } },
    ]);
    expect(stored[0].details.lyrics).toContain('[Verse]');
    expect(workingAtSave).toEqual([true]);
    await waitFor(() => expect(hasEnvironmentWork()).toBe(false));
    await waitFor(() => expect(document.querySelector('audio')).not.toBeNull());
    expect(document.querySelector('audio')!.autoplay).toBe(false);
  });

  it('無法取得音訊時顯示錯誤，不顯示生成完成', async () => {
    respond = async (url, init) => {
      if (init.method === 'POST') return new Response('{"id":"job4","status":"queued"}');
      if (/\/(content|score)$/.test(url)) return new Response('', { status: 404 });
      return new Response('{"id":"job4","status":"completed"}');
    };
    await finishJob();
    expect(await screen.findByText(/讀取音訊失敗：HTTP 404/)).toBeInTheDocument();
    expect(screen.queryByText(/歌曲生成完成/)).not.toBeInTheDocument();
    expect(stored).toEqual([]);
  });

  it('兩份同時掛載時欄位標籤仍各自對應', () => {
    render(
      <React.Fragment>
        <div>{music({})}</div>
        <div>{music({ incognito: true })}</div>
      </React.Fragment>,
    );
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
