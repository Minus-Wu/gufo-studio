import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_STATUS } from '../../store/useStudioStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import {
  LoreCategory,
  Project,
  ServerStatus,
  WritingChapter,
  WritingLoreEntry,
  WritingSharedLoreEntry,
  WritingWorkDetail,
  WritingWorkFormat,
} from '../../types';
import { ToastProvider } from '../ToastProvider';
import { hasEnvironmentWork } from '../../utils/environmentWork';
import { WritingView } from '../WritingView';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const projectA: Project = {
  id: 'p1',
  name: '小說專案',
  instructions: '',
  incognitoDefault: false,
  createdAt: 1,
  updatedAt: 1,
};

const projectB: Project = {
  id: 'p2',
  name: '備用專案',
  instructions: '',
  incognitoDefault: false,
  createdAt: 2,
  updatedAt: 2,
};

function makeSeedDetail(): WritingWorkDetail {
  return {
    work: {
      id: 'w1',
      projectId: 'p1',
      title: '霧都手札',
      kind: 'book',
      format: 'prose',
      summary: '蒸氣龐克懸疑小說',
      stylePrompt: '冷冽簡潔，注重感官細節。',
      tags: ['懸疑'],
      status: 'draft',
      pinned: false,
      chapterCount: 2,
      loreCount: 1,
      totalWords: 12,
      totalChars: 12,
      preview: '蒸氣龐克懸疑小說',
      createdAt: 100,
      updatedAt: 200,
    },
    chapters: [
      {
        id: 'c1',
        workId: 'w1',
        title: '第一章 港霧',
        content: '霧氣籠罩港口。',
        synopsis: '開場',
        status: 'draft',
        seq: 0,
        createdAt: 100,
        updatedAt: 200,
      },
      {
        id: 'c2',
        workId: 'w1',
        title: '第二章 鐘塔',
        content: '鐘聲響起。',
        synopsis: '轉折',
        status: 'revising',
        seq: 1,
        createdAt: 110,
        updatedAt: 210,
      },
    ],
    lore: [
      {
        id: 'l1',
        workId: 'w1',
        category: 'character',
        title: '林硯',
        aliases: '偵探',
        content: '擅長密碼學。',
        seq: 0,
        createdAt: 100,
        updatedAt: 200,
      },
    ],
  };
}

const runningStatus: ServerStatus = {
  ...INITIAL_STATUS,
  state: 'running',
  served_model_name: 'flash-next',
  endpoint: 'http://127.0.0.1:12223/v1',
};

