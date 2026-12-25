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
  WritingWorkDetail,
} from '../../types';
import { ToastProvider } from '../ToastProvider';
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

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const text of chunks) {
        const line = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
        controller.enqueue(encoder.encode(line));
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

describe('WritingView', () => {
  let db: Map<string, WritingWorkDetail>;
  let seq: number;

  beforeEach(() => {
    seq = 10;
    db = new Map([['w1', makeSeedDetail()]]);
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
    fireEvent.click(within(dialog).getByRole('button', { name: '建立作品' }));

    const editor = await screen.findByRole('textbox', { name: /開始撰寫內容/ });
    await act(async () => {
      fireEvent.change(editor, { target: { value: '這段不會自動存進硬碟。' } });
    });

    expect(useWorkspaceStore.getState().incognitoHasContent).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();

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
            chapters: [expect.objectContaining({ content: '這段不會自動存進硬碟。' })],
          }),
        }),
      );
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('可透過頂欄與側欄「編輯作品」調整名稱與 AI 寫作風格，且對話引擎未啟動時顯示啟動按鈕', async () => {
    renderWriting({ status: { ...INITIAL_STATUS, state: 'stopped' } });
    fireEvent.click(await screen.findByText('霧都手札'));

    // 對話引擎未啟動提示
    expect(await screen.findByRole('button', { name: '啟動對話引擎' })).toBeInTheDocument();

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

  it('AI 助理串流續寫、反白選段潤飾取代、撤銷套用與無痕禁用 prompt cache', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      makeSseResponse(['遠處傳來低沉的', '汽笛聲。']),
    );
    const onSendToChat = vi.fn();

    renderWriting({ projectInstructions: '保持懸疑', onSendToChat });
    fireEvent.click(await screen.findByText('霧都手札'));

    // 1. 點擊「續寫」
    fireEvent.click(await screen.findByRole('button', { name: '續寫' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(firstBody.messages[0].content).toContain('保持懸疑');
    expect(firstBody.messages[0].content).toContain('冷冽簡潔');
    expect(firstBody.messages[0].content).toContain('林硯');

    // 接續插入
    fireEvent.click(await screen.findByRole('button', { name: '接續插入' }));
    const editor = screen.getByRole('textbox', { name: /開始撰寫內容/ }) as HTMLTextAreaElement;
    expect(editor.value).toContain('遠處傳來低沉的汽笛聲。');

    // 撤銷上次套用
    fireEvent.click(screen.getByRole('button', { name: '撤銷上次套用' }));
    expect(editor.value).toBe('霧氣籠罩港口。');

    // 2. 反白選取文字 -> 出現「潤飾」與「取代選取段落」
    editor.setSelectionRange(0, 4);
    fireEvent.select(editor);
    expect(await screen.findByText(/已選取 4 字/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '潤飾' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const replaceBtns = await screen.findAllByRole('button', { name: '取代選取段落' });
    fireEvent.click(replaceBtns[replaceBtns.length - 1]);
    expect(editor.value).toBe('遠處傳來低沉的汽笛聲。港口。');

    // 3. 送到對話頁
    fireEvent.click(screen.getByRole('button', { name: /送到對話頁/ }));
    expect(onSendToChat).toHaveBeenCalledTimes(1);
    expect(onSendToChat.mock.calls[0][0].attachments[0].name).toContain('霧都手札');
  });

  it('無痕模式呼叫對話引擎時強制帶上 cache_prompt: false', async () => {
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
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
