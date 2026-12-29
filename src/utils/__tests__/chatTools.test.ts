import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../engines/__tests__/engineTestUtils';
import { useStudioStore } from '../../store/useStudioStore';
import { KnowledgeBaseSummary } from '../../types';
import { retrieveContext } from '../chatRetrieval';
import { executeTool, prepareToolApproval, ToolContext } from '../chatTools';
import { pendingImageRecovery } from '../imageRequest';
import { RegisteredToolEntry } from '../toolCalling';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock('../imageEncoding', () => ({
  createJpegThumbnailBase64: async () => 'THUMB',
}));

const builtin = (
  builtinId: Extract<RegisteredToolEntry, { kind: 'builtin' }>['builtinId'],
): RegisteredToolEntry => ({
  kind: 'builtin',
  builtinId,
  name: builtinId,
  sourceLabel: 'builtin',
  requireApproval: false,
});

const contextOf = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  signal: new AbortController().signal,
  queryText: '原始問題',
  kbList: [{ id: 'kb1' }, { id: 'kb2' }] as KnowledgeBaseSummary[],
  selectedKbIds: [],
  sidecarOnDemandWake: true,
  projectId: null,
  incognito: false,
  onStatusNote: vi.fn(),
  onWebResult: vi.fn(),
  onRagResult: vi.fn(),
  onImage: vi.fn(),
  ...overrides,
});

const emptyRag = { hits: [], used_embedding: false, warning: null, elapsed_ms: 1 };
const emptyWeb = { query: '', provider_used: 'mock', hits: [], warning: null, elapsed_ms: 1 };

let handlers: Record<string, () => unknown>;