function makeSseResponse(
  chunks: string[],
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const text of chunks) {
        const line = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
        controller.enqueue(encoder.encode(line));
      }
      if (toolCalls && toolCalls.length > 0) {
        toolCalls.forEach((tc, index) => {
          const line = `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index,
                      id: tc.id,
                      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                    },
                  ],
                },
              },
            ],
          })}\n\n`;
          controller.enqueue(encoder.encode(line));
        });
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

const renderWriting = (props: React.ComponentProps<typeof WritingView> = {}) =>
  render(
    <ToastProvider>
      <WritingView projectId="p1" status={runningStatus} {...props} />
    </ToastProvider>,
  );

/** 扣除唯讀的共用設定集查詢後，實際呼叫過的指令。 */
const calledCommands = () =>
  invokeMock.mock.calls.map((c) => c[0] as string).filter((c) => c !== 'writing_list_shared_lore');

const caoCao: WritingSharedLoreEntry = {
  id: 's1',
  projectId: 'p1',
  category: 'character',
  title: '曹操',
  aliases: '孟德',
  content: '魏王，多疑。',
  seq: 0,
  createdAt: 100,
  updatedAt: 200,
};

describe('WritingView', () => {
  let db: Map<string, WritingWorkDetail>;
  let sharedDb: WritingSharedLoreEntry[];
  let seq: number;

  beforeEach(() => {
    seq = 10;
    db = new Map([['w1', makeSeedDetail()]]);
    sharedDb = [];
    invokeMock.mockReset();
    useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
    useWorkspaceStore.setState({ projects: [projectA, projectB], activeProjectId: 'p1' });

    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      switch (cmd) {
        case 'writing_list_works': {
          const pid = (args.projectId as string | null) ?? null;
          return [...db.values()]
            .filter((d) => d.work.projectId === pid)
            .map((d) => d.work);
        }
        case 'writing_get_work': {
          const found = db.get(args.workId as string);
          if (!found) throw new Error('not found');
          return structuredClone(found);
        }
        case 'writing_create_work': {
          const input = args.input as {
            projectId: string | null;
            title: string;
            kind: 'book' | 'article';
            format: WritingWorkFormat;
            summary: string;
            tags: string[];
            status: 'draft' | 'revising' | 'completed';
          };
          const id = `w-${seq++}`;
          const chap: WritingChapter = {
            id: `c-${seq++}`,
            workId: id,
            title: input.kind === 'book' ? '第一章' : '正文',
            content: '',
            synopsis: '',
            status: input.status,
            seq: 0,
            createdAt: 300,
            updatedAt: 300,
          };
          const detail: WritingWorkDetail = {
            work: {
              id,
              projectId: input.projectId,
              title: input.title,
              kind: input.kind,
              format: input.format,
              summary: input.summary,
              tags: input.tags,
              status: input.status,
              pinned: false,
              chapterCount: 1,
              loreCount: 0,
              totalWords: 0,
              totalChars: 0,
              preview: input.summary,
              createdAt: 300,
              updatedAt: 300,
            },
            chapters: [chap],
            lore: [],
          };
          db.set(id, detail);
          return structuredClone(detail);
        }
        case 'writing_save_full_work': {
          const input = args.input as {
            projectId: string | null;
            title: string;
            kind: 'book' | 'article';
            format: WritingWorkFormat;
            summary: string;
            tags: string[];
            status: 'draft' | 'revising' | 'completed';
            pinned: boolean;
            chapters: Array<{ title: string; content: string; synopsis: string; status: 'draft' }>;
            lore: Array<{ category: LoreCategory; title: string; aliases: string; content: string }>;
          };
          const id = `w-${seq++}`;
          const detail: WritingWorkDetail = {
            work: {
              id,
              projectId: input.projectId,
              title: input.title,
              kind: input.kind,
              format: input.format,
              summary: input.summary,
              tags: input.tags,
              status: input.status,
              pinned: input.pinned,
              chapterCount: input.chapters.length,
              loreCount: input.lore.length,
              totalWords: 10,
              totalChars: 10,
              preview: input.summary,
              createdAt: 400,
              updatedAt: 400,
            },
            chapters: input.chapters.map((c, idx) => ({
              id: `c-${seq++}`,
              workId: id,
              ...c,
              seq: idx,
              createdAt: 400,
              updatedAt: 400,
            })),
            lore: input.lore.map((l, idx) => ({
              id: `l-${seq++}`,
              workId: id,
              ...l,
              seq: idx,
              createdAt: 400,
              updatedAt: 400,
            })),
          };
          db.set(id, detail);
          return structuredClone(detail);
        }
        case 'writing_update_work': {
          const id = args.workId as string;
          const patch = args.input as Partial<WritingWorkDetail['work']>;
          const d = db.get(id)!;
          d.work = { ...d.work, ...patch, updatedAt: 500 };
          return structuredClone(d.work);
        }
        case 'writing_move_work': {
          const d = db.get(args.workId as string)!;
          d.work.projectId = (args.projectId as string | null) ?? null;
          return undefined;
        }
        case 'writing_delete_work': {
          db.delete(args.workId as string);
          return undefined;
        }
        case 'writing_create_chapter': {
          const input = args.input as {
            workId: string;
            title: string;
            content: string;
            synopsis: string;
            status: 'draft';
          };
          const d = db.get(input.workId)!;
          const chap: WritingChapter = {
            id: `c-${seq++}`,
            ...input,
            seq: d.chapters.length,
            createdAt: 500,
            updatedAt: 500,
          };
          d.chapters.push(chap);
          d.work.chapterCount = d.chapters.length;
          return structuredClone(chap);
        }
        case 'writing_update_chapter': {
          const id = args.chapterId as string;
          const patch = args.input as Partial<WritingChapter>;
          for (const d of db.values()) {
            const ch = d.chapters.find((c) => c.id === id);
            if (ch) {
              Object.assign(ch, patch, { updatedAt: 600 });
              return structuredClone(ch);
            }
          }
          throw new Error('chapter not found');
        }
        case 'writing_reorder_chapters': {
          const d = db.get(args.workId as string)!;
          const ids = args.chapterIds as string[];
          d.chapters = ids.map((id, idx) => ({
            ...d.chapters.find((c) => c.id === id)!,
            seq: idx,
          }));
          return structuredClone(d.chapters);
        }
        case 'writing_delete_chapter': {
          const id = args.chapterId as string;
          for (const d of db.values()) {
            d.chapters = d.chapters.filter((c) => c.id !== id);
            d.work.chapterCount = d.chapters.length;
          }
          return undefined;
        }
        case 'writing_create_lore': {
          const input = args.input as {
            workId: string;
            category: LoreCategory;
            title: string;
            aliases: string;
            content: string;
          };
          const d = db.get(input.workId)!;
          const entry: WritingLoreEntry = {
            id: `l-${seq++}`,
            ...input,
            seq: d.lore.length,
            createdAt: 500,
            updatedAt: 500,
          };
          d.lore.push(entry);
          return structuredClone(entry);
        }
        case 'writing_update_lore': {
          const id = args.loreId as string;
          const patch = args.input as Partial<WritingLoreEntry>;
          for (const d of db.values()) {
            const entry = d.lore.find((l) => l.id === id);
            if (entry) {
              Object.assign(entry, patch, { updatedAt: 600 });
              return structuredClone(entry);
            }
          }
          throw new Error('lore not found');
        }
        case 'writing_delete_lore': {
          const id = args.loreId as string;
          for (const d of db.values()) {
            d.lore = d.lore.filter((l) => l.id !== id);
          }
          return undefined;
        }
        case 'writing_list_shared_lore': {
          const projectId = (args.projectId as string | null) ?? null;
          return structuredClone(sharedDb.filter((l) => l.projectId === projectId));
        }
        case 'writing_create_shared_lore': {
          const input = args.input as Omit<
            WritingSharedLoreEntry,
            'id' | 'seq' | 'createdAt' | 'updatedAt'
          >;
          const entry = { id: `s-${seq++}`, ...input, seq: 0, createdAt: 500, updatedAt: 500 };
          sharedDb.push(entry);
          return structuredClone(entry);
        }
        case 'writing_update_shared_lore': {
          const entry = sharedDb.find((l) => l.id === args.loreId);
          if (!entry) throw new Error('shared lore not found');
          Object.assign(entry, args.input, { updatedAt: 600 });
          return structuredClone(entry);
        }
        case 'writing_delete_shared_lore': {
          sharedDb.splice(sharedDb.findIndex((l) => l.id === args.loreId), 1);
          return undefined;
        }
        case 'writing_share_lore': {
          for (const d of db.values()) {
            const own = d.lore.find((l) => l.id === args.loreId);
            if (!own) continue;
            if (sharedDb.some((l) => l.projectId === d.work.projectId && l.title === own.title)) {
              throw new Error('共用設定集已有同名的設定卡');
            }
            d.lore = d.lore.filter((l) => l.id !== own.id);
            const { workId: _workId, ...card } = own;
            const entry = { ...card, id: `s-${seq++}`, projectId: d.work.projectId };
            sharedDb.push(entry);
            return structuredClone(entry);
          }
          throw new Error('lore not found');
        }
        case 'writing_search': {
          return [
            {
              workId: 'w1',
              workTitle: '霧都手札',
              workKind: 'book',
              targetKind: 'lore',
              targetId: 'l1',
              targetTitle: '林硯',
              loreCategory: 'character',
              snippet: '擅長密碼學。',
              updatedAt: 200,
            },
          ];
        }
        case 'writing_pick_import_files': {
          return [
            {
              filename: 'imported.md',
              stem: '匯入長篇',
              content: '# 序章\n序章內容\n# 正章\n正章內容',
            },
          ];
        }
        case 'writing_export_file': {
          return 'D:\\exports\\霧都手札.md';
        }
        default:
          return undefined;
      }
    });
  });

  it('載入作品、編輯章節並在切換章節前 flush 草稿避免覆寫錯誤目標', async () => {
    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));

    const editor = await screen.findByRole('textbox', { name: /開始撰寫內容/ });
    expect(editor).toHaveValue('霧氣籠罩港口。');

    fireEvent.change(editor, { target: { value: '霧氣籠罩整座港灣 **燈火微亮**。' } });
    // 切換到並排預覽模式可看見粗體渲染
    fireEvent.click(screen.getByRole('button', { name: '並排' }));
    expect(screen.getByText('燈火微亮').tagName).toBe('STRONG');

    // 切換至章節分頁並點第二章，應先 flush 第一章內容到 c1
    fireEvent.click(screen.getByRole('tab', { name: '章節' }));
    fireEvent.click(screen.getByText('第二章 鐘塔'));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_update_chapter',
        expect.objectContaining({
          chapterId: 'c1',
          input: expect.objectContaining({ content: '霧氣籠罩整座港灣 **燈火微亮**。' }),
        }),
      );
    });
    expect(await screen.findByRole('textbox', { name: /開始撰寫內容/ })).toHaveValue('鐘聲響起。');
  });

  it('支援新增與排序章節、設定集 CRUD 與全文搜尋跳轉', async () => {
    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));
    await screen.findByRole('textbox', { name: /開始撰寫內容/ });

    // 章節排序：將第二章上移
    fireEvent.click(screen.getByRole('tab', { name: '章節' }));
    const moveUpButtons = screen.getAllByRole('button', { name: '上移章節' });
    fireEvent.click(moveUpButtons[1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('writing_reorder_chapters', {
        workId: 'w1',
        chapterIds: ['c2', 'c1'],
      });
    });

    // 全文搜尋並點擊命中設定集卡片
    fireEvent.click(screen.getByRole('tab', { name: '搜尋' }));
    const searchInput = screen.getByRole('textbox', { name: /跨作品、章節與設定集全文搜尋/ });
    fireEvent.change(searchInput, { target: { value: '密碼' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    const hitBtn = await screen.findByText('擅長密碼學。');
    fireEvent.click(hitBtn);
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: /名稱（例如：角色姓名/ })).toHaveValue('林硯');
    });
    fireEvent.click(screen.getByRole('button', { name: '返回章節' }));
    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: /章節標題/ })).toBeInTheDocument();
    });
  });

  it('支援匯入多章節 Markdown 與匯出整本作品（含設定集）', async () => {
    renderWriting();
    await screen.findByText('霧都手札');

    // 匯入
    const importBtns = screen.getAllByRole('button', { name: '匯入' });
    fireEvent.click(importBtns[0]);
    const dialog = await screen.findByRole('dialog', { name: '匯入文本檔案' });
    expect(within(dialog).getByText('imported.md')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /開始匯入/ }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_save_full_work',
        expect.objectContaining({
          input: expect.objectContaining({
            projectId: 'p1',
            title: '匯入長篇',
            kind: 'book',
            chapters: [
              expect.objectContaining({ title: '序章', content: '序章內容' }),
              expect.objectContaining({ title: '正章', content: '正章內容' }),
            ],
          }),
        }),
      );
    });

    // 切回霧都手札並匯出
    fireEvent.click(screen.getByRole('tab', { name: '作品' }));
    fireEvent.click(screen.getByText('霧都手札'));
    fireEvent.click(await screen.findByRole('button', { name: '匯出' }));
    const exportDialog = await screen.findByRole('dialog', { name: '匯出文本創作' });
    fireEvent.click(within(exportDialog).getByRole('button', { name: /選擇儲存位置並匯出/ }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_export_file',
        expect.objectContaining({
          suggestedName: '霧都手札',
          format: 'md',
          content: expect.stringContaining('## 設定集附錄'),
        }),
      );
    });
  });

  it('支援跨專案搬移與刪除作品', async () => {
    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));
    await screen.findByRole('textbox', { name: /開始撰寫內容/ });

    // 搬移到備用專案
    fireEvent.click(screen.getByRole('button', { name: '移到其他專案' }));
    const moveDialog = await screen.findByRole('dialog', { name: '移到其他專案' });
    fireEvent.click(within(moveDialog).getByRole('button', { name: '備用專案' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('writing_move_work', {
        workId: 'w1',
        projectId: 'p2',
        fromProjectKey: 'p1',
      });
    });

    // 模擬建立後刪除
    fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
    const createDialog = await screen.findByRole('dialog', { name: '新增作品' });
    fireEvent.change(within(createDialog).getByLabelText('作品標題'), {
      target: { value: '臨時作品' },
    });
    fireEvent.click(within(createDialog).getByRole('button', { name: '建立作品' }));
    await waitFor(() => expect(screen.getAllByText('臨時作品').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: '刪除作品' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '確認刪除作品' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '刪除作品' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_delete_work',
        expect.objectContaining({ workId: expect.any(String) }),
      );
    });
  });

  it('無痕模式不自動寫入資料庫，直到使用者明確保存到專案', async () => {
    renderWriting({ incognito: true });
    expect(screen.getByText(/無痕模式：內容僅留在記憶體/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
    const dialog = await screen.findByRole('dialog', { name: '新增作品' });
    fireEvent.change(within(dialog).getByLabelText('作品標題'), {
      target: { value: '秘密草稿' },
    });
    fireEvent.click(within(dialog).getByRole('radio', { name: /影視劇本/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));

    const editor = await screen.findByRole('textbox', { name: /開始撰寫內容/ });
    await act(async () => {
      fireEvent.change(editor, { target: { value: '這段不會自動存進硬碟。' } });
    });

    expect(useWorkspaceStore.getState().incognitoHasContent).toBe(true);
    expect(calledCommands()).toEqual([]);

    // 使用者明確點擊「保存」
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const saveDialog = await screen.findByRole('dialog', { name: '選擇保存位置' });
    fireEvent.click(within(saveDialog).getByRole('button', { name: '小說專案' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_save_full_work',
        expect.objectContaining({
          input: expect.objectContaining({
            projectId: 'p1',
            title: '秘密草稿',
            format: 'screenplay',
            chapters: [expect.objectContaining({ content: '這段不會自動存進硬碟。' })],
          }),
        }),
      );
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('可透過頂欄與側欄「編輯作品」調整名稱與 AI 寫作風格，且語言引擎未啟動時顯示啟動按鈕', async () => {
    renderWriting({ status: { ...INITIAL_STATUS, state: 'stopped' } });
    fireEvent.click(await screen.findByText('霧都手札'));

    // 語言引擎未啟動提示（編輯器內嵌列與右側協作面板皆會提示）
    expect((await screen.findAllByRole('button', { name: '啟動語言引擎' })).length).toBeGreaterThan(0);

    // 從頂欄「編輯作品」調整名稱與 AI 寫作風格
    fireEvent.click(screen.getByRole('button', { name: '編輯作品' }));
    const dialog = await screen.findByRole('dialog', { name: '編輯作品' });
    fireEvent.change(within(dialog).getByLabelText('作品標題'), {
      target: { value: '霧都手札・終章版' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '輕小說對話' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存設定' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_update_work',
        expect.objectContaining({
          workId: 'w1',
          input: expect.objectContaining({
            title: '霧都手札・終章版',
            stylePrompt: expect.stringContaining('角色對話'),
          }),
        }),
      );
    });
    expect(screen.getAllByText('霧都手札・終章版').length).toBeGreaterThan(0);

    // 也可以直接從側欄的編輯按鈕開啟
    fireEvent.click(screen.getByRole('button', { name: '編輯作品「霧都手札・終章版」' }));
    expect(await screen.findByRole('dialog', { name: '編輯作品' })).toBeInTheDocument();
  });

  it('編輯器內嵌續寫預覽、選段潤飾 Diff 替換、大綱生成與撤銷套用', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      makeSseResponse(['遠處傳來低沉的', '汽笛聲。']),
    );
    const onSendToChat = vi.fn();

    renderWriting({ projectInstructions: '保持懸疑', onSendToChat });
    fireEvent.click(await screen.findByText('霧都手札'));

    // 1. 編輯器內嵌「續寫」
    fireEvent.click(await screen.findByRole('button', { name: '續寫' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(firstBody.messages[0].content).toContain('保持懸疑');
    expect(firstBody.messages[0].content).toContain('冷冽簡潔');
    expect(firstBody.messages[0].content).toContain('林硯');

    // 內嵌預覽卡 -> 接續寫入
    fireEvent.click(await screen.findByRole('button', { name: '接續寫入' }));
    const editor = screen.getByRole('textbox', { name: /開始撰寫內容/ }) as HTMLTextAreaElement;
    expect(editor.value).toContain('遠處傳來低沉的汽笛聲。');

    // 撤銷上次套用
    fireEvent.click(screen.getByRole('button', { name: '撤銷上次套用' }));
    expect(editor.value).toBe('霧氣籠罩港口。');

    // 2. 反白選取文字 -> 內嵌改寫列 -> 潤飾顯示 Diff 預覽 -> 套用替換
    editor.setSelectionRange(0, 4);
    fireEvent.select(editor);
    expect((await screen.findAllByText(/已選取 4 字/)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: '潤飾' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('霧氣籠罩', { selector: 'del' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '套用替換' }));
    expect(editor.value).toBe('遠處傳來低沉的汽笛聲。港口。');

    // 3. 大綱區內嵌「生成大綱」
    fireEvent.click(screen.getByRole('button', { name: /大綱 \/ 備註/ }));
    fireEvent.click(await screen.findByRole('button', { name: '生成大綱' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    fireEvent.click(await screen.findByRole('button', { name: '套用至大綱' }));
    const synInput = screen.getByLabelText(/大綱 \/ 備註/) as HTMLTextAreaElement;
    expect(synInput.value).toBe('遠處傳來低沉的汽笛聲。');

    // 4. 送到對話頁
    fireEvent.click(screen.getByRole('button', { name: /送到對話頁/ }));
    expect(onSendToChat).toHaveBeenCalledTimes(1);
    expect(onSendToChat.mock.calls[0][0].attachments[0].name).toContain('霧都手札');
  });

  it('建立遊戲劇本後，空白章節輸入指示與選段轉換都使用劇本指令', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      makeSseResponse(['### 場景 1｜潼關｜夜']),
    );
    const requestMessages = (index: number) => {
      const { messages } = JSON.parse(String(fetchSpy.mock.calls[index]?.[1]?.body)) as {
        messages: Array<{ role: string; content: string }>;
      };
      return { system: messages[0].content, user: messages[messages.length - 1].content };
    };

    renderWriting();
    await screen.findByText('霧都手札');
    fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
    const dialog = await screen.findByRole('dialog', { name: '新增作品' });
    fireEvent.change(within(dialog).getByLabelText('作品標題'), { target: { value: '馬超傳' } });

    // 風格預設依格式切換；切換格式不可改動已輸入的風格
    const style = within(dialog).getByLabelText('AI 寫作風格 / 創作指示');
    fireEvent.change(style, { target: { value: '第一人稱視角' } });
    expect(within(dialog).getByRole('button', { name: '小說敘事' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('radio', { name: /遊戲劇本/ }));
    expect(within(dialog).queryByRole('button', { name: '小說敘事' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '歷史正劇' })).toBeInTheDocument();
    expect(style).toHaveValue('第一人稱視角');

    fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('writing_create_work', {
        input: expect.objectContaining({ title: '馬超傳', format: 'game_script' }),
      });
    });
    expect(await screen.findByText('遊戲劇本')).toBeInTheDocument();

    // 空白章節：在輸入框按 Enter
    const compose = await screen.findByRole('textbox', { name: /告訴 AI 接下來要寫什麼/ });
    fireEvent.change(compose, { target: { value: '夜襲曹營' } });
    fireEvent.keyDown(compose, { key: 'Enter' });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(requestMessages(0).system).toContain('【正文格式：遊戲劇本】');
    const composePrompt = requestMessages(0).user;
    expect(composePrompt).toContain('遊戲劇本內容');
    expect(composePrompt).toContain('創作指示：夜襲曹營');
    fireEvent.click(await screen.findByRole('button', { name: '接續寫入' }));

    // 選取段落後可轉為劇本
    const editor = screen.getByRole('textbox', { name: /開始撰寫內容/ }) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '是父親回馬來救我。' } });
    editor.setSelectionRange(0, 9);
    fireEvent.select(editor);
    fireEvent.click(await screen.findByRole('button', { name: '轉為劇本' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const convertPrompt = requestMessages(1).user;
    expect(convertPrompt).toContain('完整轉換為遊戲劇本');
    expect(convertPrompt).toContain('是父親回馬來救我。');
  });

  it('既有作品改為劇本時提示逐段轉換，一般文稿不顯示轉換按鈕', async () => {
    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));
    const editor = (await screen.findByRole('textbox', {
      name: /開始撰寫內容/,
    })) as HTMLTextAreaElement;
    editor.setSelectionRange(0, 4);
    fireEvent.select(editor);
    expect(await screen.findByRole('button', { name: '潤飾' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '轉為劇本' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '編輯作品' }));
    const dialog = await screen.findByRole('dialog', { name: '編輯作品' });
    expect(within(dialog).getByRole('radio', { name: /一般文稿/ })).toBeChecked();
    expect(within(dialog).queryByText(/已寫好的內容不會自動改變/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('radio', { name: /遊戲劇本/ }));
    expect(within(dialog).getByText(/已寫好的內容不會自動改變/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存設定' }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('writing_update_work', {
        workId: 'w1',
        input: expect.objectContaining({ format: 'game_script', stylePrompt: '冷冽簡潔，注重感官細節。' }),
      });
    });
    expect(await screen.findByRole('button', { name: '轉為劇本' })).toBeInTheDocument();
  });

  it('作品表單與側欄支援 AI 發想簡介、規劃章節與抽取設定卡', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const userText = String(body.messages[body.messages.length - 1]?.content ?? '');
      if (userText.includes('作品簡介')) {
        return makeSseResponse(['港口大霧之下藏著不為人知的秘密。']);
      }
      if (userText.includes('propose_chapters')) {
        return makeSseResponse(
          ['已規劃新章節：'],
          [
            {
              id: 'tc_ch',
              name: 'propose_chapters',
              args: { chapters: [{ title: '第三章 暗潮', synopsis: '主角潛入舊倉庫' }] },
            },
          ],
        );
      }
      return makeSseResponse(
        ['已整理設定卡：'],
        [
          {
            id: 'tc_lore',
            name: 'propose_lore_entries',
            args: {
              entries: [
                { category: 'character', title: '林硯', aliases: '偵探', content: '掌握新的鐘塔線索。' },
                { category: 'location', title: '舊倉庫', aliases: '碼頭倉庫', content: '走私據點。' },
              ],
            },
          },
        ],
      );
    });

    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));

    // 作品彈窗 AI 發想簡介
    fireEvent.click(await screen.findByRole('button', { name: '編輯作品' }));
    const dialog = await screen.findByRole('dialog', { name: '編輯作品' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'AI 發想簡介' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    fireEvent.click(await within(dialog).findByRole('button', { name: '套用' }));
    expect(within(dialog).getByLabelText('作品簡介')).toHaveValue('港口大霧之下藏著不為人知的秘密。');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));

    // 側欄「章節」AI 規劃
    fireEvent.click(screen.getByRole('tab', { name: '章節' }));
    fireEvent.click(screen.getByRole('button', { name: 'AI 規劃' }));
    fireEvent.click(screen.getByRole('button', { name: '規劃' }));
    expect(await screen.findByDisplayValue('第三章 暗潮')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /加入選取/ }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_create_chapter',
        expect.objectContaining({
          input: expect.objectContaining({
            title: '第三章 暗潮',
            synopsis: '主角潛入舊倉庫',
          }),
        }),
      ),
    );

    // 側欄「設定集」AI 抽取／發想（既有同名顯示更新既有，新的顯示加入設定集）
    fireEvent.click(screen.getByRole('tab', { name: '設定集' }));
    fireEvent.click(screen.getByRole('button', { name: 'AI 抽取／發想' }));
    fireEvent.click(screen.getByRole('button', { name: '從本章抽取' }));
    expect(await screen.findByRole('button', { name: '更新既有' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '加入設定集' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '更新既有' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_update_lore',
        expect.objectContaining({
          loreId: 'l1',
          input: expect.objectContaining({ content: '掌握新的鐘塔線索。' }),
        }),
      ),
    );
  });

  it('右側 AI 協作面板移除整段插入按鈕，並支援互動選項卡、設定卡與修改卡', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () =>
      makeSseResponse(
        ['請選擇方向，我也準備了一張設定卡與段落修訂建議：'],
        [
          {
            id: 't1',
            name: 'offer_choices',
            args: {
              prompt: '第一章怎麼展開？',
              options: [
                { id: 'A', title: '方案 A', description: '由碼頭命案開場' },
                { id: 'B', title: '方案 B', description: '由鐘塔停擺開場' },
              ],
            },
          },
          {
            id: 't2',
            name: 'propose_lore_entries',
            args: {
              entries: [
                { category: 'world', title: '大霧禁令', aliases: '', content: '入夜後禁止登塔。' },
              ],
            },
          },
          {
            id: 't3',
            name: 'propose_chapter_edit',
            args: {
              mode: 'replace_passage',
              reason: '增強氛圍',
              original_text: '霧氣籠罩港口。',
              new_text: '灰白濃霧吞沒了整座港口。',
            },
          },
        ],
      ),
    ).mockImplementation(async () => makeSseResponse(['已依方案 A 繼續規劃。']));

    renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));

    fireEvent.click(await screen.findByRole('button', { name: '發想設定與角色' }));
    expect(await screen.findByText('方案 A')).toBeInTheDocument();
    expect(screen.getByText('大霧禁令')).toBeInTheDocument();

    // 不應再出現舊版整段插入按鈕
    expect(screen.queryByRole('button', { name: '接續插入' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取代整章' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '存為設定卡' })).not.toBeInTheDocument();

    // 點擊設定卡加入設定集
    fireEvent.click(screen.getByRole('button', { name: '加入設定集' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_create_lore',
        expect.objectContaining({
          input: expect.objectContaining({ title: '大霧禁令' }),
        }),
      ),
    );

    // 點擊修改卡套用段落修訂
    fireEvent.click(screen.getByRole('button', { name: '套用' }));
    const editor = screen.getByRole('textbox', { name: /開始撰寫內容/ }) as HTMLTextAreaElement;
    expect(editor.value).toBe('灰白濃霧吞沒了整座港口。');

    // 點擊互動選項卡會立刻送出後續請求
    fireEvent.click(screen.getByRole('button', { name: /方案 A/ }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const followBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
    expect(followBody.messages[followBody.messages.length - 1].content).toContain('方案 A');
  });

  it('無痕模式呼叫語言引擎時強制帶上 cache_prompt: false 且不寫入資料庫', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      makeSseResponse(['無痕續寫內容。']),
    );
    renderWriting({ incognito: true });

    fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
    const dialog = await screen.findByRole('dialog', { name: '新增作品' });
    fireEvent.change(within(dialog).getByLabelText('作品標題'), {
      target: { value: '機密小說' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));

    fireEvent.click(await screen.findByRole('button', { name: '續寫' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const reqBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(reqBody.cache_prompt).toBe(false);
    expect(calledCommands()).toEqual([]);
  });

  it('改完章節立刻離開時，送出尚未自動儲存的內容', async () => {
    const view = renderWriting();
    fireEvent.click(await screen.findByText('霧都手札'));
    const editor = await screen.findByRole('textbox', { name: /開始撰寫內容/ });
    fireEvent.change(editor, { target: { value: '離開前寫下的句子。' } });
    expect(hasEnvironmentWork()).toBe(true);
    expect(calledCommands()).not.toContain('writing_update_chapter');
    view.unmount();
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'writing_update_chapter',
        expect.objectContaining({
          chapterId: 'c1',
          input: expect.objectContaining({ content: '離開前寫下的句子。' }),
        }),
      ),
    );
  });

  it('無痕模式改完章節立刻離開時，不會寫入資料庫', async () => {
    const view = renderWriting({ incognito: true });
    fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
    const dialog = await screen.findByRole('dialog', { name: '新增作品' });
    fireEvent.change(within(dialog).getByLabelText('作品標題'), { target: { value: '秘密草稿' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));
    const editor = await screen.findByRole('textbox', { name: /開始撰寫內容/ });
    fireEvent.change(editor, { target: { value: '不可留下的內容。' } });
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(calledCommands()).toEqual([]);
  });

  describe('共用設定集', () => {
    const openShared = async () => {
      fireEvent.click(await screen.findByRole('tab', { name: '設定集' }));
      fireEvent.click(await screen.findByRole('button', { name: /^共用（/ }));
    };
    const contentBox = () => screen.findByRole('textbox', { name: /以 Markdown 記錄外觀/ });

    it('不開啟作品也能新增與編輯，切換卡片時只更新共用設定卡', async () => {
      sharedDb = [structuredClone(caoCao), { ...caoCao, id: 's9', projectId: 'p2', title: '別的專案' }];
      renderWriting();
      await openShared();
      expect(screen.queryByText('別的專案')).not.toBeInTheDocument();
      fireEvent.click(await screen.findByText('曹操'));
      expect(await screen.findByText(/「小說專案」中的所有作品都會使用新內容/)).toBeInTheDocument();
      fireEvent.change(await contentBox(), { target: { value: '魏王，唯才是舉。' } });

      // 自動儲存之前就新增另一張卡，前一張的修改要先送出
      fireEvent.click(screen.getByRole('button', { name: '新增設定卡' }));
      await waitFor(() => expect(sharedDb.filter((l) => l.projectId === 'p1')).toHaveLength(2));
      expect(sharedDb[0].content).toBe('魏王，唯才是舉。');
      expect(await contentBox()).toHaveValue('');
      expect(calledCommands()).not.toContain('writing_update_lore');

      // 刪除編輯中的卡片後關閉編輯器
      fireEvent.click(screen.getAllByRole('button', { name: '刪除設定卡' })[0]);
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '刪除設定卡' }));
      await waitFor(() => expect(sharedDb.some((l) => l.id === 's1')).toBe(false));
    });

    it('作品設定卡可移到共用設定集，也能複製回作品；同名時顯示錯誤且不變動', async () => {
      renderWriting();
      fireEvent.click(await screen.findByText('霧都手札'));
      fireEvent.click(await screen.findByRole('tab', { name: '設定集' }));
      fireEvent.click(await screen.findByText('林硯'));
      fireEvent.change(await contentBox(), { target: { value: '擅長密碼學與開鎖。' } });
      fireEvent.click(screen.getByRole('button', { name: '移到共用設定集' }));

      // 移動前先儲存，編輯器接著開啟移動後的卡片
      await waitFor(() => expect(sharedDb).toHaveLength(1));
      expect(sharedDb[0]).toMatchObject({ projectId: 'p1', content: '擅長密碼學與開鎖。' });
      expect(db.get('w1')!.lore).toHaveLength(0);
      expect(await screen.findByRole('button', { name: '本作品（0）' })).toBeInTheDocument();
      expect(await screen.findByText(/所有作品都會使用新內容/)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '共用（1）' }));
      fireEvent.click(screen.getByRole('button', { name: '複製到本作品' }));
      await waitFor(() => expect(db.get('w1')!.lore).toHaveLength(1));
      expect(db.get('w1')!.lore[0]).toMatchObject({ title: '林硯', content: '擅長密碼學與開鎖。' });

      fireEvent.click(await screen.findByRole('button', { name: '移到共用設定集' }));
      expect(await screen.findByText(/共用設定集已有同名的設定卡/)).toBeInTheDocument();
      expect(db.get('w1')!.lore).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: '共用（1）' }));
      expect(screen.getByText('本作品另有版本')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '複製到本作品' })).not.toBeInTheDocument();
    });

    it('AI 會收到共用設定，並可在脈絡設定中排除', async () => {
      sharedDb = [structuredClone(caoCao)];
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => makeSseResponse(['續寫。']));
      const systemOf = (index: number) =>
        String(JSON.parse(String(fetchSpy.mock.calls[index]?.[1]?.body)).messages[0].content);
      renderWriting();
      fireEvent.click(await screen.findByText('霧都手札'));
      fireEvent.click(await screen.findByRole('button', { name: '續寫' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      expect(systemOf(0)).toContain('- [角色] 曹操（別名：孟德）：魏王，多疑。');

      fireEvent.click(screen.getByRole('button', { name: /脈絡/ }));
      fireEvent.click(await screen.findByRole('checkbox', { name: '共用設定集（1 / 1）' }));
      fireEvent.click(screen.getByRole('button', { name: '續寫' }));
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      expect(systemOf(1)).not.toContain('曹操');
      expect(systemOf(1)).toContain('林硯');
    });

    it.each([
      ['只存到本作品', 1],
      ['更新共用設定', 0],
    ])('AI 提案與共用設定同名時先詢問：%s', async (choice, workCards) => {
      sharedDb = [structuredClone(caoCao)];
      db.get('w1')!.lore = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        makeSseResponse(
          ['已整理：'],
          [
            {
              id: 't1',
              name: 'propose_lore_entries',
              args: { entries: [{ category: 'character', title: '曹操', aliases: '', content: '新內容' }] },
            },
          ],
        ),
      );
      renderWriting();
      fireEvent.click(await screen.findByText('霧都手札'));
      fireEvent.click(await screen.findByRole('button', { name: '發想設定與角色' }));
      fireEvent.click(await screen.findByRole('button', { name: '加入設定集' }));
      const dialog = await screen.findByRole('dialog', { name: '共用設定集已有同名設定卡' });
      expect(sharedDb[0].content).toBe('魏王，多疑。');
      fireEvent.click(within(dialog).getByRole('button', { name: choice }));

      expect(await screen.findByRole('button', { name: '已套用' })).toBeInTheDocument();
      expect(db.get('w1')!.lore).toHaveLength(workCards);
      expect(sharedDb[0]).toMatchObject({
        content: workCards ? '魏王，多疑。' : '新內容',
        aliases: '孟德',
      });
    });

    it('無痕模式只能檢視，不會寫入共用設定集', async () => {
      sharedDb = [structuredClone(caoCao)];
      renderWriting({ incognito: true });
      await openShared();
      fireEvent.click(await screen.findByText('曹操'));
      const box = await contentBox();
      expect(box).toHaveAttribute('readonly');
      expect(screen.queryByRole('toolbar', { name: 'Markdown' })).not.toBeInTheDocument();
      fireEvent.change(box, { target: { value: '不應寫入' } });
      expect(screen.queryByRole('button', { name: '新增設定卡' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '刪除設定卡' })).not.toBeInTheDocument();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(calledCommands()).toEqual([]);
      expect(box).toHaveValue('魏王，多疑。');
    });

    it('無痕模式的 AI 提案與共用設定同名時，直接存到本作品且不寫入', async () => {
      sharedDb = [structuredClone(caoCao)];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        makeSseResponse(
          ['已整理：'],
          [
            {
              id: 't1',
              name: 'propose_lore_entries',
              args: { entries: [{ category: 'character', title: '曹操', aliases: '', content: '新內容' }] },
            },
          ],
        ),
      );
      renderWriting({ incognito: true });
      fireEvent.click(screen.getAllByRole('button', { name: '新增作品' })[0]);
      const dialog = await screen.findByRole('dialog', { name: '新增作品' });
      fireEvent.change(within(dialog).getByLabelText('作品標題'), { target: { value: '秘密草稿' } });
      fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));
      fireEvent.click(await screen.findByRole('button', { name: '發想設定與角色' }));
      fireEvent.click(await screen.findByRole('button', { name: '加入設定集' }));

      expect(await screen.findByRole('button', { name: '已套用' })).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: '設定集' }));
      expect(await screen.findByRole('button', { name: '本作品（1）' })).toBeInTheDocument();
      expect(sharedDb[0].content).toBe('魏王，多疑。');
      expect(calledCommands()).toEqual([]);
    });

    it('搜尋結果可直接開啟共用設定卡', async () => {
      sharedDb = [structuredClone(caoCao)];
      renderWriting({ incognito: true });
      fireEvent.click(await screen.findByRole('tab', { name: '搜尋' }));
      const input = screen.getByRole('textbox', { name: /跨作品、章節與設定集全文搜尋/ });
      await waitFor(() => {
        fireEvent.change(input, { target: { value: '孟德' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(screen.getByText('共用設定集')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByText('共用設定集'));
      expect(await contentBox()).toHaveValue('魏王，多疑。');
      expect(screen.getByRole('button', { name: '共用（1）' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('匯出時可另外附上共用設定集，搬移作品時提醒不會跟著移動', async () => {
      sharedDb = [structuredClone(caoCao)];
      renderWriting();
      fireEvent.click(await screen.findByText('霧都手札'));
      fireEvent.click(await screen.findByRole('button', { name: '匯出' }));
      fireEvent.click(await screen.findByRole('checkbox', { name: '附加共用設定集（共 1 筆）' }));
      const dialog = screen.getByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: '選擇儲存位置並匯出' }));
      await waitFor(() => expect(calledCommands()).toContain('writing_export_file'));
      const exported = invokeMock.mock.calls.find((c) => c[0] === 'writing_export_file')![1];
      expect(exported.content).toContain('#### 曹操');
      expect(exported.content).toContain('#### 林硯');

      fireEvent.click(screen.getByRole('button', { name: '移到其他專案' }));
      expect(await screen.findByText(/不會跟著作品移動或複製/)).toBeInTheDocument();
    });

    it('切換專案時送出尚未自動儲存的修改', async () => {
      sharedDb = [structuredClone(caoCao)];
      const view = renderWriting();
      await openShared();
      fireEvent.click(await screen.findByText('曹操'));
      fireEvent.change(await contentBox(), { target: { value: '離開前的修改' } });
      view.unmount();
      await waitFor(() => expect(sharedDb[0].content).toBe('離開前的修改'));
    });
  });
});
