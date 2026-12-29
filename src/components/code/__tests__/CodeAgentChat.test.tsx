import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enginesWith } from '../../../engines/__tests__/engineTestUtils';
import { INITIAL_CONFIG, INITIAL_STATUS, useStudioStore } from '../../../store/useStudioStore';
import { useWorkspaceStore } from '../../../store/useWorkspaceStore';
import { ChatMessage, CodeFileEntry, CodeGitInfo } from '../../../types';
import { DEFAULT_MCP_CONFIG } from '../../../utils/toolCalling';
import { ToastProvider } from '../../ToastProvider';
import { CodeAgentChat } from '../CodeAgentChat';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('../../../utils/imageEncoding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/imageEncoding')>()),
  createJpegThumbnailBase64: async () => 'THUMB',
}));

const sampleFiles: CodeFileEntry[] = [
  { path: 'AGENTS.md', name: 'AGENTS.md', isDir: false, size: 120, depth: 0 },
  { path: 'src', name: 'src', isDir: true, size: 0, depth: 0 },
  { path: 'src/app.ts', name: 'app.ts', isDir: false, size: 80, depth: 1 },
];

const sampleGit: CodeGitInfo = {
  isGitRepo: true,
  branch: 'main',
  entries: [],
  diff: '',
  diffTruncated: false,
};

const sseResponse = (content: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200 },
  );

const renderAgent = (props: Partial<React.ComponentProps<typeof CodeAgentChat>> = {}) => {
  const onOpenFileInWorkbench = props.onOpenFileInWorkbench ?? vi.fn();
  const onOpenWorkbenchTab = props.onOpenWorkbenchTab ?? vi.fn();
  const onToggleSidebar = props.onToggleSidebar ?? vi.fn();
  render(
    <ToastProvider>
      <CodeAgentChat
        projectId="p1"
        incognito={false}
        workspacePath="D:\\Code\\Demo"
        activeRepo={null}
        repos={[]}
        files={sampleFiles}
        gitInfo={sampleGit}
        checkpointsCount={0}
        sidebarOpen={false}
        onToggleSidebar={onToggleSidebar}
        onOpenFileInWorkbench={onOpenFileInWorkbench}
        onOpenWorkbenchTab={onOpenWorkbenchTab}
        status={{ ...INITIAL_STATUS, state: 'running', port: 12223 }}
        contextWindow={32768}
        {...props}
      />
    </ToastProvider>,
  );
  return { onOpenFileInWorkbench, onOpenWorkbenchTab, onToggleSidebar };
};

