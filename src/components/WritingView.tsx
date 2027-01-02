import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  BookmarkPlus,
  BookOpen,
  Copy,
  Download,
  FileText,
  FolderInput,
  FolderPlus,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { INITIAL_STATUS, useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useEnvironmentWork } from '../utils/environmentWork';
import {
  LoreCategory,
  PendingCodeToChat,
  ServerReasoningEffort,
  ServerStatus,
  WritingChapter,
  WritingImportedFile,
  WritingLoreCard,
  WritingLoreEntry,
  WritingSearchHit,
  WritingSharedLoreEntry,
  WritingWorkDetail,
  WritingWorkSummary,
} from '../types';
import { useT } from '../utils/useI18n';
import {
  buildWritingSystemPrompt,
  DEFAULT_WRITING_AI_CONTEXT,
  normalizeLoreTitle,
  resolveWritingLlmSettings,
  WritingAiContextOptions,
  WritingChapterEditProposal,
  WritingChapterProposalItem,
  WritingLoreProposalItem,
  WritingWorkMetaProposal,
} from '../utils/writingAi';
import { useGenerationSafeguards } from '../utils/useGenerationSafeguards';
import { findPassageRange } from '../utils/writingDiff';
import { getWritingFormat, isScriptFormat } from '../utils/writingFormats';
import {
  buildIncognitoWorkSummary,
  parseMarkdownToChapters,
  searchIncognitoWorks,
  sumWorkStats,
  WRITING_STATUS_KEYS,
} from '../utils/writingHelpers';
import { useChoice, useConfirm, useToast } from './ToastProvider';
import { MoveToProjectModal } from './workspace/MoveToProjectModal';
import { ProjectMembersModal } from './workspace/ProjectMembersModal';
import { isSharedAcrossProjects, projectKey } from '../utils/projectMembers';
import { WorkspaceScope } from './workspace/workspaceTabs';
import { ExportWorkModal } from './writing/ExportWorkModal';
import { ImportWorkModal, WritingImportMode } from './writing/ImportWorkModal';
import { WorkFormModal, WorkFormValues } from './writing/WorkFormModal';
import { WritingAiPanel } from './writing/WritingAiPanel';
import {
  ChapterDraftValues,
  EditorSelectionState,
  InlineEditorApplyTarget,
  LoreDraftValues,
  WritingEditorPane,
  WritingSaveState,
  WritingViewMode,
} from './writing/WritingEditorPane';
import { LoreScope, WritingSidebar, WritingSidebarTab } from './writing/WritingSidebar';

const AUTO_SAVE_MS = 600;
const SEARCH_DEBOUNCE_MS = 250;

let incognitoSeq = 1;
const nextIncognitoId = (prefix: string) => `${prefix}-inc-${Date.now()}-${incognitoSeq++}`;

interface PendingChapterSave {
  kind: 'chapter';
  workId: string;
  targetId: string;
  values: ChapterDraftValues;
}

interface PendingSharedLoreSave {
  kind: 'shared_lore';
  targetId: string;
  values: LoreDraftValues;
}

interface PendingLoreSave {
  kind: 'lore';
  workId: string;
  targetId: string;
  values: LoreDraftValues;
}

interface PendingWorkTitleSave {
  kind: 'work_title';
  workId: string;
  title: string;
}

type PendingSave =
  | PendingChapterSave
  | PendingLoreSave
  | PendingSharedLoreSave
  | PendingWorkTitleSave;

interface UndoSnapshot {
  kind: 'chapter' | 'lore';
  targetId: string;
  chapterDraft?: ChapterDraftValues;
  loreDraft?: LoreDraftValues;
}

const EMPTY_SELECTION: EditorSelectionState = { start: 0, end: 0, text: '' };

function isSupportedDropFile(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt');
}

function fileStem(name: string): string {
  const stripped = name.replace(/\.[^.]+$/, '').trim();
  return stripped || '未命名文稿';
}

export interface WritingViewProps extends WorkspaceScope {
  status?: ServerStatus;
  projectInstructions?: string;
  modelFamily?: string;
  defaultThink?: 'off' | 'on' | 'auto';
  defaultReasoningEffort?: ServerReasoningEffort;
  defaultTemperature?: number;
  onSendToChat?: (payload: Omit<PendingCodeToChat, 'id'>) => void;
}

