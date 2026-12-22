import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { INITIAL_STATUS, useStudioStore } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { AudioView } from '../AudioView';
import { MusicView } from '../MusicView';
import { ToastProvider } from '../ToastProvider';

vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }));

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
    expect(screen.queryByText(/本次合成紀錄/)).not.toBeInTheDocument();
    rerender(audio({ projectId: 'p1' }));
    expect(screen.getByText('本次合成紀錄 (1)')).toBeInTheDocument();

    // 刪除專案但保留內容時，紀錄改列在「一般」
    act(() => useWorkspaceStore.setState({ releasedProjectIds: ['p1'] }));
    rerender(audio({ projectId: null }));
    expect(screen.getByText('本次合成紀錄 (1)')).toBeInTheDocument();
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