describe('CodeAgentChat', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({
      locale: 'zh-TW',
      config: { ...INITIAL_CONFIG, sidecar_on_demand_wake: true },
      engines: enginesWith({}),
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: false },
      mcpTools: [],
    });
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'chat_list_sessions':
          return [];
        case 'code_read_file':
          if (args?.path === 'AGENTS.md') {
            return {
              path: 'AGENTS.md',
              content: 'Follow project rules strictly.',
              totalLines: 1,
              startLine: 1,
              endLine: 1,
              truncated: false,
              sizeBytes: 30,
            };
          }
          return {
            path: String(args?.path ?? ''),
            content: 'export const app = 1;',
            totalLines: 1,
            startLine: 1,
            endLine: 1,
            truncated: false,
            sizeBytes: 21,
          };
        case 'chat_create_session':
          return {
            id: 'code-s1',
            title: String(args?.title ?? '新開發工作階段'),
            systemPrompt: '',
            modelName: '',
            pinned: false,
            sessionKind: 'code',
            repoId: args?.repoId ?? null,
            createdAt: 1,
            updatedAt: 1,
            messages: [],
          };
        case 'chat_save_messages':
          return {
            id: 'code-s1',
            title: '新開發工作階段',
            systemPrompt: '',
            modelName: '',
            pinned: false,
            sessionKind: 'code',
            repoId: null,
            messageCount: 2,
            preview: 'ok',
            createdAt: 1,
            updatedAt: 2,
          };
        default:
          return null;
      }
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('auto-enables coding tools, toggles Build/Plan via button and Shift+Tab, and toggles session perms', async () => {
    renderAgent();

    // 即使全域 builtin_code_tools 為 false，仍自動啟用工作區開發工具
    expect(await screen.findByText(/個開發工具/)).toBeInTheDocument();

    const buildPillMatch = screen.getByText(/個開發工具/).textContent ?? '';
    const buildCount = Number(buildPillMatch.match(/\d+/)?.[0] ?? 0);
    expect(buildCount).toBeGreaterThan(0);

    // 切換工作階段自動允許權限
    const writePermBtn = screen.getByRole('button', { name: '寫入：需確認' });
    const execPermBtn = screen.getByRole('button', { name: '指令：需確認' });
    expect(writePermBtn).toHaveAttribute('aria-pressed', 'false');
    expect(execPermBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(writePermBtn);
    fireEvent.click(execPermBtn);
    expect(screen.getByRole('button', { name: '寫入：自動' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '指令：自動' })).toHaveAttribute('aria-pressed', 'true');

    // 點擊切換 Plan 模式，工具數應減少（移除寫入／執行工具）
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    const planPillText = (await screen.findByText(/個唯讀工具/)).textContent ?? '';
    const planCount = Number(planPillText.match(/\d+/)?.[0] ?? 0);
    expect(planCount).toBeGreaterThan(0);
    expect(planCount).toBeLessThan(buildCount);
    expect(screen.queryByRole('button', { name: /寫入：/ })).not.toBeInTheDocument();

    // Shift+Tab 切回 Build
    const textarea = screen.getByPlaceholderText(/提出架構疑問/);
    fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true });
    expect(await screen.findByText(/個開發工具/)).toBeInTheDocument();
  });

  it('auto-loads AGENTS.md, supports @file mention attachment, and sends context in system prompt', async () => {
    const fetchMock = vi.fn(async () => sseResponse('已收到專案脈絡'));
    vi.stubGlobal('fetch', fetchMock);
    renderAgent();

    expect(await screen.findByText('AGENTS.md')).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '請看 @app', selectionStart: 7 } });

    const option = await screen.findByRole('option', { name: /src\/app\.ts/ });
    fireEvent.mouseDown(option);

    expect(await screen.findByRole('button', { name: 'src/app.ts' })).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: '請說明這個檔案' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const sysMsg = body.messages.find((m: { role: string }) => m.role === 'system');
    expect(sysMsg.content).toContain('Follow project rules strictly.');
    expect(sysMsg.content).toContain('src/app.ts');
    expect(sysMsg.content).toContain('export const app = 1;');
    expect(Array.isArray(body.tools) && body.tools.length > 0).toBe(true);
  });

  it('opens file in workbench when clicking file button inside a code tool trace card', async () => {
    const assistantMsg: ChatMessage = {
      id: 'm2',
      role: 'assistant',
      content: '已讀取檔案',
      timestamp: 2,
      toolTraces: [
        {
          id: 't1',
          name: 'code_read_file',
          source: 'builtin',
          argumentsJson: JSON.stringify({ path: 'src/app.ts', start_line: 3, end_line: 10 }),
          filePath: 'src/app.ts',
          status: 'completed',
          elapsedMs: 5,
        },
      ],
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'chat_list_sessions') {
        return [
          {
            id: 'code-s1',
            title: '既有開發對話',
            systemPrompt: '',
            modelName: '',
            pinned: false,
            sessionKind: 'code',
            repoId: null,
            messageCount: 1,
            preview: '已讀取檔案',
            createdAt: 1,
            updatedAt: 2,
          },
        ];
      }
      if (cmd === 'chat_get_session') {
        return {
          id: 'code-s1',
          title: '既有開發對話',
          systemPrompt: '',
          modelName: '',
          pinned: false,
          sessionKind: 'code',
          repoId: null,
          createdAt: 1,
          updatedAt: 2,
          messages: [assistantMsg],
        };
      }
      return null;
    });

    const { onOpenFileInWorkbench } = renderAgent({ requestedSessionId: 'code-s1' });
    const openBtn = await screen.findByRole('button', { name: '在右側開啟 src/app.ts' });
    fireEvent.click(openBtn);
    expect(onOpenFileInWorkbench).toHaveBeenCalledWith('src/app.ts', 3);
  });

  it('never persists sessions in incognito mode and sends cache_prompt: false', async () => {
    const fetchMock = vi.fn(async () => sseResponse('無痕回覆'));
    vi.stubGlobal('fetch', fetchMock);
    renderAgent({ incognito: true });

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '無痕測試' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await screen.findByText('無痕回覆');

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.cache_prompt).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith('chat_create_session', expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith('chat_save_messages', expect.anything());

    // 無頭像、使用者訊息靠右、助理訊息標記正確
    expect(document.querySelector('.message-avatar')).toBeNull();
    expect(document.querySelector('.message-row.is-user')).not.toBeNull();
    expect(document.querySelector('.message-row.is-assistant')).not.toBeNull();
  });

  it('supports pasting images into composer and sending image_url to the model', async () => {
    const fetchMock = vi.fn(async () => sseResponse('已看到圖片'));
    vi.stubGlobal('fetch', fetchMock);
    renderAgent();

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    const imgFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', {
      type: 'image/png',
    });

    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            type: 'image/png',
            getAsFile: () => imgFile,
          },
        ],
      },
    });

    expect(await screen.findByAltText('shot.png')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const userMsg = body.messages.find((m: { role: string }) => m.role === 'user');
    expect(Array.isArray(userMsg.content)).toBe(true);
    expect(
      userMsg.content.some(
        (part: { type: string; image_url?: { url: string } }) =>
          part.type === 'image_url' && part.image_url?.url.startsWith('data:image/png;base64,'),
      ),
    ).toBe(true);
  });

  it('injects queued instruction immediately after the current tool stage finishes (mid-run steering)', async () => {
    useStudioStore.setState({
      locale: 'zh-TW',
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        builtin_code_tools: true,
        auto_approve_code_exec: true,
      },
      mcpTools: [],
    });

    let resolveTool!: (val: unknown) => void;
    const toolPromise = new Promise((r) => {
      resolveTool = r;
    });
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'code_run_command') return toolPromise;
      return baseImpl(cmd, args);
    });

    const toolCallResponse = () =>
      new Response(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'code_run_command',
                      arguments: JSON.stringify({ command: 'cargo test' }),
                    },
                  },
                ],
              },
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    const capturedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)));
      if (capturedBodies.length === 1) return toolCallResponse();
      return sseResponse('收到，已取消測試並直接說明。');
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAgent();
    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '請執行測試' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    // 等待工具呼叫進入執行中
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_run_command', expect.anything()),
    );

    // 執行途中仍可送出新指令進入佇列
    fireEvent.change(textarea, { target: { value: '先不要跑測試了' } });
    fireEvent.click(screen.getByRole('button', { name: '排程送出' }));
    expect(await screen.findByText('排程佇列（1）')).toBeInTheDocument();
    expect(screen.getByText('先不要跑測試了')).toBeInTheDocument();

    // 結束目前工具階段，確認新指示緊接在 role: 'tool' 後插入下一輪請求
    resolveTool({
      command: 'cargo test',
      cwd: 'D:\\Code\\Demo',
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
      elapsedMs: 120,
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const secondMsgs = capturedBodies[1].messages;
    const lastTwo = secondMsgs.slice(-2);
    expect(lastTwo[0].role).toBe('tool');
    expect(lastTwo[1]).toEqual({ role: 'user', content: '先不要跑測試了' });

    expect(await screen.findByText('收到，已取消測試並直接說明。')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /排程佇列/ })).not.toBeInTheDocument();
  });

  it('queues multiple prompts in FIFO order and pauses queue when user clicks Stop', async () => {
    let releaseFirst!: () => void;
    const firstStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '第一輪回覆' } }] })}\n\n`),
        );
        releaseFirst = () => {
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          controller.close();
        };
      },
    });

    const sentUserTexts: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
      if (lastUser) sentUserTexts.push(lastUser.content);
      if (sentUserTexts.length === 1) return new Response(firstStream, { status: 200 });
      return sseResponse(`回覆：${lastUser?.content}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAgent();
    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '任務一' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await screen.findByText('第一輪回覆');

    // 串流途中連續排入兩筆指令
    fireEvent.change(textarea, { target: { value: '任務二' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.change(textarea, { target: { value: '任務三' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(await screen.findByText('排程佇列（2）')).toBeInTheDocument();

    // 第一輪結束後，佇列自動依 FIFO 順序送出任務二與任務三
    releaseFirst();
    await waitFor(() => expect(sentUserTexts).toEqual(['任務一', '任務二', '任務三']));
    expect(await screen.findByText('回覆：任務二')).toBeInTheDocument();
    expect(await screen.findByText('回覆：任務三')).toBeInTheDocument();

    // 驗證手動停止會暫停剩餘佇列
    let releaseHold!: () => void;
    const holdStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '進行中' } }] })}\n\n`),
        );
        releaseHold = () => {
          controller.close();
        };
      },
    });
    fetchMock.mockImplementationOnce(async () => new Response(holdStream, { status: 200 }));
    fireEvent.change(textarea, { target: { value: '任務四' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await screen.findByText('進行中');

    fireEvent.change(textarea, { target: { value: '暫停後不自動送出' } });
    fireEvent.click(screen.getByRole('button', { name: '排程送出' }));
    expect(await screen.findByText('排程佇列（1）')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    releaseHold();
    expect(await screen.findByRole('button', { name: '繼續執行' })).toBeInTheDocument();
    expect(screen.getByText('暫停後不自動送出')).toBeInTheDocument();
  });

  it('opens side-panel image viewer from compact thumbnail and browses all conversation images', async () => {
    const messages: ChatMessage[] = [
      {
        id: 'u-img',
        role: 'user',
        content: '參考圖',
        timestamp: 1,
        images: [{ url: 'data:image/png;base64,AAA', name: 'ref.png' }],
      },
      {
        id: 'a-img',
        role: 'assistant',
        content: '拍好了',
        timestamp: 2,
        images: [
          {
            url: 'data:image/jpeg;base64,BBB',
            name: 'p.jpg',
            sourcePath: 'shots/p.jpg',
          },
        ],
      },
    ];

    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'chat_get_session') {
        return {
          id: 'code-img-s1',
          title: '圖片檢視',
          systemPrompt: '',
          modelName: '',
          pinned: false,
          sessionKind: 'code',
          repoId: null,
          createdAt: 1,
          updatedAt: 2,
          messages,
        };
      }
      return baseImpl(cmd, args);
    });

    renderAgent({ requestedSessionId: 'code-img-s1' });

    const firstThumb = await screen.findByAltText('ref.png');
    fireEvent.click(firstThumb.closest('button')!);

    const drawer = await screen.findByRole('region', { name: '對話圖片側邊欄' });
    expect(drawer).toHaveTextContent('1 / 2');
    expect(drawer).toHaveTextContent('ref.png');
    expect(drawer).toHaveTextContent('已存於對話');

    // 右鍵方向切換到第二張（助理內嵌的工作區截圖快照）
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(drawer).toHaveTextContent('2 / 2');
    expect(drawer).toHaveTextContent('p.jpg');

    // 縮圖列跳回第一張
    const stripOption = screen.getByRole('option', { name: /1/ });
    fireEvent.click(stripOption);
    expect(drawer).toHaveTextContent('1 / 2');

    // Escape 關閉側邊欄
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: '對話圖片側邊欄' })).not.toBeInTheDocument();
  });

  it('supports adding embedded chat images to project gallery via card and drawer, and notifies workspace', async () => {
    const savedCalls: Array<Record<string, unknown>> = [];
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'chat_get_session') {
        return {
          id: 'code-img-gallery',
          title: '加入圖庫',
          systemPrompt: '',
          modelName: '',
          pinned: false,
          sessionKind: 'code',
          repoId: null,
          createdAt: 1,
          updatedAt: 2,
          messages: [
            {
              id: 'a-1',
              role: 'assistant',
              content: '結果如下',
              timestamp: 1000,
              images: [
                {
                  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAQAAAAT41L6',
                  name: 'shot.png',
                  sourcePath: 'shots/shot.png',
                },
              ],
            },
          ],
        };
      }
      if (cmd === 'image_gallery_save_item') {
        savedCalls.push(args ?? {});
        return { id: 'img-new' };
      }
      return baseImpl(cmd, args);
    });

    const revBefore = useWorkspaceStore.getState().contentRevision;
    renderAgent({ projectId: 'proj-alpha', requestedSessionId: 'code-img-gallery' });

    const addBtn = await screen.findByRole('button', { name: '加入專案圖片' });
    fireEvent.click(addBtn);

    await waitFor(() => expect(savedCalls).toHaveLength(1));
    expect(savedCalls[0].req).toMatchObject({
      projectId: 'proj-alpha',
      base64Data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAQAAAAT41L6',
      metadata: {
        prompt: 'shots/shot.png',
        mode: 'import',
        size: '2x3',
      },
      tags: ['程式對話'],
    });
    expect(useWorkspaceStore.getState().contentRevision).toBe(revBefore + 1);

    // 側邊欄也會顯示「已加入圖片庫」狀態
    const thumb = screen.getByAltText('shot.png');
    fireEvent.click(thumb.closest('button')!);
    const drawer = await screen.findByRole('region', { name: '對話圖片側邊欄' });
    expect(drawer).toHaveTextContent('已加入圖片庫');
  });

  it('opens target project modal instead of auto-saving when adding image in incognito mode', async () => {
    const savedCalls: Array<Record<string, unknown>> = [];
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'image_gallery_save_item') {
        savedCalls.push(args ?? {});
        return { id: 'img-inc' };
      }
      return baseImpl(cmd, args);
    });

    useWorkspaceStore.setState({
      projects: [{ id: 'p-target', name: '目標專案', createdAt: 1, updatedAt: 1 }] as never,
    });
    renderAgent({
      incognito: true,
      pendingInjection: {
        id: 77,
        images: [{ url: 'data:image/png;base64,AAA', name: 'inc.png' }],
      },
    });

    // pendingInjection 會自動帶入圖片到輸入區
    await screen.findByAltText('inc.png');
    // 送出產生訊息後再點擊加入專案圖片
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(sseResponse('收到圖片'));
    try {
      fireEvent.click(screen.getByRole('button', { name: '送出' }));
      const addBtn = await screen.findByRole('button', { name: '加入專案圖片' });
      fireEvent.click(addBtn);
      const modal = await screen.findByRole('dialog', { name: '儲存圖片至專案圖庫' });
      expect(savedCalls).toHaveLength(0);
      expect(modal).toHaveTextContent('目標專案');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('accepts pendingInjection images and shows context overview popover with server cache stats', async () => {
    const onConsumedInjection = vi.fn();
    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'chat_get_session') {
        return {
          id: 'code-ctx-s1',
          title: 'Context 概況測試',
          systemPrompt: '',
          modelName: '',
          pinned: false,
          sessionKind: 'code',
          repoId: null,
          createdAt: 1,
          updatedAt: 2,
          messages: [
            { id: 'u1', role: 'user', content: '請檢查架構', timestamp: 1 },
            {
              id: 'a1',
              role: 'assistant',
              content: '完成',
              timestamp: 2,
              metrics: { promptTokens: 4000, completionTokens: 200, cachedTokens: 2000 },
            },
          ],
        };
      }
      return baseImpl(cmd, args);
    });

    renderAgent({
      requestedSessionId: 'code-ctx-s1',
      contextWindow: 32768,
      pendingInjection: {
        id: 101,
        images: [{ url: 'data:image/png;base64,CCC', name: 'from-gallery.png' }],
      },
      onConsumedInjection,
    });

    await screen.findByAltText('from-gallery.png');
    await waitFor(() => expect(onConsumedInjection).toHaveBeenCalledTimes(1));

    const trigger = await screen.findByRole('button', { name: 'Context 概況' });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Context 概況' });
    expect(dialog).toHaveTextContent('伺服器實測');
    expect(dialog).toHaveTextContent('系統提示與目錄快照');
    expect(dialog).toHaveTextContent('專案規範');
    expect(dialog).toHaveTextContent('工具定義');
    expect(dialog).toHaveTextContent('對話訊息');
    expect(dialog).toHaveTextContent('工具執行紀錄');
    expect(dialog).toHaveTextContent('草稿與待送出佇列');
    expect(dialog).toHaveTextContent('KV 快取命中：2,000 (50%)');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Context 概況' })).not.toBeInTheDocument();
  });

  it('auto-continues on finish_reason length and reasoning-only replies', async () => {
    const sseEvents = (...events: unknown[]) =>
      new Response(
        `${events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n')}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    let callIdx = 0;
    const fetchMock = vi.fn(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return sseEvents(
          { choices: [{ delta: { reasoning_content: '先思考一下' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        );
      }
      if (callIdx === 2) {
        return sseEvents(
          { choices: [{ delta: { content: '上半段內容' } }] },
          { choices: [{ delta: {}, finish_reason: 'length' }] },
        );
      }
      return sseEvents(
        { choices: [{ delta: { content: '接續下半段' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAgent();

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '請分析並完成' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(await screen.findByText(/上半段內容/)).toBeInTheDocument();
    expect(await screen.findByText(/接續下半段/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '繼續執行' })).not.toBeInTheDocument();
  });

  it('shows continue banner after exhausting length auto-continue and strips stopReason on save', async () => {
    const sseEvents = (...events: unknown[]) =>
      new Response(
        `${events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n')}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    let callIdx = 0;
    const fetchMock = vi.fn(async () => {
      callIdx += 1;
      if (callIdx <= 3) {
        return sseEvents(
          { choices: [{ delta: { content: `片段${callIdx}` } }] },
          { choices: [{ delta: {}, finish_reason: 'length' }] },
        );
      }
      return sseEvents(
        { choices: [{ delta: { content: '最終完成' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAgent();

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '寫很長' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    // 首次 + 最多 2 次自動接續 = 3 次請求
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const continueBtn = await screen.findByRole('button', { name: '繼續執行' });
    expect(screen.getByText('模型回覆因長度上限中斷，可點擊接續完成')).toBeInTheDocument();

    // 暫態 stopReason 不得寫入 chat_save_messages
    const saveCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === 'chat_save_messages');
    const lastSavedMessages = (saveCalls[saveCalls.length - 1]?.[1] as { messages: Array<Record<string, unknown>> }).messages;
    expect(lastSavedMessages[lastSavedMessages.length - 1].stopReason).toBeUndefined();

    // 點擊「繼續執行」送出接續指令
    fireEvent.click(continueBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(await screen.findByText('最終完成')).toBeInTheDocument();
  });

  it('allows coding agent to exceed the old 30-round tool limit', async () => {
    const sseEvents = (...events: unknown[]) =>
      new Response(
        `${events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n')}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    let callIdx = 0;
    const fetchMock = vi.fn(async () => {
      callIdx += 1;
      if (callIdx <= 32) {
        return sseEvents(
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `c-${callIdx}`,
                      function: {
                        name: 'code_read_file',
                        arguments: JSON.stringify({ path: 'src/app.ts', start_line: callIdx, end_line: callIdx }),
                      },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        );
      }
      return sseEvents(
        { choices: [{ delta: { content: '32 輪工具完成' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAgent();

    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '連續探索' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(33), { timeout: 10000 });
    expect(await screen.findByText('32 輪工具完成')).toBeInTheDocument();
  });

  it('exposes generate_image in coding chat according to mode, config, and wake settings', async () => {
    const sentBodies: Array<{
      tools?: Array<{ function: { name: string; parameters: { properties: Record<string, unknown> } } }>;
      messages: Array<{ role: string; content: string }>;
    }> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return sseResponse('ok');
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAgent();
    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '生成一隻兔子圖示' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const buildGenTool = sentBodies[0].tools?.find((t) => t.function.name === 'generate_image');
    expect(buildGenTool).toBeDefined();
    expect(buildGenTool?.function.parameters.properties.save_path).toBeDefined();
    expect(sentBodies[0].messages.find((m) => m.role === 'system')?.content).toContain('generate_image');

    // 切換到 Plan 模式，保留 generate_image 但移除 save_path
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    fireEvent.change(textarea, { target: { value: '先生成草圖' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const planGenTool = sentBodies[1].tools?.find((t) => t.function.name === 'generate_image');
    expect(planGenTool).toBeDefined();
    expect(planGenTool?.function.parameters.properties.save_path).toBeUndefined();

    // 停用 builtin_image_gen 時移除工具
    useStudioStore.setState({
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: false, builtin_image_gen: false },
    });
    fireEvent.change(textarea, { target: { value: '不帶生圖工具' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(sentBodies[2].tools?.some((t) => t.function.name === 'generate_image')).toBe(false);

    // 重新啟用但生圖引擎停止且關閉按需喚醒時也移除工具
    useStudioStore.setState({
      config: { ...INITIAL_CONFIG, sidecar_on_demand_wake: false },
      engines: enginesWith({}),
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: false, builtin_image_gen: true },
    });
    fireEvent.change(textarea, { target: { value: '引擎停止且不喚醒' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(sentBodies[3].tools?.some((t) => t.function.name === 'generate_image')).toBe(false);
  });

  it('requires write approval for generate_image with save_path and executes code_write_image after approval', async () => {
    useStudioStore.setState({
      engines: enginesWith({ image: { state: 'running' } }),
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        builtin_code_tools: true,
        builtin_image_gen: true,
        auto_approve_builtin: true,
        auto_approve_code_write: false,
      },
    });

    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'code_write_image') {
        return {
          path: 'assets/rabbit.png',
          name: 'rabbit.png',
          mime: 'image/png',
          bytesWritten: 3,
          created: true,
        };
      }
      return baseImpl(cmd, args);
    });

    const sseEvents = (...events: unknown[]) =>
      new Response(
        `${events.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n')}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    let chatCall = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/images/generations')) {
        return new Response(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }), { status: 200 });
      }
      chatCall += 1;
      if (chatCall === 1) {
        return sseEvents(
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'img_1',
                      type: 'function',
                      function: {
                        name: 'generate_image',
                        arguments: JSON.stringify({
                          prompt: 'white rabbit icon',
                          size: '512x512',
                          save_path: 'assets/rabbit.png',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        );
      }
      return sseResponse('已生成並存入工作區');
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAgent();
    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '請生成兔子圖示存到 assets/rabbit.png' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));

    const approveBtn = await screen.findByRole('button', { name: '允許執行' });
    expect(screen.getByRole('dialog')).toHaveTextContent('generate_image');
    expect(invokeMock).not.toHaveBeenCalledWith('code_write_image', expect.anything());

    fireEvent.click(approveBtn);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('code_write_image', {
        workspaceRoot: 'D:\\\\Code\\\\Demo',
        path: 'assets/rabbit.png',
        base64Data: 'QUJD',
      }),
    );
    expect(await screen.findByText('已生成並存入工作區')).toBeInTheDocument();
  });

  it('auto-scrolls messages container to bottom on stream and respects user scroll-up', async () => {
    let emitChunk!: (text: string) => void;
    let closeStream!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        emitChunk = (text: string) => {
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
          );
        };
        closeStream = () => {
          controller.enqueue(enc.encode('data: [DONE]\n\n'));
          controller.close();
        };
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    const baseImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'chat_get_session') {
        return {
          id: 'code-scroll-s1',
          title: '捲動測試',
          systemPrompt: '',
          modelName: '',
          pinned: false,
          sessionKind: 'code',
          repoId: null,
          createdAt: 1,
          updatedAt: 2,
          messages: [{ id: 'm1', role: 'assistant', content: '載入舊訊息', timestamp: 1 }],
        };
      }
      return baseImpl(cmd, args);
    });

    renderAgent({ requestedSessionId: 'code-scroll-s1' });
    await screen.findByText('載入舊訊息');

    const container = document.querySelector('.code-agent-messages') as HTMLDivElement;
    expect(container).not.toBeNull();
    let scrollHeightVal = 1200;
    let scrollTopVal = 0;
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeightVal,
    });
    Object.defineProperty(container, 'clientHeight', {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTopVal,
      set: (v: number) => {
        scrollTopVal = v;
      },
    });

    // 停在底部時送出並串流更新，應自動捲到最新 scrollHeight
    const textarea = screen.getByPlaceholderText(/描述要修改的功能/);
    fireEvent.change(textarea, { target: { value: '測試捲動' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await waitFor(() => expect(scrollTopVal).toBe(1200));

    scrollHeightVal = 1600;
    emitChunk('第一段串流內容');
    await screen.findByText('第一段串流內容');
    await waitFor(() => expect(scrollTopVal).toBe(1600));

    // 使用者往上捲動超過 80px 後，串流新內容不應搶走捲軸
    scrollTopVal = 200;
    fireEvent.scroll(container);
    scrollHeightVal = 2000;
    emitChunk('第二段串流內容');
    await screen.findByText(/第二段串流內容/);
    expect(scrollTopVal).toBe(200);

    // 結束後使用者滑回底部再送新訊息，恢復貼底
    scrollTopVal = 1580;
    fireEvent.scroll(container);
    closeStream();
    await waitFor(() => expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument());

    scrollHeightVal = 2400;
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse('最新回覆')));
    fireEvent.change(textarea, { target: { value: '再問一題' } });
    fireEvent.click(screen.getByRole('button', { name: '送出' }));
    await screen.findByText('最新回覆');
    await waitFor(() => expect(scrollTopVal).toBe(2400));
  });
});