/** 文本創作管理工作台：搭配語言引擎將 AI 互動整合進編輯器、大綱、側欄與作品設定。 */
export const WritingView: React.FC<WritingViewProps> = ({
  projectId = null,
  incognito = false,
  status = INITIAL_STATUS,
  projectInstructions = '',
  modelFamily,
  defaultThink = 'off',
  defaultReasoningEffort = 'auto',
  defaultTemperature = 0,
  onSendToChat,
}) => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const choose = useChoice();
  const projects = useWorkspaceStore((s) => s.projects);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const openRequest = useWorkspaceStore((s) => s.openRequest);
  const setOpenRequest = useWorkspaceStore((s) => s.setOpenRequest);
  const notifyContentChanged = useWorkspaceStore((s) => s.notifyContentChanged);
  const markIncognitoContent = useWorkspaceStore((s) => s.markIncognitoContent);
  const hasProjects = projects.length > 0;
  const scopeName = projects.find((p) => p.id === projectId)?.name ?? t('workspace.general');

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<WritingSidebarTab>('works');
  const [viewMode, setViewMode] = useState<WritingViewMode>('edit');
  const [aiPanelOpen, setAiPanelOpen] = useState(true);
  const [contextOpts, setContextOpts] = useState<WritingAiContextOptions>(DEFAULT_WRITING_AI_CONTEXT);
  const [thinkOverride, setThinkOverride] = useState<boolean | null>(null);
  const [tempOverride, setTempOverride] = useState<number | null>(null);
  const [isStartingEngine, setIsStartingEngine] = useState(false);

  // 一般模式狀態
  const [works, setWorks] = useState<WritingWorkSummary[]>([]);
  const [loadingWorks, setLoadingWorks] = useState(!incognito);
  const [activeWorkDetail, setActiveWorkDetail] = useState<WritingWorkDetail | null>(null);
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);
  const [activeLoreId, setActiveLoreId] = useState<string | null>(null);
  const [selection, setSelection] = useState<EditorSelectionState>(EMPTY_SELECTION);
  const [undoSnapshot, setUndoSnapshot] = useState<UndoSnapshot | null>(null);

  // 共用設定集屬於專案，與目前開啟的作品分開保存；無痕模式只讀取，不可修改
  const [sharedLore, setSharedLore] = useState<WritingSharedLoreEntry[]>([]);
  const [loreScope, setLoreScope] = useState<LoreScope>('work');
  /** 每次寫入共用設定集就遞增，讓途中讀取到的舊清單作廢。 */
  const sharedLoreRevRef = useRef(0);

  // 無痕模式完整資料（僅保留於記憶體，絕不寫入資料庫）
  const incognitoWorksRef = useRef<WritingWorkDetail[]>([]);

  // 編輯草稿狀態
  const [chapterDraft, setChapterDraft] = useState<ChapterDraftValues | null>(null);
  const [loreDraft, setLoreDraft] = useState<LoreDraftValues | null>(null);
  const [saveState, setSaveState] = useState<WritingSaveState>(incognito ? 'incognito' : 'saved');
  const [saveError, setSaveError] = useState<string | null>(null);

  const pendingSaveRef = useRef<PendingSave | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  // 搜尋狀態
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<WritingSearchHit[]>([]);
  const [isSearching, setIsSearching] = useState(false);

  // 彈窗狀態（編輯目標可為目前作品或側欄指定的任意作品）
  const [workModal, setWorkModal] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; work: WritingWorkSummary }
    | null
  >(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [importFiles, setImportFiles] = useState<WritingImportedFile[] | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [manageProjectsOpen, setManageProjectsOpen] = useState(false);
  const [saveIncognitoOpen, setSaveIncognitoOpen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  // 環境關閉後無法再寫入，尚未存檔的修改要視為進行中的工作
  useEnvironmentWork(saveState === 'dirty' || saveState === 'saving');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(saveTimerRef.current);
      clearTimeout(searchTimerRef.current);
    };
  }, []);

  const syncIncognitoList = useCallback((nextWorks: WritingWorkDetail[]) => {
    incognitoWorksRef.current = nextWorks;
    const summaries = nextWorks
      .map(buildIncognitoWorkSummary)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    setWorks(summaries);
  }, []);

  const applyActiveDetail = useCallback(
    (
      detail: WritingWorkDetail | null,
      options?: { chapterId?: string | null; loreId?: string | null },
    ) => {
      setActiveWorkDetail(detail);
      setSelection(EMPTY_SELECTION);
      setUndoSnapshot(null);
      if (!detail) {
        setActiveChapterId(null);
        setActiveLoreId(null);
        setChapterDraft(null);
        setLoreDraft(null);
        setSaveState(incognito ? 'incognito' : 'saved');
        setSaveError(null);
        return;
      }

      const sorted = [...detail.chapters].sort((a, b) => a.seq - b.seq);
      const targetLore =
        options?.loreId != null ? detail.lore.find((l) => l.id === options.loreId) ?? null : null;
      const targetChap =
        options?.chapterId != null
          ? sorted.find((c) => c.id === options.chapterId) ?? sorted[0] ?? null
          : sorted[0] ?? null;

      setActiveLoreId(targetLore?.id ?? null);
      setActiveChapterId(targetChap?.id ?? null);
      setChapterDraft(
        targetChap
          ? {
              title: targetChap.title,
              content: targetChap.content,
              synopsis: targetChap.synopsis,
              status: targetChap.status,
            }
          : null,
      );
      setLoreDraft(
        targetLore
          ? {
              category: targetLore.category,
              title: targetLore.title,
              aliases: targetLore.aliases,
              content: targetLore.content,
            }
          : null,
      );
      setSaveState(incognito ? 'incognito' : 'saved');
      setSaveError(null);
    },
    [incognito],
  );

  const patchLocalWorkSummary = useCallback((detail: WritingWorkDetail) => {
    const summary = buildIncognitoWorkSummary(detail);
    setWorks((prev) => {
      const idx = prev.findIndex((w) => w.id === summary.id);
      const next =
        idx >= 0 ? prev.map((w) => (w.id === summary.id ? summary : w)) : [summary, ...prev];
      return next.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    });
  }, []);

  /** 立即送出暫存中的草稿（鎖定目標 ID，避免切換瞬間寫進錯誤章節）。 */
  const flushPendingSave = useCallback(async (): Promise<void> => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = undefined;
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;

    if (incognito) {
      // 無痕模式僅更新記憶體資料，絕不呼叫資料庫寫入指令
      if (pending.kind === 'shared_lore') return;
      const now = Date.now();
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== pending.workId) return d;
        if (pending.kind === 'work_title') {
          const clean = pending.title.trim() || d.work.title;
          const next = { ...d, work: { ...d.work, title: clean, updatedAt: now } };
          return { ...next, work: buildIncognitoWorkSummary(next) };
        }
        if (pending.kind === 'chapter') {
          const chapters = d.chapters.map((c) =>
            c.id === pending.targetId
              ? {
                  ...c,
                  title: pending.values.title.trim() || c.title,
                  content: pending.values.content,
                  synopsis: pending.values.synopsis,
                  status: pending.values.status,
                  updatedAt: now,
                }
              : c,
          );
          const next = { ...d, work: { ...d.work, updatedAt: now }, chapters };
          return { ...next, work: buildIncognitoWorkSummary(next) };
        }
        const lore = d.lore.map((l) =>
          l.id === pending.targetId
            ? {
                ...l,
                category: pending.values.category,
                title: pending.values.title.trim() || l.title,
                aliases: pending.values.aliases,
                content: pending.values.content,
                updatedAt: now,
              }
            : l,
        );
        const next = { ...d, work: { ...d.work, updatedAt: now }, lore };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const updatedCurrent = updatedWorks.find((d) => d.work.id === pending.workId);
      if (updatedCurrent && mountedRef.current) {
        setActiveWorkDetail((cur) => (cur?.work.id === pending.workId ? updatedCurrent : cur));
      }
      if (mountedRef.current) setSaveState('incognito');
      return;
    }

    if (mountedRef.current) setSaveState('saving');
    try {
      if (pending.kind === 'work_title') {
        const cleanTitle = pending.title.trim();
        if (cleanTitle) {
          const updated = await invoke<WritingWorkSummary>('writing_update_work', {
            workId: pending.workId,
            input: { title: cleanTitle },
          });
          if (!mountedRef.current) return;
          setWorks((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
          setActiveWorkDetail((cur) =>
            cur && cur.work.id === updated.id ? { ...cur, work: updated } : cur,
          );
        }
      } else if (pending.kind === 'chapter') {
        const cleanTitle = pending.values.title.trim();
        const saved = await invoke<WritingChapter>('writing_update_chapter', {
          chapterId: pending.targetId,
          input: {
            ...(cleanTitle ? { title: cleanTitle } : {}),
            content: pending.values.content,
            synopsis: pending.values.synopsis,
            status: pending.values.status,
          },
        });
        if (!mountedRef.current) return;
        setActiveWorkDetail((cur) => {
          if (!cur || cur.work.id !== pending.workId) return cur;
          const chapters = cur.chapters.map((c) => (c.id === saved.id ? saved : c));
          const next = {
            ...cur,
            work: { ...cur.work, updatedAt: saved.updatedAt },
            chapters,
          };
          const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
          patchLocalWorkSummary(summarized);
          return summarized;
        });
      } else if (pending.kind === 'shared_lore') {
        const cleanTitle = pending.values.title.trim();
        const saved = await invoke<WritingSharedLoreEntry>('writing_update_shared_lore', {
          loreId: pending.targetId,
          input: {
            category: pending.values.category,
            ...(cleanTitle ? { title: cleanTitle } : {}),
            aliases: pending.values.aliases,
            content: pending.values.content,
          },
        });
        if (!mountedRef.current) return;
        sharedLoreRevRef.current += 1;
        // 儲存期間若又有新的輸入，保留畫面上較新的內容
        const newer = pendingSaveRef.current as PendingSave | null;
        if (newer?.kind !== 'shared_lore' || newer.targetId !== saved.id) {
          setSharedLore((prev) => prev.map((l) => (l.id === saved.id ? saved : l)));
        }
      } else {
        const cleanTitle = pending.values.title.trim();
        const saved = await invoke<WritingLoreEntry>('writing_update_lore', {
          loreId: pending.targetId,
          input: {
            category: pending.values.category,
            ...(cleanTitle ? { title: cleanTitle } : {}),
            aliases: pending.values.aliases,
            content: pending.values.content,
          },
        });
        if (!mountedRef.current) return;
        setActiveWorkDetail((cur) => {
          if (!cur || cur.work.id !== pending.workId) return cur;
          const lore = cur.lore.map((l) => (l.id === saved.id ? saved : l));
          const next = {
            ...cur,
            work: { ...cur.work, updatedAt: saved.updatedAt },
            lore,
          };
          const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
          patchLocalWorkSummary(summarized);
          return summarized;
        });
      }
      if (mountedRef.current && !pendingSaveRef.current) {
        setSaveState('saved');
        setSaveError(null);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setSaveState('error');
        setSaveError(String(err));
      }
    }
  }, [incognito, patchLocalWorkSummary, syncIncognitoList]);

  const scheduleSave = useCallback(
    (next: PendingSave) => {
      pendingSaveRef.current = next;
      if (incognito) {
        markIncognitoContent();
        setSaveState('incognito');
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          void flushPendingSave();
        }, 150);
        return;
      }
      setSaveState('dirty');
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        void flushPendingSave();
      }, AUTO_SAVE_MS);
    },
    [flushPendingSave, incognito, markIncognitoContent],
  );

  // 切換專案會卸載工作台，尚未到自動儲存時間的修改要在此送出
  const flushOnUnmountRef = useRef(flushPendingSave);
  useEffect(() => {
    flushOnUnmountRef.current = flushPendingSave;
  }, [flushPendingSave]);
  useEffect(
    () => () => {
      if (pendingSaveRef.current) void flushOnUnmountRef.current();
    },
    [],
  );

  const loadWorkDetail = useCallback(
    async (
      workId: string,
      options?: { chapterId?: string | null; loreId?: string | null },
    ) => {
      if (incognito) {
        const found = incognitoWorksRef.current.find((w) => w.work.id === workId) ?? null;
        applyActiveDetail(found, options);
        return;
      }
      try {
        const detail = await invoke<WritingWorkDetail>('writing_get_work', { workId });
        if (mountedRef.current) {
          applyActiveDetail(detail, options);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          toast.error(t('writing.loadFailedToast', { error: String(err) }));
        }
      }
    },
    [applyActiveDetail, incognito, t, toast],
  );

  const refreshWorks = useCallback(async (): Promise<WritingWorkSummary[]> => {
    if (incognito) {
      return incognitoWorksRef.current.map(buildIncognitoWorkSummary);
    }
    setLoadingWorks(true);
    try {
      const list = await invoke<WritingWorkSummary[]>('writing_list_works', {
        projectId,
        query: null,
      });
      if (!mountedRef.current) return list;
      setWorks(list);
      return list;
    } catch (err: unknown) {
      if (mountedRef.current) {
        toast.error(t('writing.loadFailedToast', { error: String(err) }));
      }
      return [];
    } finally {
      if (mountedRef.current) setLoadingWorks(false);
    }
  }, [incognito, projectId, t, toast]);

  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    invoke<WritingWorkSummary[]>('writing_list_works', { projectId, query: null })
      .then((list) => {
        if (cancelled) return;
        setWorks(list);
        setLoadingWorks(false);
        setActiveWorkDetail((cur) => {
          if (cur && !list.some((w) => w.id === cur.work.id)) {
            setActiveChapterId(null);
            setActiveLoreId(null);
            setChapterDraft(null);
            setLoreDraft(null);
            return null;
          }
          return cur;
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadingWorks(false);
        toast.error(t('writing.loadFailedToast', { error: String(err) }));
      });
    return () => {
      cancelled = true;
    };
  }, [contentRevision, incognito, projectId, t, toast]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      for (;;) {
        const rev = sharedLoreRevRef.current;
        const list = await invoke<WritingSharedLoreEntry[]>('writing_list_shared_lore', {
          projectId,
        });
        if (cancelled) return;
        if (rev !== sharedLoreRevRef.current) continue;
        const pending = pendingSaveRef.current;
        const editingId = pending?.kind === 'shared_lore' ? pending.targetId : null;
        setSharedLore((prev) =>
          list.map((l) => (l.id === editingId ? prev.find((p) => p.id === l.id) ?? l : l)),
        );
        return;
      }
    };
    load().catch((err: unknown) => {
      if (!cancelled) toast.error(t('writing.sharedLoreLoadFailed', { error: String(err) }));
    });
    return () => {
      cancelled = true;
    };
  }, [contentRevision, projectId, t, toast]);

  useEffect(() => {
    if (incognito || !openRequest || openRequest.tab !== 'writing') return;
    const req = openRequest;
    setOpenRequest(null);
    if (req.workId === null) {
      const id = setTimeout(() => setWorkModal({ mode: 'create' }), 0);
      return () => clearTimeout(id);
    }
    void flushPendingSave().then(() => loadWorkDetail(req.workId!));
    return undefined;
  }, [flushPendingSave, incognito, loadWorkDetail, openRequest, setOpenRequest]);

  const sortedChapters = useMemo(() => {
    if (!activeWorkDetail) return [];
    return [...activeWorkDetail.chapters].sort((a, b) => a.seq - b.seq);
  }, [activeWorkDetail]);

  const activeChapter = useMemo(() => {
    if (!activeChapterId) return null;
    return sortedChapters.find((c) => c.id === activeChapterId) ?? null;
  }, [activeChapterId, sortedChapters]);

  const prevChapter = useMemo(() => {
    if (!activeChapterId) return null;
    const idx = sortedChapters.findIndex((c) => c.id === activeChapterId);
    return idx > 0 ? sortedChapters[idx - 1] : null;
  }, [activeChapterId, sortedChapters]);

  const activeWorkLore = useMemo(
    () => activeWorkDetail?.lore.find((l) => l.id === activeLoreId) ?? null,
    [activeLoreId, activeWorkDetail],
  );
  const activeSharedLore = useMemo(
    () => sharedLore.find((l) => l.id === activeLoreId) ?? null,
    [activeLoreId, sharedLore],
  );
  const activeLore: WritingLoreCard | null = activeWorkLore ?? activeSharedLore;

  const bookTotalWords = useMemo(() => {
    const merged = sortedChapters.map((ch) =>
      activeChapterId === ch.id && chapterDraft ? { content: chapterDraft.content } : ch,
    );
    return sumWorkStats(merged).words;
  }, [activeChapterId, chapterDraft, sortedChapters]);

  const handleSelectWork = async (workId: string) => {
    await flushPendingSave();
    await loadWorkDetail(workId);
  };

  const handleOpenEditWork = (workId: string) => {
    const target =
      activeWorkDetail?.work.id === workId
        ? activeWorkDetail.work
        : works.find((w) => w.id === workId);
    if (target) {
      setWorkModal({ mode: 'edit', work: target });
    }
  };

  const handleSelectChapter = async (chapterId: string) => {
    await flushPendingSave();
    if (!activeWorkDetail) return;
    const latest = incognito
      ? incognitoWorksRef.current.find((w) => w.work.id === activeWorkDetail.work.id) ??
        activeWorkDetail
      : activeWorkDetail;
    const target = latest.chapters.find((c) => c.id === chapterId) ?? null;
    if (!target) return;
    setActiveLoreId(null);
    setLoreDraft(null);
    setActiveChapterId(target.id);
    setSelection(EMPTY_SELECTION);
    setUndoSnapshot(null);
    setChapterDraft({
      title: target.title,
      content: target.content,
      synopsis: target.synopsis,
      status: target.status,
    });
    setSaveState(incognito ? 'incognito' : 'saved');
  };

  const openLoreEditor = (target: WritingLoreCard) => {
    setActiveLoreId(target.id);
    setSelection(EMPTY_SELECTION);
    setUndoSnapshot(null);
    setLoreDraft({
      category: target.category,
      title: target.title,
      aliases: target.aliases,
      content: target.content,
    });
    setSaveState(incognito ? 'incognito' : 'saved');
  };

  const handleSelectLore = async (loreId: string) => {
    await flushPendingSave();
    const latest = incognito
      ? incognitoWorksRef.current.find((w) => w.work.id === activeWorkDetail?.work.id) ??
        activeWorkDetail
      : activeWorkDetail;
    const target =
      latest?.lore.find((l) => l.id === loreId) ?? sharedLore.find((l) => l.id === loreId);
    if (target) openLoreEditor(target);
  };

  const handleBackToChapter = async () => {
    const targetChapterId = activeChapterId ?? sortedChapters[0]?.id ?? null;
    if (targetChapterId) {
      await handleSelectChapter(targetChapterId);
    } else {
      setActiveLoreId(null);
      setLoreDraft(null);
    }
  };

  const handleArticleTitleChange = (title: string) => {
    if (!activeWorkDetail) return;
    setActiveWorkDetail((cur) => (cur ? { ...cur, work: { ...cur.work, title } } : cur));
    setWorks((prev) =>
      prev.map((w) => (w.id === activeWorkDetail.work.id ? { ...w, title } : w)),
    );
    scheduleSave({ kind: 'work_title', workId: activeWorkDetail.work.id, title });
  };

  const handleChapterDraftChange = (patch: Partial<ChapterDraftValues>) => {
    if (!activeWorkDetail || !activeChapterId || !chapterDraft) return;
    const next = { ...chapterDraft, ...patch };
    setChapterDraft(next);
    setActiveWorkDetail((cur) => {
      if (!cur) return cur;
      const chapters = cur.chapters.map((c) => (c.id === activeChapterId ? { ...c, ...next } : c));
      return { ...cur, chapters };
    });
    scheduleSave({
      kind: 'chapter',
      workId: activeWorkDetail.work.id,
      targetId: activeChapterId,
      values: next,
    });
  };

  const handleLoreDraftChange = (patch: Partial<LoreDraftValues>) => {
    if (!activeLoreId || !loreDraft) return;
    const next = { ...loreDraft, ...patch };
    if (activeSharedLore) {
      // 無痕模式不可寫入專案的共用設定集
      if (incognito) return;
      setLoreDraft(next);
      setSharedLore((prev) => prev.map((l) => (l.id === activeLoreId ? { ...l, ...next } : l)));
      scheduleSave({ kind: 'shared_lore', targetId: activeLoreId, values: next });
      return;
    }
    if (!activeWorkDetail) return;
    setLoreDraft(next);
    setActiveWorkDetail((cur) => {
      if (!cur) return cur;
      const lore = cur.lore.map((l) => (l.id === activeLoreId ? { ...l, ...next } : l));
      return { ...cur, lore };
    });
    scheduleSave({
      kind: 'lore',
      workId: activeWorkDetail.work.id,
      targetId: activeLoreId,
      values: next,
    });
  };

  const handleSubmitWorkForm = async (values: WorkFormValues) => {
    if (workModal?.mode === 'edit') {
      const targetId = workModal.work.id;
      await flushPendingSave();
      if (incognito) {
        const now = Date.now();
        const updatedWorks = incognitoWorksRef.current.map((d) => {
          if (d.work.id !== targetId) return d;
          const next: WritingWorkDetail = {
            ...d,
            work: {
              ...d.work,
              title: values.title,
              kind: values.kind,
              format: values.format,
              status: values.status,
              tags: values.tags,
              summary: values.summary,
              stylePrompt: values.stylePrompt,
              pinned: values.pinned,
              updatedAt: now,
            },
          };
          return { ...next, work: buildIncognitoWorkSummary(next) };
        });
        syncIncognitoList(updatedWorks);
        const found = updatedWorks.find((d) => d.work.id === targetId) ?? null;
        if (found && activeWorkDetail?.work.id === targetId) setActiveWorkDetail(found);
        markIncognitoContent();
        toast.success(t('writing.workUpdatedToast'));
        return;
      }
      try {
        const updated = await invoke<WritingWorkSummary>('writing_update_work', {
          workId: targetId,
          input: values,
        });
        setActiveWorkDetail((cur) =>
          cur && cur.work.id === updated.id ? { ...cur, work: updated } : cur,
        );
        setWorks((prev) =>
          prev
            .map((w) => (w.id === updated.id ? updated : w))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
        );
        notifyContentChanged();
        toast.success(t('writing.workUpdatedToast'));
      } catch (err: unknown) {
        toast.error(t('writing.opFailedToast', { error: String(err) }));
        throw err;
      }
      return;
    }

    // 新增作品
    await flushPendingSave();
    if (incognito) {
      const now = Date.now();
      const workId = nextIncognitoId('work');
      const chapterId = nextIncognitoId('chap');
      const detail: WritingWorkDetail = {
        work: {
          id: workId,
          projectId: null,
          title: values.title,
          kind: values.kind,
          format: values.format,
          summary: values.summary,
          stylePrompt: values.stylePrompt,
          tags: values.tags,
          status: values.status,
          pinned: values.pinned,
          chapterCount: 1,
          loreCount: 0,
          totalWords: 0,
          totalChars: 0,
          preview: values.summary,
          createdAt: now,
          updatedAt: now,
        },
        chapters: [
          {
            id: chapterId,
            workId,
            title: values.kind === 'book' ? '第一章' : '正文',
            content: '',
            synopsis: '',
            status: values.status,
            seq: 0,
            createdAt: now,
            updatedAt: now,
          },
        ],
        lore: [],
      };
      syncIncognitoList([detail, ...incognitoWorksRef.current]);
      applyActiveDetail(detail);
      markIncognitoContent();
      toast.success(t('writing.workCreatedToast', { title: detail.work.title }));
      return;
    }

    try {
      const detail = await invoke<WritingWorkDetail>('writing_create_work', {
        input: {
          projectId,
          title: values.title,
          kind: values.kind,
          format: values.format,
          summary: values.summary,
          stylePrompt: values.stylePrompt,
          tags: values.tags,
          status: values.status,
        },
      });
      await refreshWorks();
      applyActiveDetail(detail);
      notifyContentChanged();
      toast.success(t('writing.workCreatedToast', { title: detail.work.title }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
      throw err;
    }
  };

  const handleDeleteWork = async (targetWork?: WritingWorkSummary) => {
    const work = targetWork ?? activeWorkDetail?.work;
    if (!work) return;
    if (!incognito && isSharedAcrossProjects(work.projectIds)) {
      const action = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message: t('workspace.sharedDeleteMessage', {
          name: work.title,
          count: work.projectIds?.length ?? 2,
        }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!action || action === 'cancel') return;
      if (action === 'unlink') {
        await flushPendingSave();
        try {
          await invoke('writing_remove_work_from_project', {
            workId: work.id,
            projectId,
          });
          setWorkModal(null);
          if (activeWorkDetail?.work.id === work.id) {
            applyActiveDetail(null);
          }
          await refreshWorks();
          notifyContentChanged();
          toast.success(t('workspace.unlinkedFromProject'));
        } catch (err: unknown) {
          toast.error(t('workspace.unlinkFailed', { error: String(err) }));
        }
        return;
      }
      if (pendingSaveRef.current?.kind !== 'shared_lore') {
        clearTimeout(saveTimerRef.current);
        pendingSaveRef.current = null;
      }
      try {
        await invoke('writing_delete_work', { workId: work.id });
        setWorkModal(null);
        if (activeWorkDetail?.work.id === work.id) {
          applyActiveDetail(null);
        }
        await refreshWorks();
        notifyContentChanged();
        toast.success(t('writing.workDeletedToast', { title: work.title }));
      } catch (err: unknown) {
        toast.error(t('writing.opFailedToast', { error: String(err) }));
      }
      return;
    }

    const ok = await confirm({
      title: t('writing.workDeleteTitle'),
      message: t('writing.workDeleteConfirm', { title: work.title }),
      confirmText: t('writing.workDelete'),
      danger: true,
    });
    if (!ok) return;

    // 共用設定卡不隨作品刪除，尚未儲存的修改要保留
    if (pendingSaveRef.current?.kind !== 'shared_lore') {
      clearTimeout(saveTimerRef.current);
      pendingSaveRef.current = null;
    }

    if (incognito) {
      const remaining = incognitoWorksRef.current.filter((w) => w.work.id !== work.id);
      syncIncognitoList(remaining);
      if (activeWorkDetail?.work.id === work.id) {
        applyActiveDetail(remaining[0] ?? null);
      }
      setWorkModal(null);
      toast.success(t('writing.workDeletedToast', { title: work.title }));
      return;
    }

    try {
      await invoke('writing_delete_work', { workId: work.id });
      setWorkModal(null);
      if (activeWorkDetail?.work.id === work.id) {
        applyActiveDetail(null);
      }
      await refreshWorks();
      notifyContentChanged();
      toast.success(t('writing.workDeletedToast', { title: work.title }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleMoveWork = async (targetProjectId: string | null, projectName: string) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const title = activeWorkDetail.work.title;
    try {
      await invoke('writing_move_work', {
        workId: activeWorkDetail.work.id,
        projectId: targetProjectId,
        fromProjectKey: projectKey(projectId),
      });
      if (targetProjectId !== projectId) {
        applyActiveDetail(null);
      }
      await refreshWorks();
      notifyContentChanged();
      toast.success(t('writing.workMovedToast', { title, project: projectName }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleSetWorkProjects = async (nextProjectIds: (string | null)[]) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const workId = activeWorkDetail.work.id;
    const stillInCurrent = nextProjectIds.some((id) => projectKey(id) === projectKey(projectId));
    try {
      const updated = await invoke<(string | null)[]>('writing_set_work_projects', {
        workId,
        projectIds: nextProjectIds,
      });
      if (!stillInCurrent) {
        applyActiveDetail(null);
      } else {
        setActiveWorkDetail((prev) =>
          prev && prev.work.id === workId
            ? { ...prev, work: { ...prev.work, projectIds: updated } }
            : prev,
        );
      }
      await refreshWorks();
      notifyContentChanged();
      toast.success(t('workspace.projectsUpdated', { count: nextProjectIds.length }));
    } catch (err: unknown) {
      toast.error(t('workspace.projectsUpdateFailed', { error: String(err) }));
    }
  };

  const handleCopyWork = async (targetProjectId: string | null, projectName: string) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const title = activeWorkDetail.work.title;
    try {
      await invoke('writing_copy_work', {
        workId: activeWorkDetail.work.id,
        projectId: targetProjectId,
      });
      notifyContentChanged();
      toast.success(t('writing.workCopiedToast', { title, project: projectName }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleSaveIncognitoToProject = async (
    targetProjectId: string | null,
    projectName: string,
  ) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const latest =
      incognitoWorksRef.current.find((w) => w.work.id === activeWorkDetail.work.id) ??
      activeWorkDetail;
    try {
      await invoke<WritingWorkDetail>('writing_save_full_work', {
        input: {
          projectId: targetProjectId,
          title: latest.work.title,
          kind: latest.work.kind,
          format: latest.work.format,
          summary: latest.work.summary,
          stylePrompt: latest.work.stylePrompt ?? '',
          tags: latest.work.tags,
          status: latest.work.status,
          pinned: latest.work.pinned,
          chapters: [...latest.chapters]
            .sort((a, b) => a.seq - b.seq)
            .map((c) => ({
              title: c.title,
              content: c.content,
              synopsis: c.synopsis,
              status: c.status,
            })),
          lore: latest.lore.map((l) => ({
            category: l.category,
            title: l.title,
            aliases: l.aliases,
            content: l.content,
          })),
        },
      });
      notifyContentChanged();
      toast.success(
        t('writing.incognitoSavedToast', { title: latest.work.title, project: projectName }),
      );
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleCreateChapter = async (options?: {
    title?: string;
    synopsis?: string;
    content?: string;
    activate?: boolean;
  }): Promise<boolean> => {
    if (!activeWorkDetail) return false;
    await flushPendingSave();
    const chapterTitle =
      options?.title?.trim() || t('writing.defaultChapterTitle', { n: sortedChapters.length + 1 });
    const chapterSynopsis = options?.synopsis?.trim() ?? '';
    const chapterContent = options?.content ?? '';
    const shouldActivate = options?.activate ?? true;

    if (incognito) {
      const now = Date.now();
      const newChap: WritingChapter = {
        id: nextIncognitoId('chap'),
        workId: activeWorkDetail.work.id,
        title: chapterTitle,
        content: chapterContent,
        synopsis: chapterSynopsis,
        status: 'draft',
        seq: sortedChapters.length,
        createdAt: now,
        updatedAt: now,
      };
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const next = {
          ...d,
          work: { ...d.work, updatedAt: now },
          chapters: [...d.chapters, newChap],
        };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id)!;
      if (shouldActivate) {
        applyActiveDetail(found, { chapterId: newChap.id, loreId: null });
      } else {
        setActiveWorkDetail(found);
      }
      markIncognitoContent();
      return true;
    }

    try {
      const created = await invoke<WritingChapter>('writing_create_chapter', {
        input: {
          workId: activeWorkDetail.work.id,
          title: chapterTitle,
          content: chapterContent,
          synopsis: chapterSynopsis,
          status: 'draft',
        },
      });
      let summarizedRef: WritingWorkDetail | null = null;
      setActiveWorkDetail((cur) => {
        if (!cur || cur.work.id !== activeWorkDetail.work.id) return cur;
        const updatedDetail: WritingWorkDetail = {
          ...cur,
          chapters: [...cur.chapters, created],
        };
        const summarized = { ...updatedDetail, work: buildIncognitoWorkSummary(updatedDetail) };
        summarizedRef = summarized;
        patchLocalWorkSummary(summarized);
        return summarized;
      });
      if (shouldActivate && summarizedRef) {
        applyActiveDetail(summarizedRef, { chapterId: created.id, loreId: null });
      }
      notifyContentChanged();
      return true;
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
      return false;
    }
  };

  const handleMoveChapter = async (chapter: WritingChapter, direction: -1 | 1) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const list = [...sortedChapters];
    const idx = list.findIndex((c) => c.id === chapter.id);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= list.length) return;
    [list[idx], list[swapIdx]] = [list[swapIdx], list[idx]];

    if (incognito) {
      const reordered = list.map((c, seq) => ({ ...c, seq }));
      const updatedWorks = incognitoWorksRef.current.map((d) =>
        d.work.id === activeWorkDetail.work.id ? { ...d, chapters: reordered } : d,
      );
      syncIncognitoList(updatedWorks);
      setActiveWorkDetail((cur) => (cur ? { ...cur, chapters: reordered } : cur));
      markIncognitoContent();
      return;
    }

    try {
      const reordered = await invoke<WritingChapter[]>('writing_reorder_chapters', {
        workId: activeWorkDetail.work.id,
        chapterIds: list.map((c) => c.id),
      });
      setActiveWorkDetail((cur) => (cur ? { ...cur, chapters: reordered } : cur));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleDeleteChapter = async (chapter: WritingChapter) => {
    if (!activeWorkDetail || sortedChapters.length <= 1) return;
    const ok = await confirm({
      title: t('writing.chapterDeleteTitle'),
      message: t('writing.chapterDeleteConfirm', { title: chapter.title }),
      confirmText: t('writing.chapterDelete'),
      danger: true,
    });
    if (!ok) return;
    if (
      pendingSaveRef.current?.kind === 'chapter' &&
      pendingSaveRef.current.targetId === chapter.id
    ) {
      clearTimeout(saveTimerRef.current);
      pendingSaveRef.current = null;
    }

    const fallbackId = sortedChapters.find((c) => c.id !== chapter.id)?.id ?? null;

    if (incognito) {
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const chapters = d.chapters
          .filter((c) => c.id !== chapter.id)
          .map((c, seq) => ({ ...c, seq }));
        const next = { ...d, chapters };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id)!;
      applyActiveDetail(found, {
        chapterId: activeChapterId === chapter.id ? fallbackId : activeChapterId,
        loreId: activeLoreId,
      });
      return;
    }

    try {
      await invoke('writing_delete_chapter', { chapterId: chapter.id });
      const remaining = activeWorkDetail.chapters.filter((c) => c.id !== chapter.id);
      const next = { ...activeWorkDetail, chapters: remaining };
      const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
      patchLocalWorkSummary(summarized);
      applyActiveDetail(summarized, {
        chapterId: activeChapterId === chapter.id ? fallbackId : activeChapterId,
        loreId: activeLoreId,
      });
      notifyContentChanged();
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleConvertToBook = async () => {
    if (!activeWorkDetail || activeWorkDetail.work.kind === 'book') return;
    await flushPendingSave();
    const title = activeWorkDetail.work.title;
    if (incognito) {
      const updatedWorks = incognitoWorksRef.current.map((d) =>
        d.work.id === activeWorkDetail.work.id
          ? { ...d, work: { ...d.work, kind: 'book' as const } }
          : d,
      );
      syncIncognitoList(updatedWorks);
      setActiveWorkDetail((cur) => (cur ? { ...cur, work: { ...cur.work, kind: 'book' } } : cur));
      markIncognitoContent();
      toast.success(t('writing.convertedToBookToast', { title }));
      return;
    }
    try {
      const updated = await invoke<WritingWorkSummary>('writing_update_work', {
        workId: activeWorkDetail.work.id,
        input: { kind: 'book' },
      });
      setActiveWorkDetail((cur) => (cur ? { ...cur, work: updated } : cur));
      setWorks((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      toast.success(t('writing.convertedToBookToast', { title }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleCreateLore = async (
    category: LoreCategory,
    initial?: { title?: string; aliases?: string; content?: string },
  ) => {
    if (!activeWorkDetail) return;
    await flushPendingSave();
    const loreTitle = initial?.title?.trim() || t('writing.loreDefaultTitle');
    const aliases = initial?.aliases?.trim() ?? '';
    const content = initial?.content ?? '';

    if (incognito) {
      const now = Date.now();
      const entry: WritingLoreEntry = {
        id: nextIncognitoId('lore'),
        workId: activeWorkDetail.work.id,
        category,
        title: loreTitle,
        aliases,
        content,
        seq: activeWorkDetail.lore.length,
        createdAt: now,
        updatedAt: now,
      };
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const next = { ...d, lore: [...d.lore, entry] };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id)!;
      applyActiveDetail(found, { chapterId: activeChapterId, loreId: entry.id });
      markIncognitoContent();
      return;
    }

    try {
      const created = await invoke<WritingLoreEntry>('writing_create_lore', {
        input: {
          workId: activeWorkDetail.work.id,
          category,
          title: loreTitle,
          aliases,
          content,
        },
      });
      const next = { ...activeWorkDetail, lore: [...activeWorkDetail.lore, created] };
      const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
      patchLocalWorkSummary(summarized);
      applyActiveDetail(summarized, { chapterId: activeChapterId, loreId: created.id });
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleDeleteLore = async (entry: WritingLoreEntry) => {
    if (!activeWorkDetail) return;
    const ok = await confirm({
      title: t('writing.loreDeleteTitle'),
      message: t('writing.loreDeleteConfirm', { title: entry.title }),
      confirmText: t('writing.loreDelete'),
      danger: true,
    });
    if (!ok) return;
    if (pendingSaveRef.current?.kind === 'lore' && pendingSaveRef.current.targetId === entry.id) {
      clearTimeout(saveTimerRef.current);
      pendingSaveRef.current = null;
    }

    if (incognito) {
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const lore = d.lore.filter((l) => l.id !== entry.id);
        const next = { ...d, lore };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id)!;
      applyActiveDetail(found, {
        chapterId: activeChapterId,
        loreId: activeLoreId === entry.id ? null : activeLoreId,
      });
      return;
    }

    try {
      await invoke('writing_delete_lore', { loreId: entry.id });
      const next = {
        ...activeWorkDetail,
        lore: activeWorkDetail.lore.filter((l) => l.id !== entry.id),
      };
      const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
      patchLocalWorkSummary(summarized);
      applyActiveDetail(summarized, {
        chapterId: activeChapterId,
        loreId: activeLoreId === entry.id ? null : activeLoreId,
      });
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleCreateSharedLore = async (category: LoreCategory) => {
    await flushPendingSave();
    try {
      const created = await invoke<WritingSharedLoreEntry>('writing_create_shared_lore', {
        input: { projectId, category, title: t('writing.loreDefaultTitle'), aliases: '', content: '' },
      });
      sharedLoreRevRef.current += 1;
      setSharedLore((prev) => [...prev, created]);
      openLoreEditor(created);
      notifyContentChanged();
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  const handleDeleteSharedLore = async (entry: WritingLoreCard) => {
    const ok = await confirm({
      title: t('writing.loreDeleteTitle'),
      message: t('writing.sharedLoreDeleteConfirm', { title: entry.title, scope: scopeName }),
      confirmText: t('writing.loreDelete'),
      danger: true,
    });
    if (!ok) return;
    if (
      pendingSaveRef.current?.kind === 'shared_lore' &&
      pendingSaveRef.current.targetId === entry.id
    ) {
      clearTimeout(saveTimerRef.current);
      pendingSaveRef.current = null;
    }
    try {
      await invoke('writing_delete_shared_lore', { loreId: entry.id });
      sharedLoreRevRef.current += 1;
      setSharedLore((prev) => prev.filter((l) => l.id !== entry.id));
      if (activeLoreId === entry.id) await handleBackToChapter();
      notifyContentChanged();
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  /** 把本作品的設定卡移到共用設定集，讓同專案的其他作品也能參考。 */
  const handleShareLore = async (entry: WritingLoreCard) => {
    if (!activeWorkDetail || incognito) return;
    const workId = activeWorkDetail.work.id;
    await flushPendingSave();
    try {
      const created = await invoke<WritingSharedLoreEntry>('writing_share_lore', {
        loreId: entry.id,
      });
      sharedLoreRevRef.current += 1;
      setSharedLore((prev) => [...prev, created]);
      setActiveWorkDetail((cur) => {
        if (!cur || cur.work.id !== workId) return cur;
        const next = { ...cur, lore: cur.lore.filter((l) => l.id !== entry.id) };
        const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
        patchLocalWorkSummary(summarized);
        return summarized;
      });
      if (activeLoreId === entry.id) openLoreEditor(created);
      notifyContentChanged();
      toast.success(t('writing.loreSharedToast', { title: created.title, scope: scopeName }));
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
    }
  };

  /** 複製成本作品的設定卡；同名時 AI 會改用本作品的版本，不影響其他作品。 */
  const handleCopySharedLore = async (entry: WritingLoreCard) => {
    await handleCreateLore(entry.category, entry);
    setLoreScope('work');
  };

  const handleStartLanguageEngine = useCallback(async () => {
    setIsStartingEngine(true);
    try {
      await useStudioStore.getState().startServer();
    } catch (err: unknown) {
      toast.error(String(err));
    } finally {
      if (mountedRef.current) setIsStartingEngine(false);
    }
  }, [toast]);

  /** 處理編輯器各區域的內嵌 AI 套用（含單步撤銷快照）。 */
  const handleApplyInlineAi = async (target: InlineEditorApplyTarget) => {
    if (!activeWorkDetail) return;
    if (target.kind === 'lore_append' || target.kind === 'lore_replace') {
      if (!activeLore || !loreDraft) return;
      const prev = { ...loreDraft };
      const nextContent =
        target.kind === 'lore_append'
          ? prev.content.trim()
            ? `${prev.content.trimEnd()}\n\n${target.value}`
            : target.value
          : target.value;
      setUndoSnapshot({ kind: 'lore', targetId: activeLore.id, loreDraft: prev });
      handleLoreDraftChange({ content: nextContent });
      toast.success(t('writing.aiAppliedToast'));
      return;
    }

    if (!activeChapter || !chapterDraft) return;
    if (target.kind === 'synopsis') {
      setUndoSnapshot({
        kind: 'chapter',
        targetId: activeChapter.id,
        chapterDraft: { ...chapterDraft },
      });
      handleChapterDraftChange({ synopsis: target.value });
      toast.success(t('writing.aiAppliedSynopsisToast'));
      return;
    }

    let nextContent = chapterDraft.content;
    if (target.kind === 'chapter_append') {
      nextContent = chapterDraft.content.trim()
        ? `${chapterDraft.content.trimEnd()}\n\n${target.value}`
        : target.value;
    } else if (target.kind === 'chapter_cursor') {
      const pos = Math.max(0, Math.min(target.cursorPos, chapterDraft.content.length));
      nextContent = `${chapterDraft.content.slice(0, pos)}${target.value}${chapterDraft.content.slice(pos)}`;
    } else if (target.kind === 'chapter_replace_selection') {
      const s = Math.max(0, Math.min(target.start, chapterDraft.content.length));
      const e = Math.max(s, Math.min(target.end, chapterDraft.content.length));
      nextContent = `${chapterDraft.content.slice(0, s)}${target.value}${chapterDraft.content.slice(e)}`;
    } else if (target.kind === 'chapter_replace_all') {
      if (chapterDraft.content.trim()) {
        const ok = await confirm({
          title: t('writing.aiReplaceAllTitle'),
          message: t('writing.aiReplaceAllConfirm'),
          confirmText: t('writing.aiApplyReplaceAll'),
          danger: true,
        });
        if (!ok) return;
      }
      nextContent = target.value;
    }

    setUndoSnapshot({
      kind: 'chapter',
      targetId: activeChapter.id,
      chapterDraft: { ...chapterDraft },
    });
    handleChapterDraftChange({ content: nextContent });
    setSelection(EMPTY_SELECTION);
    toast.success(t('writing.aiAppliedToast'));
  };

  const saveSharedLoreProposal = async (
    entry: WritingLoreProposalItem,
    title: string,
    existing: WritingSharedLoreEntry | undefined,
  ): Promise<'created' | 'updated' | false> => {
    const values = {
      category: entry.category,
      title,
      aliases: entry.aliases || (existing?.aliases ?? ''),
      content: entry.content || (existing?.content ?? ''),
    };
    try {
      const saved = existing
        ? await invoke<WritingSharedLoreEntry>('writing_update_shared_lore', {
            loreId: existing.id,
            input: values,
          })
        : await invoke<WritingSharedLoreEntry>('writing_create_shared_lore', {
            input: { projectId, ...values },
          });
      sharedLoreRevRef.current += 1;
      setSharedLore((prev) =>
        existing ? prev.map((l) => (l.id === saved.id ? saved : l)) : [...prev, saved],
      );
      if (activeLoreId === saved.id) openLoreEditor(saved);
      notifyContentChanged();
      toast.success(
        t(existing ? 'writing.sharedLoreUpdatedToast' : 'writing.sharedLoreSavedToast', { title }),
      );
      return existing ? 'updated' : 'created';
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
      return false;
    }
  };

  /** 新增或更新同名設定卡（不強制跳離目前章節，無痕模式僅更新記憶體）。 */
  const handleUpsertLoreProposal = async (
    entry: WritingLoreProposalItem,
    scope: LoreScope = 'work',
  ): Promise<'created' | 'updated' | false> => {
    if (!activeWorkDetail) return false;
    await flushPendingSave();
    const targetTitle = entry.title.trim();
    if (!targetTitle) return false;

    // 覆寫共用設定會影響其他作品，一定要先讓使用者選擇；無痕模式只會存到本作品
    const titleKey = normalizeLoreTitle(targetTitle);
    const sharedMatch = sharedLore.find((l) => normalizeLoreTitle(l.title) === titleKey);
    const inWork = activeWorkDetail.lore.some((l) => normalizeLoreTitle(l.title) === titleKey);
    let target = incognito ? 'work' : scope;
    if (!incognito && sharedMatch && (scope === 'shared' || !inWork)) {
      const picked = await choose<LoreScope>({
        title: t('writing.sharedLoreConflictTitle'),
        message: t('writing.sharedLoreConflictMessage', { title: targetTitle, scope: scopeName }),
        choices: [
          { value: 'shared', label: t('writing.sharedLoreConflictUpdate') },
          { value: 'work', label: t('writing.sharedLoreConflictKeep') },
        ],
      });
      if (!picked) return false;
      target = picked;
    }
    if (target === 'shared') return saveSharedLoreProposal(entry, targetTitle, sharedMatch);

    const latestDetail = incognito
      ? incognitoWorksRef.current.find((w) => w.work.id === activeWorkDetail.work.id) ??
        activeWorkDetail
      : activeWorkDetail;
    const existing = latestDetail.lore.find(
      (l) => l.title.trim().toLowerCase() === targetTitle.toLowerCase(),
    );

    if (incognito) {
      const now = Date.now();
      let updatedEntry: WritingLoreEntry;
      if (existing) {
        updatedEntry = {
          ...existing,
          category: entry.category,
          title: targetTitle,
          aliases: entry.aliases || existing.aliases,
          content: entry.content || existing.content,
          updatedAt: now,
        };
      } else {
        updatedEntry = {
          id: nextIncognitoId('lore'),
          workId: activeWorkDetail.work.id,
          category: entry.category,
          title: targetTitle,
          aliases: entry.aliases,
          content: entry.content,
          seq: latestDetail.lore.length,
          createdAt: now,
          updatedAt: now,
        };
      }
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const lore = existing
          ? d.lore.map((l) => (l.id === existing.id ? updatedEntry : l))
          : [...d.lore, updatedEntry];
        const next = { ...d, lore, work: { ...d.work, updatedAt: now } };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id)!;
      setActiveWorkDetail(found);
      if (existing && activeLoreId === existing.id) {
        setLoreDraft({
          category: updatedEntry.category,
          title: updatedEntry.title,
          aliases: updatedEntry.aliases,
          content: updatedEntry.content,
        });
      }
      markIncognitoContent();
      toast.success(
        t(existing ? 'writing.aiLoreUpdatedToast' : 'writing.aiLoreSavedToast', {
          title: targetTitle,
        }),
      );
      return existing ? 'updated' : 'created';
    }

    try {
      if (existing) {
        const saved = await invoke<WritingLoreEntry>('writing_update_lore', {
          loreId: existing.id,
          input: {
            category: entry.category,
            title: targetTitle,
            aliases: entry.aliases || existing.aliases,
            content: entry.content || existing.content,
          },
        });
        setActiveWorkDetail((cur) => {
          if (!cur || cur.work.id !== activeWorkDetail.work.id) return cur;
          const next = { ...cur, lore: cur.lore.map((l) => (l.id === saved.id ? saved : l)) };
          const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
          patchLocalWorkSummary(summarized);
          return summarized;
        });
        if (activeLoreId === saved.id) {
          setLoreDraft({
            category: saved.category,
            title: saved.title,
            aliases: saved.aliases,
            content: saved.content,
          });
        }
        toast.success(t('writing.aiLoreUpdatedToast', { title: targetTitle }));
        return 'updated';
      }

      const created = await invoke<WritingLoreEntry>('writing_create_lore', {
        input: {
          workId: activeWorkDetail.work.id,
          category: entry.category,
          title: targetTitle,
          aliases: entry.aliases,
          content: entry.content,
        },
      });
      setActiveWorkDetail((cur) => {
        if (!cur || cur.work.id !== activeWorkDetail.work.id) return cur;
        const next = { ...cur, lore: [...cur.lore, created] };
        const summarized = { ...next, work: buildIncognitoWorkSummary(next) };
        patchLocalWorkSummary(summarized);
        return summarized;
      });
      toast.success(t('writing.aiLoreSavedToast', { title: targetTitle }));
      return 'created';
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
      return false;
    }
  };

  /** 從 AI 建議建立章節或套用至目前大綱。 */
  const handleApplyChapterProposal = async (
    item: WritingChapterProposalItem,
    mode: 'create' | 'synopsis',
  ): Promise<boolean> => {
    if (!activeWorkDetail) return false;
    if (mode === 'synopsis') {
      if (!activeChapter || !chapterDraft) return false;
      const text = item.synopsis.trim() || item.title.trim();
      await handleApplyInlineAi({ kind: 'synopsis', value: text });
      return true;
    }
    const ok = await handleCreateChapter({
      title: item.title,
      synopsis: item.synopsis,
      content: item.content ?? '',
      activate: false,
    });
    if (ok) toast.success(t('writing.aiNewChapterToast', { title: item.title }));
    return ok;
  };

  /** 套用 AI 建議的作品設定（無痕模式僅更新記憶體）。 */
  const handleApplyWorkMetaProposal = async (
    meta: WritingWorkMetaProposal,
  ): Promise<boolean> => {
    if (!activeWorkDetail) return false;
    await flushPendingSave();
    const patch: Partial<WritingWorkSummary> = {};
    if (meta.title?.trim()) patch.title = meta.title.trim();
    if (meta.summary?.trim()) patch.summary = meta.summary.trim();
    if (meta.tags && meta.tags.length > 0) patch.tags = meta.tags;
    if (meta.stylePrompt?.trim()) patch.stylePrompt = meta.stylePrompt.trim();
    if (Object.keys(patch).length === 0) return false;

    if (incognito) {
      const now = Date.now();
      const updatedWorks = incognitoWorksRef.current.map((d) => {
        if (d.work.id !== activeWorkDetail.work.id) return d;
        const next = { ...d, work: { ...d.work, ...patch, updatedAt: now } };
        return { ...next, work: buildIncognitoWorkSummary(next) };
      });
      syncIncognitoList(updatedWorks);
      const found = updatedWorks.find((d) => d.work.id === activeWorkDetail.work.id);
      if (found) setActiveWorkDetail(found);
      markIncognitoContent();
      toast.success(t('writing.aiWorkMetaAppliedToast'));
      return true;
    }

    try {
      const updated = await invoke<WritingWorkSummary>('writing_update_work', {
        workId: activeWorkDetail.work.id,
        input: patch,
      });
      setActiveWorkDetail((cur) =>
        cur && cur.work.id === updated.id ? { ...cur, work: updated } : cur,
      );
      setWorks((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
      notifyContentChanged();
      toast.success(t('writing.aiWorkMetaAppliedToast'));
      return true;
    } catch (err: unknown) {
      toast.error(t('writing.opFailedToast', { error: String(err) }));
      return false;
    }
  };

  /** 套用 AI 協作面板的精準修改建議。 */
  const handleApplyChapterEditProposal = async (
    edit: WritingChapterEditProposal,
  ): Promise<boolean> => {
    if (!activeChapter || !chapterDraft) return false;
    if (edit.mode === 'update_synopsis') {
      await handleApplyInlineAi({ kind: 'synopsis', value: edit.newText });
      return true;
    }
    if (edit.mode === 'append') {
      await handleApplyInlineAi({ kind: 'chapter_append', value: edit.newText });
      return true;
    }
    if (edit.mode === 'replace_all') {
      await handleApplyInlineAi({ kind: 'chapter_replace_all', value: edit.newText });
      return true;
    }
    if (edit.mode === 'replace_selection' && selection.end > selection.start) {
      await handleApplyInlineAi({
        kind: 'chapter_replace_selection',
        value: edit.newText,
        start: selection.start,
        end: selection.end,
      });
      return true;
    }
    if (edit.originalText) {
      const range = findPassageRange(chapterDraft.content, edit.originalText);
      if (range) {
        await handleApplyInlineAi({
          kind: 'chapter_replace_selection',
          value: edit.newText,
          start: range.start,
          end: range.end,
        });
        return true;
      }
      toast.warning(t('writing.aiPassageNotFoundToast'));
      return false;
    }
    await handleApplyInlineAi({ kind: 'chapter_append', value: edit.newText });
    return true;
  };

  const handleUndoAiApply = () => {
    if (!undoSnapshot) return;
    if (undoSnapshot.kind === 'chapter' && undoSnapshot.chapterDraft && activeChapterId === undoSnapshot.targetId) {
      handleChapterDraftChange(undoSnapshot.chapterDraft);
    } else if (undoSnapshot.kind === 'lore' && undoSnapshot.loreDraft && activeLoreId === undoSnapshot.targetId) {
      handleLoreDraftChange(undoSnapshot.loreDraft);
    }
    setUndoSnapshot(null);
    toast.info(t('writing.undoAiDoneToast'));
  };

  const runSearch = useCallback(
    async (query: string) => {
      const clean = query.trim();
      if (!clean) {
        setSearchHits([]);
        setIsSearching(false);
        return;
      }
      if (incognito) {
        setSearchHits(searchIncognitoWorks(incognitoWorksRef.current, clean, sharedLore));
        setIsSearching(false);
        return;
      }
      setIsSearching(true);
      try {
        const hits = await invoke<WritingSearchHit[]>('writing_search', {
          projectId,
          query: clean,
        });
        if (mountedRef.current) setSearchHits(hits);
      } catch (err: unknown) {
        if (mountedRef.current) {
          toast.error(t('writing.opFailedToast', { error: String(err) }));
        }
      } finally {
        if (mountedRef.current) setIsSearching(false);
      }
    },
    [incognito, projectId, sharedLore, t, toast],
  );

  const handleSearchQueryChange = (q: string) => {
    setSearchQuery(q);
    clearTimeout(searchTimerRef.current);
    if (!q.trim()) {
      setSearchHits([]);
      setIsSearching(false);
      return;
    }
    searchTimerRef.current = setTimeout(() => {
      void runSearch(q);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleOpenSearchHit = async (hit: WritingSearchHit) => {
    if (hit.workId === null) {
      await handleSelectLore(hit.targetId);
      setLoreScope('shared');
      setSidebarTab('lore');
      return;
    }
    await flushPendingSave();
    if (hit.targetKind === 'chapter') {
      await loadWorkDetail(hit.workId, { chapterId: hit.targetId, loreId: null });
      setSidebarTab('chapters');
    } else if (hit.targetKind === 'lore') {
      await loadWorkDetail(hit.workId, { loreId: hit.targetId });
      setLoreScope('work');
      setSidebarTab('lore');
    } else {
      await loadWorkDetail(hit.workId);
      setSidebarTab('chapters');
    }
  };

  const handlePickImportFiles = async () => {
    try {
      const picked = await invoke<WritingImportedFile[]>('writing_pick_import_files');
      if (picked.length > 0) {
        setImportFiles(picked);
      }
    } catch (err: unknown) {
      toast.error(t('writing.importFailedToast', { error: String(err) }));
    }
  };

  const handleConfirmImport = async (mode: WritingImportMode, files: WritingImportedFile[]) => {
    await flushPendingSave();
    let importedWorks = 0;
    let importedChapters = 0;

    if (mode === 'append' && activeWorkDetail) {
      let currentDetail = activeWorkDetail;
      for (const file of files) {
        const parsed = parseMarkdownToChapters(file.content, file.stem);
        for (const ch of parsed) {
          if (incognito) {
            const now = Date.now();
            const created: WritingChapter = {
              id: nextIncognitoId('chap'),
              workId: currentDetail.work.id,
              title: ch.title,
              content: ch.content,
              synopsis: '',
              status: 'draft',
              seq: currentDetail.chapters.length,
              createdAt: now,
              updatedAt: now,
            };
            currentDetail = { ...currentDetail, chapters: [...currentDetail.chapters, created] };
          } else {
            const created = await invoke<WritingChapter>('writing_create_chapter', {
              input: {
                workId: currentDetail.work.id,
                title: ch.title,
                content: ch.content,
                synopsis: '',
                status: 'draft',
              },
            });
            currentDetail = { ...currentDetail, chapters: [...currentDetail.chapters, created] };
          }
          importedChapters += 1;
        }
      }
      if (incognito) {
        const nextList = incognitoWorksRef.current.map((d) =>
          d.work.id === currentDetail.work.id
            ? { ...currentDetail, work: buildIncognitoWorkSummary(currentDetail) }
            : d,
        );
        syncIncognitoList(nextList);
        markIncognitoContent();
      } else {
        notifyContentChanged();
        await refreshWorks();
      }
      const summarized = { ...currentDetail, work: buildIncognitoWorkSummary(currentDetail) };
      applyActiveDetail(summarized, {
        chapterId: summarized.chapters[summarized.chapters.length - 1]?.id ?? null,
      });
      toast.success(t('writing.importSuccessToast', { works: 0, chapters: importedChapters }));
      return;
    }

    let lastDetail: WritingWorkDetail | null = null;
    for (const file of files) {
      const chapters =
        mode === 'book'
          ? parseMarkdownToChapters(file.content, file.stem)
          : [{ title: '正文', content: file.content.replace(/^\uFEFF/, '') }];

      if (incognito) {
        const now = Date.now();
        const workId = nextIncognitoId('work');
        const createdChapters: WritingChapter[] = chapters.map((ch, idx) => ({
          id: nextIncognitoId('chap'),
          workId,
          title: ch.title,
          content: ch.content,
          synopsis: '',
          status: 'draft',
          seq: idx,
          createdAt: now,
          updatedAt: now,
        }));
        const raw: WritingWorkDetail = {
          work: {
            id: workId,
            projectId: null,
            title: file.stem,
            kind: mode === 'book' ? 'book' : 'article',
            format: 'prose',
            summary: '',
            stylePrompt: '',
            tags: [],
            status: 'draft',
            pinned: false,
            chapterCount: createdChapters.length,
            loreCount: 0,
            totalWords: 0,
            totalChars: 0,
            preview: '',
            createdAt: now,
            updatedAt: now,
          },
          chapters: createdChapters,
          lore: [],
        };
        const detail = { ...raw, work: buildIncognitoWorkSummary(raw) };
        incognitoWorksRef.current = [detail, ...incognitoWorksRef.current];
        lastDetail = detail;
      } else {
        try {
          lastDetail = await invoke<WritingWorkDetail>('writing_save_full_work', {
            input: {
              projectId,
              title: file.stem,
              kind: mode === 'book' ? 'book' : 'article',
              format: 'prose',
              summary: '',
              stylePrompt: '',
              tags: [],
              status: 'draft',
              pinned: false,
              chapters: chapters.map((ch) => ({
                title: ch.title,
                content: ch.content,
                synopsis: '',
                status: 'draft',
              })),
              lore: [],
            },
          });
        } catch (err: unknown) {
          toast.error(t('writing.importFailedToast', { error: String(err) }));
          throw err;
        }
      }
      importedWorks += 1;
      importedChapters += chapters.length;
    }

    if (incognito) {
      syncIncognitoList([...incognitoWorksRef.current]);
      markIncognitoContent();
    } else {
      await refreshWorks();
      notifyContentChanged();
    }
    if (lastDetail) {
      applyActiveDetail(lastDetail);
      setSidebarTab('chapters');
    }
    toast.success(
      t('writing.importSuccessToast', { works: importedWorks, chapters: importedChapters }),
    );
  };

  const handleOpenExport = async () => {
    await flushPendingSave();
    setExportOpen(true);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const droppedFiles = Array.from(e.dataTransfer.files).filter((f) =>
      isSupportedDropFile(f.name),
    );
    if (droppedFiles.length === 0) {
      if (e.dataTransfer.files.length > 0) {
        toast.warning(t('writing.importInvalidFileToast'));
      }
      return;
    }
    try {
      const loaded: WritingImportedFile[] = [];
      for (const file of droppedFiles) {
        const text = (await file.text()).replace(/^\uFEFF/, '');
        loaded.push({ filename: file.name, stem: fileStem(file.name), content: text });
      }
      setImportFiles(loaded);
    } catch (err: unknown) {
      toast.error(t('writing.importFailedToast', { error: String(err) }));
    }
  };

  const effectiveActiveChapterForAi = useMemo<WritingChapter | null>(() => {
    if (!activeChapter) return null;
    if (!chapterDraft) return activeChapter;
    return { ...activeChapter, ...chapterDraft };
  }, [activeChapter, chapterDraft]);

  const { loopGuard, maxThinkingTokens, reasoningBudget } = useGenerationSafeguards();
  const llmSettings = useMemo(
    () => ({
      ...resolveWritingLlmSettings({
        status,
        incognito,
        modelFamily,
        defaultThink,
        defaultReasoningEffort,
        defaultTemperature,
        thinkOverride,
        tempOverride,
      }),
      loopGuard,
      maxThinkingTokens,
      reasoningBudget,
    }),
    [defaultReasoningEffort, defaultTemperature, defaultThink, incognito, loopGuard, maxThinkingTokens, modelFamily, reasoningBudget, status, tempOverride, thinkOverride],
  );

  const {
    systemPrompt: writingSystemPrompt,
    estimatedTokens,
    namesOnlyLoreIds,
  } = useMemo(() => {
    if (!activeWorkDetail) {
      return { systemPrompt: projectInstructions.trim(), estimatedTokens: 0, namesOnlyLoreIds: [] };
    }
    return buildWritingSystemPrompt({
      projectInstructions,
      detail: activeWorkDetail,
      sharedLore,
      activeChapter: effectiveActiveChapterForAi,
      prevChapter,
      contextOptions: contextOpts,
    });
  }, [activeWorkDetail, contextOpts, effectiveActiveChapterForAi, prevChapter, projectInstructions, sharedLore]);

  return (
    <div
      className={`writing-view ${isDragOver ? 'is-drag-over' : ''}`}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      <header className="writing-topbar">
        <div className="writing-topbar-left">
          <button
            type="button"
            className="btn-secondary-sm"
            aria-label={sidebarOpen ? t('code.collapseSidebar') : t('code.expandSidebar')}
            title={sidebarOpen ? t('code.collapseSidebar') : t('code.expandSidebar')}
            onClick={() => setSidebarOpen((v) => !v)}
          >
            {sidebarOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
          </button>

          {activeWorkDetail ? (
            <div className="writing-topbar-work">
              <button
                type="button"
                className="writing-topbar-work-btn"
                title={t('writing.editWorkHint')}
                onClick={() => setWorkModal({ mode: 'edit', work: activeWorkDetail.work })}
              >
                {activeWorkDetail.work.kind === 'book' ? (
                  <BookOpen size={15} className="writing-work-icon" />
                ) : (
                  <FileText size={15} className="writing-work-icon" />
                )}
                <span className="writing-topbar-title">{activeWorkDetail.work.title}</span>
              </button>
              <span className={`writing-kind-badge is-${activeWorkDetail.work.kind}`}>
                {activeWorkDetail.work.kind === 'book'
                  ? t('writing.kindBookShort')
                  : t('writing.kindArticleShort')}
              </span>
              {isScriptFormat(activeWorkDetail.work.format) && (
                <span className="writing-kind-badge is-script">
                  {t(getWritingFormat(activeWorkDetail.work.format).nameKey)}
                </span>
              )}
              <span className="writing-status-badge">
                {t(WRITING_STATUS_KEYS[activeWorkDetail.work.status])}
              </span>
              <button
                type="button"
                className="btn-secondary-sm writing-edit-work-btn"
                onClick={() => setWorkModal({ mode: 'edit', work: activeWorkDetail.work })}
              >
                <Pencil size={12} />
                <span>{t('writing.editWork')}</span>
              </button>
            </div>
          ) : (
            <span className="writing-topbar-title">{t('workspace.writings')}</span>
          )}
        </div>

        <div className="writing-topbar-right">
          {activeWorkDetail && (
            <>
              <button
                type="button"
                className={`toggle-btn writing-ai-toggle-btn ${aiPanelOpen ? 'active' : ''}`}
                aria-pressed={aiPanelOpen}
                onClick={() => setAiPanelOpen((v) => !v)}
              >
                <Sparkles size={13} />
                <span>{t('writing.aiPanelTitle')}</span>
              </button>

              <div
                className="writing-segmented"
                role="group"
                aria-label={t('writing.modePreview')}
              >
                {(
                  [
                    ['edit', 'writing.modeEdit'],
                    ['split', 'writing.modeSplit'],
                    ['preview', 'writing.modePreview'],
                  ] as const
                ).map(([mode, labelKey]) => (
                  <button
                    key={mode}
                    type="button"
                    className={viewMode === mode ? 'active' : ''}
                    aria-pressed={viewMode === mode}
                    onClick={() => setViewMode(mode)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>

              {incognito ? (
                <button
                  type="button"
                  className="btn-secondary-sm"
                  onClick={() => {
                    if (hasProjects) setSaveIncognitoOpen(true);
                    else void handleSaveIncognitoToProject(null, t('workspace.general'));
                  }}
                >
                  <BookmarkPlus size={14} />
                  <span>{t('workspace.saveToLibrary')}</span>
                </button>
              ) : (
                hasProjects && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      title={t('workspace.move')}
                      aria-label={t('workspace.move')}
                      onClick={() => setMoveOpen(true)}
                    >
                      <FolderInput size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      title={t('workspace.addToProjects')}
                      aria-label={t('workspace.addToProjects')}
                      onClick={() => setManageProjectsOpen(true)}
                    >
                      <FolderPlus size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      title={t('workspace.copy')}
                      aria-label={t('workspace.copy')}
                      onClick={() => setCopyOpen(true)}
                    >
                      <Copy size={14} />
                    </button>
                  </>
                )
              )}

              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => void handleOpenExport()}
              >
                <Download size={14} />
                <span>{t('writing.export')}</span>
              </button>

              <button
                type="button"
                className="btn-secondary-sm danger"
                title={t('writing.workDelete')}
                aria-label={t('writing.workDelete')}
                onClick={() => void handleDeleteWork()}
              >
                <Trash2 size={14} />
              </button>
            </>
          )}

          <button
            type="button"
            className="btn-secondary-sm"
            onClick={() => void handlePickImportFiles()}
          >
            <Upload size={14} />
            <span>{t('writing.importFiles')}</span>
          </button>

          <button
            type="button"
            className="btn btn-primary writing-new-btn"
            onClick={() => setWorkModal({ mode: 'create' })}
          >
            <Plus size={14} />
            <span>{t('writing.newWork')}</span>
          </button>
        </div>
      </header>

      <div className="writing-main-split">
        {sidebarOpen && (
          <WritingSidebar
            tab={sidebarTab}
            onTabChange={setSidebarTab}
            works={works}
            activeWorkDetail={activeWorkDetail}
            activeChapterId={activeChapterId}
            activeLoreId={activeLoreId}
            loadingWorks={loadingWorks}
            searchQuery={searchQuery}
            searchHits={searchHits}
            isSearching={isSearching}
            llm={llmSettings}
            systemPrompt={writingSystemPrompt}
            onSearchQueryChange={handleSearchQueryChange}
            onRunSearch={(q) => void runSearch(q)}
            onSelectWork={(id) => void handleSelectWork(id)}
            onEditWork={handleOpenEditWork}
            onCreateWork={() => setWorkModal({ mode: 'create' })}
            onImportFiles={() => void handlePickImportFiles()}
            onSelectChapter={(id) => void handleSelectChapter(id)}
            onCreateChapter={() => void handleCreateChapter()}
            onCreateChapterProposal={(item) => handleApplyChapterProposal(item, 'create')}
            onMoveChapter={(ch, dir) => void handleMoveChapter(ch, dir)}
            onDeleteChapter={(ch) => void handleDeleteChapter(ch)}
            onConvertToBook={() => void handleConvertToBook()}
            sharedLore={sharedLore}
            loreScope={activeWorkDetail ? loreScope : 'shared'}
            scopeName={scopeName}
            sharedReadOnly={incognito}
            onLoreScopeChange={setLoreScope}
            onCreateSharedLore={(cat) => void handleCreateSharedLore(cat)}
            onDeleteSharedLore={(entry) => void handleDeleteSharedLore(entry)}
            onShareLore={incognito ? undefined : (entry) => void handleShareLore(entry)}
            onCopySharedLore={(entry) => void handleCopySharedLore(entry)}
            onSelectLore={(id) => void handleSelectLore(id)}
            onCreateLore={(cat) => void handleCreateLore(cat)}
            onUpsertLoreProposal={handleUpsertLoreProposal}
            onDeleteLore={(entry) => void handleDeleteLore(entry)}
            onOpenSearchHit={(hit) => void handleOpenSearchHit(hit)}
          />
        )}

        <div className="writing-content-col">
          {incognito && (
            <div className="writing-incognito-bar">{t('writing.incognitoNotice')}</div>
          )}

          {activeWorkDetail || activeSharedLore ? (
            <WritingEditorPane
              key={activeLoreId ? `lore-${activeLoreId}` : `chap-${activeChapterId ?? 'none'}`}
              workKind={activeWorkDetail?.work.kind ?? 'book'}
              workFormat={activeWorkDetail?.work.format ?? 'prose'}
              workTitle={activeWorkDetail?.work.title ?? ''}
              chapters={sortedChapters}
              activeChapter={activeChapter}
              activeLore={activeLore}
              sharedLoreNote={
                activeSharedLore
                  ? t(incognito ? 'writing.sharedLoreReadOnly' : 'writing.sharedLoreEditNote', {
                      scope: scopeName,
                    })
                  : undefined
              }
              readOnly={Boolean(activeSharedLore) && incognito}
              chapterDraft={chapterDraft}
              loreDraft={loreDraft}
              bookTotalWords={bookTotalWords}
              viewMode={viewMode}
              saveState={saveState}
              saveError={saveError}
              llm={llmSettings}
              systemPrompt={writingSystemPrompt}
              isStartingEngine={isStartingEngine}
              onStartEngine={() => void handleStartLanguageEngine()}
              canUndoAiApply={Boolean(undoSnapshot)}
              onUndoAiApply={handleUndoAiApply}
              selection={selection}
              onSelectionChange={setSelection}
              onClearSelection={() => setSelection(EMPTY_SELECTION)}
              onApplyInlineAi={handleApplyInlineAi}
              onArticleTitleChange={handleArticleTitleChange}
              onChapterDraftChange={handleChapterDraftChange}
              onLoreDraftChange={handleLoreDraftChange}
              onSelectChapter={(id) => void handleSelectChapter(id)}
              onBackToChapter={() => void handleBackToChapter()}
              onDeleteLore={() => {
                if (activeSharedLore) void handleDeleteSharedLore(activeSharedLore);
                else if (activeWorkLore) void handleDeleteLore(activeWorkLore);
              }}
              onSaveNow={() => void flushPendingSave()}
            />
          ) : (
            <div className="writing-empty-stage">
              <BookOpen size={36} className="writing-empty-icon" />
              <p>{t('writing.selectWorkPrompt')}</p>
              <div className="writing-empty-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setWorkModal({ mode: 'create' })}
                >
                  <Plus size={14} />
                  <span>{t('writing.newWork')}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void handlePickImportFiles()}
                >
                  <Upload size={14} />
                  <span>{t('writing.importFiles')}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {activeWorkDetail && aiPanelOpen && (
          <WritingAiPanel
            key={activeWorkDetail.work.id}
            llm={llmSettings}
            contextOpts={contextOpts}
            onContextOptsChange={setContextOpts}
            systemPrompt={writingSystemPrompt}
            estimatedTokens={estimatedTokens}
            thinkMode={llmSettings.thinkMode}
            temperature={llmSettings.temperature}
            onThinkChange={(next) => setThinkOverride(next)}
            onTemperatureChange={(next) => setTempOverride(next)}
            isStartingEngine={isStartingEngine}
            onStartEngine={() => void handleStartLanguageEngine()}
            projectInstructions={projectInstructions}
            detail={activeWorkDetail}
            sharedLore={sharedLore}
            namesOnlyLoreIds={namesOnlyLoreIds}
            activeChapter={effectiveActiveChapterForAi}
            prevChapter={prevChapter}
            selection={selection}
            onClearSelection={() => setSelection(EMPTY_SELECTION)}
            onUpsertLore={handleUpsertLoreProposal}
            onApplyChapter={handleApplyChapterProposal}
            onApplyWorkMeta={handleApplyWorkMetaProposal}
            onApplyChapterEdit={handleApplyChapterEditProposal}
            onSendToChat={onSendToChat}
            onClose={() => setAiPanelOpen(false)}
          />
        )}
      </div>

      {isDragOver && (
        <div className="writing-drop-overlay" aria-hidden="true">
          <Upload size={28} />
          <span>{t('writing.dropHint')}</span>
        </div>
      )}

      {workModal && (
        <WorkFormModal
          mode={workModal.mode}
          initialWork={workModal.mode === 'edit' ? workModal.work : null}
          llm={llmSettings}
          projectInstructions={projectInstructions}
          onSubmit={handleSubmitWorkForm}
          onDelete={
            workModal.mode === 'edit' ? () => handleDeleteWork(workModal.work) : undefined
          }
          onClose={() => setWorkModal(null)}
        />
      )}

      {exportOpen && activeWorkDetail && (
        <ExportWorkModal
          detail={activeWorkDetail}
          sharedLore={sharedLore}
          activeChapter={activeChapter}
          onClose={() => setExportOpen(false)}
        />
      )}

      {importFiles && (
        <ImportWorkModal
          files={importFiles}
          activeWorkTitle={activeWorkDetail?.work.title}
          onConfirm={handleConfirmImport}
          onClose={() => setImportFiles(null)}
        />
      )}

      {moveOpen && activeWorkDetail && (
        <MoveToProjectModal
          itemName={activeWorkDetail.work.title}
          currentProjectId={projectId}
          note={sharedLore.length > 0 ? t('writing.sharedLoreMoveNote') : undefined}
          onMove={(pid, name) => void handleMoveWork(pid, name)}
          onClose={() => setMoveOpen(false)}
        />
      )}

      {copyOpen && activeWorkDetail && (
        <MoveToProjectModal
          mode="copy"
          itemName={activeWorkDetail.work.title}
          currentProjectId={projectId}
          note={sharedLore.length > 0 ? t('writing.sharedLoreMoveNote') : undefined}
          onMove={(pid, name) => void handleCopyWork(pid, name)}
          onClose={() => setCopyOpen(false)}
        />
      )}

      {manageProjectsOpen && activeWorkDetail && (
        <ProjectMembersModal
          itemName={activeWorkDetail.work.title}
          currentProjectId={projectId}
          initialProjectIds={activeWorkDetail.work.projectIds}
          note={
            sharedLore.length > 0
              ? `${t('workspace.addToProjectsNote')} ${t('writing.sharedLoreMoveNote')}`
              : undefined
          }
          onConfirm={(ids) => void handleSetWorkProjects(ids)}
          onClose={() => setManageProjectsOpen(false)}
        />
      )}

      {saveIncognitoOpen && activeWorkDetail && (
        <MoveToProjectModal
          itemName={activeWorkDetail.work.title}
          currentProjectId={null}
          includeCurrent
          title={t('workspace.saveToLibraryTitle')}
          onMove={(pid, name) => void handleSaveIncognitoToProject(pid, name)}
          onClose={() => setSaveIncognitoOpen(false)}
        />
      )}
    </div>
  );
};