beforeEach(() => {
  handlers = {};
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => handlers[cmd]?.() ?? null);
  useStudioStore.setState({ engines: enginesWith({ image: { state: 'running' } }) });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('executeTool', () => {
  it('知識庫依序採用模型指定、使用者選取、全部知識庫', async () => {
    handlers.rag_search = () => emptyRag;
    const entry = builtin('rag_search');
    await executeTool(entry, { query: ' q ', kb_ids: ['x', '', 3] }, contextOf({ selectedKbIds: ['kb2'] }));
    await executeTool(entry, {}, contextOf({ selectedKbIds: ['kb2'] }));
    const result = await executeTool(entry, { kb_ids: [] }, contextOf());

    expect(invokeMock.mock.calls.map(([, payload]) => payload)).toEqual([
      { kbIds: ['x'], query: 'q' },
      { kbIds: ['kb2'], query: '原始問題' },
      { kbIds: ['kb1', 'kb2'], query: '原始問題' },
    ]);
    expect(JSON.parse(result.output)).toEqual({ hits: [], note: 'No matching RAG chunks.' });
  });

  it('執行途中停止時不再等待結果', async () => {
    handlers.web_search_query = () => new Promise(() => {});
    const controller = new AbortController();
    const running = executeTool(builtin('web_search'), {}, contextOf({ signal: controller.signal }));
    controller.abort();
    await expect(running).rejects.toThrow('Aborted');
  });

  it('生圖參數錯誤時不啟動引擎', async () => {
    const result = await executeTool(builtin('generate_image'), { prompt: ' ' }, contextOf());
    expect(result.isError).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('未啟用按需喚醒且生圖引擎未啟動時回報原因', async () => {
    useStudioStore.setState({ engines: enginesWith({}) });
    await expect(
      executeTool(builtin('generate_image'), { prompt: 'cat' }, contextOf({ sidecarOnDemandWake: false })),
    ).rejects.toThrow('未啟用按需喚醒');
    expect(invokeMock).not.toHaveBeenCalledWith('wake_sidecar_engine', expect.anything());
  });

  it('依設定將圖片與縮圖存入圖庫', async () => {
    handlers.image_gallery_get_settings = () => ({ outputDir: '', autoSave: true });
    vi.stubGlobal('fetch', async () => new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const context = contextOf({ projectId: 'p1' });
    const result = await executeTool(builtin('generate_image'), { prompt: 'cat' }, context);

    expect(JSON.parse(result.output)).toMatchObject({ ok: true, saved_to_gallery: true });
    expect(context.onImage).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('image_gallery_save_item', {
      req: expect.objectContaining({
        base64Data: 'QUJD',
        thumbnailBase64: 'THUMB',
        projectId: 'p1',
        metadata: expect.objectContaining({ prompt: 'cat', size: '1024x1024', steps: 8 }),
      }),
    });
  });

  it('記憶體不足時只提醒，不停止正在回覆的對話引擎', async () => {
    handlers.check_image_memory = () => ({
      available_bytes: 1,
      required_bytes: 2,
      primary_bytes: 5,
      primary_pid: 10,
    });
    vi.stubGlobal('fetch', async () => new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const context = contextOf({ incognito: true });
    const result = await executeTool(builtin('generate_image'), { prompt: 'cat' }, context);

    expect(JSON.parse(result.output)).toMatchObject({ ok: true });
    expect(context.onStatusNote).toHaveBeenLastCalledWith(
      expect.stringContaining('虛擬記憶體可能不足'),
    );
    expect(invokeMock).not.toHaveBeenCalledWith('stop_server');
  });

  it('無痕模式的圖片只留在對話中', async () => {
    handlers.image_gallery_get_settings = () => ({ outputDir: '', autoSave: true });
    vi.stubGlobal('fetch', async () => new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const context = contextOf({ incognito: true });
    const result = await executeTool(builtin('generate_image'), { prompt: 'cat' }, context);

    expect(JSON.parse(result.output)).toMatchObject({ ok: true, saved_to_gallery: false });
    expect(context.onImage).toHaveBeenCalledTimes(1);
    expect(invokeMock).not.toHaveBeenCalledWith('image_gallery_save_item', expect.anything());
  });

  it('生圖途中停止時重新啟動引擎，完成前不送出下一個請求', async () => {
    let finishRestart = (_outcome: string) => {};
    handlers.restart_image_engine = () =>
      new Promise((resolve) => (finishRestart = resolve));
    handlers.get_engine_status = () => enginesWith({ image: { state: 'running' } }).image;
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const controller = new AbortController();
    const stopped = executeTool(
      builtin('generate_image'),
      { prompt: 'cat' },
      contextOf({ signal: controller.signal }),
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(stopped).rejects.toThrow('Aborted');
    expect(invokeMock).toHaveBeenCalledWith('restart_image_engine', {
      role: 'image',
      pid: null,
      reason: 'cancelled',
    });

    fetchMock.mockResolvedValueOnce(new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const context = contextOf();
    const next = executeTool(builtin('generate_image'), { prompt: 'dog' }, context);
    await vi.waitFor(() =>
      expect(context.onStatusNote).toHaveBeenCalledWith('等待生圖引擎重新載入...'),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finishRestart('restarted');
    expect(JSON.parse((await next).output)).toMatchObject({ ok: true });
  });

  it('引擎中途失敗時重新啟動，並附上可能的原因', async () => {
    handlers.restart_image_engine = () =>
      new Promise((resolve) => setTimeout(() => resolve('restarted')));
    handlers.get_engine_status = () => enginesWith({ image: { state: 'running' } }).image;
    const failure = '{"error":{"message":"out of memory","code":"image_generation_failed"}}';
    vi.stubGlobal('fetch', async () => new Response(failure, { status: 500 }));
    await expect(
      executeTool(builtin('generate_image'), { prompt: 'cat' }, contextOf()),
    ).rejects.toThrow(/out of memory[\s\S]*可能是虛擬記憶體不足/);
    expect(invokeMock).toHaveBeenCalledWith('restart_image_engine', {
      role: 'image',
      pid: null,
      reason: 'failed',
    });
    await pendingImageRecovery();
  });

  it('存入圖庫失敗仍算生圖成功', async () => {
    handlers.image_gallery_get_settings = () => Promise.reject(new Error('磁碟已滿'));
    vi.stubGlobal('fetch', async () => new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const result = await executeTool(builtin('generate_image'), { prompt: 'cat' }, contextOf());
    expect(JSON.parse(result.output)).toMatchObject({ ok: true, saved_to_gallery: false });
  });

  it('指定 save_path 時將生成的圖片寫入工作區並通知更新', async () => {
    handlers.code_write_image = () => ({
      path: 'assets/rabbit.png',
      name: 'rabbit.png',
      mime: 'image/png',
      bytesWritten: 3,
      created: true,
    });
    vi.stubGlobal('fetch', async () => new Response('{"data":[{"b64_json":"QUJD"}]}'));
    const onMutated = vi.fn();
    const context = contextOf({
      workspacePath: 'D:\\Code\\Demo',
      onWorkspaceMutated: onMutated,
    });

    const result = await executeTool(
      builtin('generate_image'),
      { prompt: 'cute rabbit', size: '512x512', save_path: 'assets/rabbit.png' },
      context,
    );

    expect(invokeMock).toHaveBeenCalledWith('code_write_image', {
      workspaceRoot: 'D:\\Code\\Demo',
      path: 'assets/rabbit.png',
      base64Data: 'QUJD',
    });
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(context.onImage).toHaveBeenCalledWith({
      url: 'data:image/png;base64,QUJD',
      name: 'rabbit.png',
      sourcePath: 'assets/rabbit.png',
    });
    expect(JSON.parse(result.output)).toMatchObject({
      ok: true,
      size: '512x512',
      saved_to_workspace: 'assets/rabbit.png',
    });
  });
});

describe('retrieveContext', () => {
  it('網路沒有結果時提醒改由模型直接回答', async () => {
    handlers.web_search_query = () => emptyWeb;
    const result = await retrieveContext({
      query: 'q',
      signal: new AbortController().signal,
      web: {},
    });
    expect(result).toMatchObject({
      context: '',
      citations: { webHits: undefined, webWarning: expect.stringContaining('未找到相關結果') },
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('使用者停止時立即回傳 null', async () => {
    handlers.rag_search = () => new Promise(() => {});
    const controller = new AbortController();
    const running = retrieveContext({
      query: 'q',
      signal: controller.signal,
      rag: { kbIds: ['kb1'] },
    });
    controller.abort();
    expect(await running).toBeNull();
  });
});

describe('coding tools & dry-run preview', () => {
  it('prepares diff and command previews and surfaces dry-run errors', async () => {
    handlers.code_preview_edit = () => ({
      path: 'src/a.ts',
      diff: '--- a/src/a.ts\n+++ b/src/a.ts\n-1\n+2',
      addedLines: 1,
      removedLines: 1,
      created: false,
      replacements: 1,
    });
    const ctx = contextOf({ workspacePath: 'D:\\Code\\Demo' });
    const editPreview = await prepareToolApproval(
      builtin('code_edit_file'),
      { path: 'src/a.ts', old_text: '1', new_text: '2' },
      ctx,
    );
    expect(editPreview.preview).toMatchObject({ kind: 'diff', path: 'src/a.ts', addedLines: 1 });

    const missingArgs = await prepareToolApproval(builtin('code_edit_file'), { path: '' }, ctx);
    expect(missingArgs.error).toMatch(/non-empty/);

    const cmdPreview = await prepareToolApproval(
      builtin('code_run_command'),
      { command: 'npm test', timeout_secs: 45 },
      ctx,
    );
    expect(cmdPreview.preview).toEqual({
      kind: 'command',
      command: 'npm test',
      cwd: 'D:\\Code\\Demo',
      timeoutSecs: 45,
    });

    const clampedCmdPreview = await prepareToolApproval(
      builtin('code_run_command'),
      { command: 'cargo build', timeout_secs: 999 },
      ctx,
    );
    expect(clampedCmdPreview.preview).toEqual({
      kind: 'command',
      command: 'cargo build',
      cwd: 'D:\\Code\\Demo',
      timeoutSecs: 300,
    });

    const defaultDiagPreview = await prepareToolApproval(
      builtin('code_run_diagnostics'),
      {},
      ctx,
    );
    expect(defaultDiagPreview.preview).toEqual({
      kind: 'command',
      command: '[diagnostics] auto-detect',
      cwd: 'D:\\Code\\Demo',
      timeoutSecs: 90,
    });
  });

  it('executes workspace read/search/edit/run tools with formatted outputs', async () => {
    handlers.code_read_file = () => ({
      path: 'src/a.ts',
      content: 'const x = 1;\nconst y = 2;',
      totalLines: 2,
      startLine: 1,
      endLine: 2,
      truncated: false,
      sizeBytes: 24,
    });
    handlers.code_search = () => ({
      query: 'const',
      matches: [{ path: 'src/a.ts', line: 1, column: 1, preview: 'const x = 1;' }],
      truncated: false,
      filesSearched: 3,
    });
    handlers.code_run_command = () => ({
      command: 'npm test',
      cwd: 'D:\\Code\\Demo',
      exitCode: 0,
      stdout: 'all passed',
      stderr: '',
      truncated: false,
      timedOut: false,
      elapsedMs: 120,
    });
    const ctx = contextOf({ workspacePath: 'D:\\Code\\Demo' });

    const readRes = await executeTool(builtin('code_read_file'), { path: 'src/a.ts' }, ctx);
    expect(readRes.output).toContain('1: const x = 1;');
    expect(readRes.output).toContain('2: const y = 2;');

    const searchRes = await executeTool(builtin('code_search'), { query: 'const' }, ctx);
    expect(searchRes.output).toBe('src/a.ts:1: const x = 1;');

    const cmdRes = await executeTool(builtin('code_run_command'), { command: 'npm test' }, ctx);
    expect(cmdRes.isError).toBe(false);
    expect(JSON.parse(cmdRes.output)).toMatchObject({ exit_code: 0, stdout: 'all passed' });
  });

  it('runs semantic search and triggers checkpoint/mutation hooks on writes', async () => {
    handlers.code_search_index = () => ({
      hits: [
        {
          chunk_id: 'c1',
          kb_id: 'repo_abc',
          kb_name: 'idx',
          doc_id: 'd1',
          doc_name: 'src\\auth.rs',
          chunk_index: 0,
          content: 'pub fn verify_token() {}',
          score: 0.91,
          bm25_score: 0.8,
          vector_score: 0.95,
          match_mode: 'hybrid',
        },
      ],
      used_embedding: true,
      warning: null,
      elapsed_ms: 12,
    });
    handlers.code_edit_file = () => ({
      path: 'src/auth.rs',
      bytesWritten: 20,
      addedLines: 1,
      removedLines: 1,
      created: false,
      replacements: 1,
      diff: '',
    });

    const beforeWrite = vi.fn(async () => {});
    const onMutated = vi.fn();
    const ctx = contextOf({
      workspacePath: 'D:\\Code\\Demo',
      onBeforeCodeWrite: beforeWrite,
      onWorkspaceMutated: onMutated,
    });

    const sem = await executeTool(builtin('code_semantic_search'), { query: 'verify' }, ctx);
    expect(sem.isError).toBeUndefined();
    expect(sem.output).toContain('src/auth.rs');
    expect(sem.output).toContain('verify_token');

    await executeTool(
      builtin('code_edit_file'),
      { path: 'src/auth.rs', old_text: 'a', new_text: 'b' },
      ctx,
    );
    expect(beforeWrite).toHaveBeenCalledWith('src/auth.rs', 'D:\\Code\\Demo');
    expect(onMutated).toHaveBeenCalledTimes(1);
  });

  it('previews and executes code_run_diagnostics with structured report', async () => {
    handlers.code_run_diagnostics = () => ({
      checker: 'tsc',
      command: 'npx.cmd tsc --noEmit',
      exitCode: 2,
      timedOut: false,
      elapsedMs: 310,
      errorCount: 1,
      warningCount: 0,
      diagnostics: [
        {
          file: 'src/App.tsx',
          line: 12,
          column: 5,
          severity: 'error',
          code: 'TS2322',
          message: 'Type mismatch',
          source: 'tsc',
        },
      ],
      rawOutputPreview: 'src/App.tsx(12,5): error TS2322: Type mismatch',
    });

    const onMutated = vi.fn();
    const ctx = contextOf({
      workspacePath: 'D:\\Code\\Demo',
      onWorkspaceMutated: onMutated,
    });

    const preview = await prepareToolApproval(
      builtin('code_run_diagnostics'),
      { checker: 'tsc', timeout_secs: 45 },
      ctx,
    );
    expect(preview.preview).toEqual({
      kind: 'command',
      command: '[diagnostics] tsc',
      cwd: 'D:\\Code\\Demo',
      timeoutSecs: 45,
    });

    const res = await executeTool(
      builtin('code_run_diagnostics'),
      { checker: 'tsc' },
      ctx,
    );
    expect(res.isError).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(res.output);
    expect(parsed.error_count).toBe(1);
    expect(parsed.diagnostics[0]).toMatchObject({ file: 'src/App.tsx', line: 12, code: 'TS2322' });
  });

  it('lists project repos and routes cross-repo reads, edits, and errors cleanly', async () => {
    const repos = [
      {
        id: 'repo-1',
        projectId: 'p1',
        displayName: 'frontend',
        storageMode: 'managed' as const,
        localPath: 'D:\\gufo-repos\\repo-1',
        remoteName: 'origin',
        remoteUrl: 'https://example.com/org/frontend.git',
        remoteHistory: [],
        defaultBranch: 'main',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'repo-2',
        projectId: 'p1',
        displayName: 'backend',
        storageMode: 'managed' as const,
        localPath: 'D:\\gufo-repos\\repo-2',
        remoteName: 'origin',
        remoteUrl: 'https://example.com/org/backend.git',
        remoteHistory: [],
        defaultBranch: 'main',
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    handlers.code_read_file = () => ({
      path: 'Cargo.toml',
      content: '[package]',
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
      sizeBytes: 9,
    });
    handlers.code_edit_file = () => ({
      path: 'Cargo.toml',
      bytesWritten: 10,
      addedLines: 1,
      removedLines: 1,
      created: false,
      replacements: 1,
      diff: '',
    });

    const beforeWrite = vi.fn(async () => {});
    const ctx = contextOf({
      workspaceRepos: repos,
      activeRepoId: 'repo-1',
      onBeforeCodeWrite: beforeWrite,
    });

    const listRes = await executeTool(builtin('code_list_repos'), {}, ctx);
    const listed = JSON.parse(listRes.output);
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatchObject({ display_name: 'frontend', active: true });
    expect(listed[1]).toMatchObject({ display_name: 'backend', active: false });

    await executeTool(
      builtin('code_read_file'),
      { repo: 'backend', path: 'Cargo.toml' },
      ctx,
    );
    expect(invokeMock).toHaveBeenCalledWith('code_read_file', {
      workspaceRoot: 'D:\\gufo-repos\\repo-2',
      path: 'Cargo.toml',
      startLine: null,
      endLine: null,
    });

    await executeTool(
      builtin('code_edit_file'),
      { repo: 'backend', path: 'Cargo.toml', old_text: 'a', new_text: 'b' },
      ctx,
    );
    expect(beforeWrite).toHaveBeenCalledWith('Cargo.toml', 'D:\\gufo-repos\\repo-2');

    await expect(
      executeTool(builtin('code_read_file'), { repo: 'unknown', path: 'a.txt' }, ctx),
    ).rejects.toThrow(/frontend, backend/);
  });
});
