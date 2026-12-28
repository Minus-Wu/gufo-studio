import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  BookCopy,
  BookMarked,
  BookOpen,
  Check,
  FileText,
  Loader2,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  LoreCategory,
  WritingChapter,
  WritingLoreCard,
  WritingLoreEntry,
  WritingSearchHit,
  WritingSharedLoreEntry,
  WritingWorkDetail,
  WritingWorkKind,
  WritingWorkSummary,
} from '../../types';
import { useEnvironmentWork } from '../../utils/environmentWork';
import { formatRelativeTime } from '../../utils/formatTime';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';
import { isSharedAcrossProjects } from '../../utils/projectMembers';
import {
  buildLoreBrainstormPrompt,
  buildPlanChaptersPrompt,
  isWritingEngineReady,
  normalizeLoreTitle,
  parseChapterPlanResponse,
  parseLoreProposalResponse,
  streamWritingLlm,
  WRITING_TOOL_PROPOSE_CHAPTERS,
  WRITING_TOOL_PROPOSE_LORE,
  WritingChapterProposalItem,
  WritingLlmSettings,
  WritingLoreProposalItem,
} from '../../utils/writingAi';
import {
  computeTextStats,
  LORE_CATEGORIES,
  LORE_CATEGORY_KEYS,
  WRITING_STATUS_KEYS,
} from '../../utils/writingHelpers';
import { useToast } from '../ToastProvider';

export type WritingSidebarTab = 'works' | 'chapters' | 'lore' | 'search';
/** 設定卡屬於目前作品，或同專案共用。 */
export type LoreScope = 'work' | 'shared';

interface WritingSidebarProps {
  tab: WritingSidebarTab;
  onTabChange: (tab: WritingSidebarTab) => void;
  works: WritingWorkSummary[];
  activeWorkDetail: WritingWorkDetail | null;
  activeChapterId: string | null;
  activeLoreId: string | null;
  loadingWorks: boolean;
  searchQuery: string;
  searchHits: WritingSearchHit[];
  isSearching: boolean;
  llm?: WritingLlmSettings;
  systemPrompt?: string;
  onSearchQueryChange: (q: string) => void;
  onRunSearch: (q: string) => void;
  onSelectWork: (workId: string) => void;
  onEditWork: (workId: string) => void;
  onCreateWork: () => void;
  onImportFiles: () => void;
  onSelectChapter: (chapterId: string) => void;
  onCreateChapter: () => void;
  onCreateChapterProposal?: (item: WritingChapterProposalItem) => Promise<boolean>;
  onMoveChapter: (chapter: WritingChapter, direction: -1 | 1) => void;
  onDeleteChapter: (chapter: WritingChapter) => void;
  onConvertToBook: () => void;
  onSelectLore: (loreId: string) => void;
  onCreateLore: (category: LoreCategory) => void;
  onUpsertLoreProposal?: (
    entry: WritingLoreProposalItem,
    scope: LoreScope,
  ) => Promise<'created' | 'updated' | false>;
  onDeleteLore: (lore: WritingLoreEntry) => void;
  sharedLore: WritingSharedLoreEntry[];
  loreScope: LoreScope;
  /** 共用設定集所屬的專案名稱。 */
  scopeName: string;
  /** 無痕模式只能檢視共用設定集。 */
  sharedReadOnly: boolean;
  onLoreScopeChange: (scope: LoreScope) => void;
  onCreateSharedLore: (category: LoreCategory) => void;
  onDeleteSharedLore: (lore: WritingLoreCard) => void;
  /** 移到共用設定集；無痕作品不提供。 */
  onShareLore?: (lore: WritingLoreCard) => void;
  onCopySharedLore: (lore: WritingLoreCard) => void;
  onOpenSearchHit: (hit: WritingSearchHit) => void;
}

export const WritingSidebar: React.FC<WritingSidebarProps> = ({
  tab,
  onTabChange,
  works,
  activeWorkDetail,
  activeChapterId,
  activeLoreId,
  loadingWorks,
  searchQuery,
  searchHits,
  isSearching,
  llm,
  systemPrompt = '',
  onSearchQueryChange,
  onRunSearch,
  onSelectWork,
  onEditWork,
  onCreateWork,
  onImportFiles,
  onSelectChapter,
  onCreateChapter,
  onCreateChapterProposal,
  onMoveChapter,
  onDeleteChapter,
  onConvertToBook,
  onSelectLore,
  onCreateLore,
  onUpsertLoreProposal,
  onDeleteLore,
  sharedLore,
  loreScope,
  scopeName,
  sharedReadOnly,
  onLoreScopeChange,
  onCreateSharedLore,
  onDeleteSharedLore,
  onShareLore,
  onCopySharedLore,
  onOpenSearchHit,
}) => {
  const { t } = useT();
  const toast = useToast();
  const [kindFilter, setKindFilter] = useState<'all' | WritingWorkKind>('all');
  const [workFilter, setWorkFilter] = useState('');
  const [loreFilter, setLoreFilter] = useState<'all' | LoreCategory>('all');

  // 側欄內嵌 AI 章節規劃
  const [chapterAiOpen, setChapterAiOpen] = useState(false);
  const [chapterAiPrompt, setChapterAiPrompt] = useState('');
  const [chapterAiBusy, setChapterAiBusy] = useState(false);
  const [chapterAiNotice, setChapterAiNotice] = useState<string | null>(null);
  const [chapterProposals, setChapterProposals] = useState<
    Array<WritingChapterProposalItem & { checked: boolean; added: boolean }>
  >([]);

  // 側欄內嵌 AI 設定集抽取／發想
  const [loreAiOpen, setLoreAiOpen] = useState(false);
  const [loreAiPrompt, setLoreAiPrompt] = useState('');
  const [loreAiBusy, setLoreAiBusy] = useState(false);
  const [loreAiNotice, setLoreAiNotice] = useState<string | null>(null);
  const [loreProposals, setLoreProposals] = useState<
    Array<WritingLoreProposalItem & { applied: boolean }>
  >([]);

  const sidebarAbortRef = useRef<AbortController | null>(null);
  useEnvironmentWork(chapterAiBusy || loreAiBusy);
  const engineReady = llm ? isWritingEngineReady(llm.status, llm.modelFamily) : false;

  useEffect(() => {
    return () => {
      sidebarAbortRef.current?.abort();
      sidebarAbortRef.current = null;
    };
  }, []);

  const filteredWorks = useMemo(() => {
    const q = workFilter.trim().toLowerCase();
    return works.filter((w) => {
      if (kindFilter !== 'all' && w.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        w.title.toLowerCase().includes(q) ||
        w.summary.toLowerCase().includes(q) ||
        w.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [works, kindFilter, workFilter]);

  const sortedChapters = useMemo(() => {
    if (!activeWorkDetail) return [];
    return [...activeWorkDetail.chapters].sort((a, b) => a.seq - b.seq);
  }, [activeWorkDetail]);

  const isShared = loreScope === 'shared';
  const canEditLore = !(isShared && sharedReadOnly);
  const workLore = activeWorkDetail?.lore;

  const filteredLore = useMemo(() => {
    const matches = (entry: WritingLoreCard) =>
      loreFilter === 'all' || entry.category === loreFilter;
    return {
      work: (workLore ?? []).filter(matches),
      shared: sharedLore.filter(matches),
    };
  }, [loreFilter, sharedLore, workLore]);

  const workLoreTitles = useMemo(
    () => new Set((workLore ?? []).map((l) => normalizeLoreTitle(l.title)).filter(Boolean)),
    [workLore],
  );
  const existingLoreSet = useMemo(
    () =>
      isShared
        ? new Set(sharedLore.map((l) => normalizeLoreTitle(l.title)).filter(Boolean))
        : workLoreTitles,
    [isShared, sharedLore, workLoreTitles],
  );

  const isBook = activeWorkDetail?.work.kind === 'book';

  const stopSidebarAi = () => {
    sidebarAbortRef.current?.abort();
    sidebarAbortRef.current = null;
    setChapterAiBusy(false);
    setLoreAiBusy(false);
  };

  const runPlanChapters = async () => {
    if (!llm || !activeWorkDetail || chapterAiBusy) return;
    if (!engineReady) {
      toast.warning(t('writing.aiEngineNeedStart'));
      return;
    }
    sidebarAbortRef.current?.abort();
    const controller = new AbortController();
    sidebarAbortRef.current = controller;

    setChapterAiBusy(true);
    setChapterAiNotice(null);
    setChapterProposals([]);
    try {
      const prompt = buildPlanChaptersPrompt(
        sortedChapters.map((c) => c.title),
        chapterAiPrompt,
        activeWorkDetail.work.format,
      );
      const res = await streamWritingLlm({
        llm,
        messages: [
          ...(systemPrompt.trim() ? [{ role: 'system' as const, content: systemPrompt }] : []),
          { role: 'user', content: prompt },
        ],
        tools: [WRITING_TOOL_PROPOSE_CHAPTERS],
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const items = parseChapterPlanResponse(res.content, res.toolCalls);
      if (items.length === 0) {
        setChapterAiNotice(t('writing.aiPlanChaptersEmpty'));
      } else {
        setChapterProposals(items.map((item) => ({ ...item, checked: true, added: false })));
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setChapterAiNotice(t('writing.aiFailed', { error: String(err) }));
      }
    } finally {
      if (sidebarAbortRef.current === controller) sidebarAbortRef.current = null;
      setChapterAiBusy(false);
    }
  };

  const applySelectedChapterProposals = async () => {
    if (!onCreateChapterProposal) return;
    let count = 0;
    const next = [...chapterProposals];
    for (let i = 0; i < next.length; i += 1) {
      if (!next[i].checked || next[i].added) continue;
      const ok = await onCreateChapterProposal(next[i]);
      if (ok) {
        next[i] = { ...next[i], added: true, checked: false };
        count += 1;
      }
    }
    setChapterProposals(next);
    if (count > 0) toast.success(t('writing.aiChaptersBatchToast', { count }));
  };

  const runLoreBrainstorm = async (mode: 'extract' | 'brainstorm') => {
    if (!llm || !activeWorkDetail || loreAiBusy) return;
    if (!engineReady) {
      toast.warning(t('writing.aiEngineNeedStart'));
      return;
    }
    sidebarAbortRef.current?.abort();
    const controller = new AbortController();
    sidebarAbortRef.current = controller;

    setLoreAiBusy(true);
    setLoreAiNotice(null);
    setLoreProposals([]);
    try {
      const prompt = buildLoreBrainstormPrompt(
        mode,
        [...new Set([...sharedLore, ...activeWorkDetail.lore].map((l) => l.title))],
        loreAiPrompt,
        activeWorkDetail.work.format,
      );
      const res = await streamWritingLlm({
        llm,
        messages: [
          ...(systemPrompt.trim() ? [{ role: 'system' as const, content: systemPrompt }] : []),
          { role: 'user', content: prompt },
        ],
        tools: [WRITING_TOOL_PROPOSE_LORE],
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const items = parseLoreProposalResponse(res.content, res.toolCalls);
      if (items.length === 0) {
        setLoreAiNotice(t('writing.aiLoreBrainstormEmpty'));
      } else {
        setLoreProposals(items.map((item) => ({ ...item, applied: false })));
      }
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setLoreAiNotice(t('writing.aiFailed', { error: String(err) }));
      }
    } finally {
      if (sidebarAbortRef.current === controller) sidebarAbortRef.current = null;
      setLoreAiBusy(false);
    }
  };

  const applyAllLoreProposals = async () => {
    if (!onUpsertLoreProposal) return;
    let count = 0;
    const next = [...loreProposals];
    for (let i = 0; i < next.length; i += 1) {
      if (next[i].applied) continue;
      const res = await onUpsertLoreProposal(next[i], loreScope);
      if (res) {
        next[i] = { ...next[i], applied: true };
        count += 1;
      }
    }
    setLoreProposals(next);
    if (count > 0) toast.success(t('writing.aiLoreBatchToast', { count }));
  };

  const checkedChapterCount = chapterProposals.filter((c) => c.checked && !c.added).length;
  const pendingLoreCount = loreProposals.filter((l) => !l.applied).length;

  return (
    <aside className="writing-sidebar" aria-label={t('workspace.writings')}>
      <div className="writing-sidebar-tabs" role="tablist">
        {(
          [
            ['works', 'writing.sidebarWorks'],
            ['chapters', 'writing.sidebarChapters'],
            ['lore', 'writing.sidebarLore'],
            ['search', 'writing.sidebarSearch'],
          ] as const
        ).map(([id, labelKey]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`writing-sidebar-tab ${tab === id ? 'active' : ''}`}
            onClick={() => onTabChange(id)}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>

      {tab === 'works' && (
        <div className="writing-sidebar-pane">
          <div className="writing-sidebar-toolbar">
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={onCreateWork}
            >
              <Plus size={12} />
              <span>{t('writing.newWork')}</span>
            </button>
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={onImportFiles}
            >
              <Upload size={12} />
              <span>{t('writing.importFiles')}</span>
            </button>
          </div>

          <div className="writing-sidebar-filter">
            <input
              type="text"
              className="form-input"
              value={workFilter}
              placeholder={t('writing.searchPlaceholder')}
              aria-label={t('writing.searchPlaceholder')}
              onChange={(e) => setWorkFilter(e.target.value)}
            />
            <div className="writing-filter-pills">
              {(
                [
                  ['all', 'writing.filterAll'],
                  ['book', 'writing.kindBookShort'],
                  ['article', 'writing.kindArticleShort'],
                ] as const
              ).map(([value, key]) => (
                <button
                  key={value}
                  type="button"
                  className={`writing-filter-pill ${kindFilter === value ? 'active' : ''}`}
                  aria-pressed={kindFilter === value}
                  onClick={() => setKindFilter(value)}
                >
                  {t(key)}
                </button>
              ))}
            </div>
          </div>

          <div className="writing-sidebar-list">
            {loadingWorks && <div className="writing-sidebar-hint">{t('common.loading')}</div>}
            {!loadingWorks && filteredWorks.length === 0 && (
              <div className="writing-sidebar-hint">{t('writing.emptyWorks')}</div>
            )}
            {filteredWorks.map((work) => {
              const active = activeWorkDetail?.work.id === work.id;
              return (
                <div
                  key={work.id}
                  className={`writing-chapter-row writing-work-row ${active ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className="writing-chapter-main"
                    onClick={() => onSelectWork(work.id)}
                  >
                    <div className="writing-list-card-head">
                      <span className="writing-list-card-title">
                        {work.pinned && <Pin size={11} className="writing-pin-icon" />}
                        {work.title}
                      </span>
                      <span className={`writing-kind-badge is-${work.kind}`}>
                        {work.kind === 'book'
                          ? t('writing.kindBookShort')
                          : t('writing.kindArticleShort')}
                      </span>
                    </div>
                    <div className="writing-list-card-meta">
                      <span>{t(WRITING_STATUS_KEYS[work.status])}</span>
                      {work.kind === 'book' && (
                        <span>{t('writing.chapterCount', { count: work.chapterCount })}</span>
                      )}
                      <span>{t('writing.statsChapter', { words: work.totalWords })}</span>
                      {isSharedAcrossProjects(work.projectIds) && (
                        <span
                          className="shared-project-badge"
                          title={t('workspace.sharedBadgeTooltip', {
                            count: work.projectIds!.length,
                          })}
                        >
                          {t('workspace.sharedBadge', { count: work.projectIds!.length })}
                        </span>
                      )}
                      <span className="writing-meta-time">
                        {formatRelativeTime(work.updatedAt)}
                      </span>
                    </div>
                  </button>
                  <div className="writing-row-actions">
                    <button
                      type="button"
                      className="writing-icon-btn"
                      title={t('writing.editWork')}
                      aria-label={t('writing.editWorkNamed', { title: work.title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onEditWork(work.id);
                      }}
                    >
                      <Pencil size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'chapters' && (
        <div className="writing-sidebar-pane">
          {!activeWorkDetail ? (
            <div className="writing-sidebar-hint">{t('writing.selectWorkPrompt')}</div>
          ) : isBook ? (
            <>
              <div className="writing-sidebar-toolbar">
                <button type="button" className="btn-secondary-sm" onClick={onCreateChapter}>
                  <Plus size={12} />
                  <span>{t('writing.newChapter')}</span>
                </button>
                {llm && onCreateChapterProposal && (
                  <button
                    type="button"
                    className={`writing-ai-mini-btn ${chapterAiOpen ? 'is-active' : ''}`}
                    aria-expanded={chapterAiOpen}
                    onClick={() => setChapterAiOpen((v) => !v)}
                  >
                    <Sparkles size={11} />
                    <span>{t('writing.aiPlanChaptersBtn')}</span>
                  </button>
                )}
              </div>

              {chapterAiOpen && llm && onCreateChapterProposal && (
                <div className="writing-sidebar-ai-box">
                  <div className="writing-sidebar-ai-input-row">
                    <input
                      type="text"
                      className="form-input"
                      value={chapterAiPrompt}
                      disabled={!engineReady || chapterAiBusy}
                      placeholder={t('writing.aiPlanChaptersPlaceholder')}
                      aria-label={t('writing.aiPlanChaptersPlaceholder')}
                      onChange={(e) => setChapterAiPrompt(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isImeComposing(e)) {
                          e.preventDefault();
                          void runPlanChapters();
                        }
                      }}
                    />
                    {chapterAiBusy ? (
                      <button
                        type="button"
                        className="writing-apply-btn"
                        onClick={stopSidebarAi}
                      >
                        <Square size={10} />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="writing-apply-btn is-primary"
                        disabled={!engineReady}
                        onClick={() => void runPlanChapters()}
                      >
                        {t('writing.aiPlanChaptersRun')}
                      </button>
                    )}
                  </div>
                  {!engineReady && (
                    <div className="writing-sidebar-ai-notice">{t('writing.aiEngineNeedStart')}</div>
                  )}
                  {chapterAiBusy && (
                    <div className="writing-sidebar-ai-notice">
                      <Loader2 size={11} className="spin-icon" /> {t('writing.aiGenerating')}
                    </div>
                  )}
                  {chapterAiNotice && (
                    <div className="writing-sidebar-ai-notice">{chapterAiNotice}</div>
                  )}
                  {chapterProposals.length > 0 && (
                    <div className="writing-sidebar-ai-results">
                      {chapterProposals.map((item, idx) => (
                        <div key={idx} className="writing-sidebar-prop-card">
                          <label className="writing-sidebar-prop-check">
                            <input
                              type="checkbox"
                              checked={item.checked}
                              disabled={item.added}
                              onChange={(e) =>
                                setChapterProposals((prev) =>
                                  prev.map((c, i) =>
                                    i === idx ? { ...c, checked: e.target.checked } : c,
                                  ),
                                )
                              }
                            />
                            <input
                              type="text"
                              className="writing-sidebar-prop-title-input"
                              value={item.title}
                              disabled={item.added}
                              onChange={(e) =>
                                setChapterProposals((prev) =>
                                  prev.map((c, i) =>
                                    i === idx ? { ...c, title: e.target.value } : c,
                                  ),
                                )
                              }
                            />
                          </label>
                          {item.synopsis && (
                            <div className="writing-sidebar-prop-body">{item.synopsis}</div>
                          )}
                          <div className="writing-sidebar-prop-actions">
                            <button
                              type="button"
                              className="writing-apply-btn"
                              disabled={item.added}
                              onClick={async () => {
                                const ok = await onCreateChapterProposal(item);
                                if (ok) {
                                  setChapterProposals((prev) =>
                                    prev.map((c, i) =>
                                      i === idx ? { ...c, added: true, checked: false } : c,
                                    ),
                                  );
                                }
                              }}
                            >
                              {item.added ? <Check size={10} /> : <Plus size={10} />}
                              <span>
                                {item.added
                                  ? t('writing.aiApplied')
                                  : t('writing.aiApplyNewChapter')}
                              </span>
                            </button>
                          </div>
                        </div>
                      ))}
                      <div className="writing-sidebar-ai-footer">
                        <button
                          type="button"
                          className="writing-apply-btn is-primary"
                          disabled={checkedChapterCount === 0}
                          onClick={() => void applySelectedChapterProposals()}
                        >
                          {t('writing.aiCreateSelectedChapters', { count: checkedChapterCount })}
                        </button>
                        <button
                          type="button"
                          className="writing-link-btn"
                          onClick={() => {
                            setChapterProposals([]);
                            setChapterAiNotice(null);
                          }}
                        >
                          {t('writing.aiClearSuggestions')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="writing-sidebar-list">
                {sortedChapters.length === 0 && (
                  <div className="writing-sidebar-hint">{t('writing.emptyChapters')}</div>
                )}
                {sortedChapters.map((chap, idx) => {
                  const selected = activeLoreId === null && activeChapterId === chap.id;
                  const stats = computeTextStats(chap.content);
                  return (
                    <div
                      key={chap.id}
                      className={`writing-chapter-row ${selected ? 'active' : ''}`}
                    >
                      <button
                        type="button"
                        className="writing-chapter-main"
                        onClick={() => onSelectChapter(chap.id)}
                      >
                        <div className="writing-chapter-title">{chap.title}</div>
                        <div className="writing-list-card-meta">
                          <span>{t(WRITING_STATUS_KEYS[chap.status])}</span>
                          <span>{t('writing.statsChapter', { words: stats.words })}</span>
                        </div>
                      </button>
                      <div className="writing-row-actions">
                        <button
                          type="button"
                          className="writing-icon-btn"
                          disabled={idx === 0}
                          title={t('writing.chapterMoveUp')}
                          aria-label={t('writing.chapterMoveUp')}
                          onClick={() => onMoveChapter(chap, -1)}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="writing-icon-btn"
                          disabled={idx === sortedChapters.length - 1}
                          title={t('writing.chapterMoveDown')}
                          aria-label={t('writing.chapterMoveDown')}
                          onClick={() => onMoveChapter(chap, 1)}
                        >
                          <ArrowDown size={12} />
                        </button>
                        <button
                          type="button"
                          className="writing-icon-btn danger"
                          disabled={sortedChapters.length <= 1}
                          title={
                            sortedChapters.length <= 1
                              ? t('writing.chapterMinOneHint')
                              : t('writing.chapterDelete')
                          }
                          aria-label={t('writing.chapterDelete')}
                          onClick={() => onDeleteChapter(chap)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="writing-sidebar-pane">
              <div className="writing-sidebar-list">
                {sortedChapters[0] && (
                  <button
                    type="button"
                    className={`writing-list-card ${activeLoreId === null ? 'active' : ''}`}
                    onClick={() => onSelectChapter(sortedChapters[0].id)}
                  >
                    <div className="writing-list-card-head">
                      <span className="writing-list-card-title">
                        <FileText size={12} /> {t('writing.articleBodyLabel')}
                      </span>
                    </div>
                    <div className="writing-list-card-meta">
                      <span>
                        {t('writing.statsChapter', {
                          words: computeTextStats(sortedChapters[0].content).words,
                        })}
                      </span>
                    </div>
                  </button>
                )}
                <div className="writing-sidebar-action-box">
                  <button type="button" className="btn btn-secondary" onClick={onConvertToBook}>
                    <BookOpen size={14} />
                    <span>{t('writing.convertToBook')}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'lore' && (
        <div className="writing-sidebar-pane">
          <div
            className="writing-lore-scope"
            role="group"
            aria-label={t('writing.loreScopeLabel')}
          >
            {(
              [
                ['work', 'writing.loreScopeWork', activeWorkDetail?.lore.length ?? 0],
                ['shared', 'writing.loreScopeShared', sharedLore.length],
              ] as const
            ).map(([id, labelKey, count]) => (
              <button
                key={id}
                type="button"
                className={`writing-lore-scope-btn ${loreScope === id ? 'active' : ''}`}
                aria-pressed={loreScope === id}
                disabled={id === 'work' && !activeWorkDetail}
                title={
                  id === 'work' && !activeWorkDetail ? t('writing.selectWorkPrompt') : undefined
                }
                onClick={() => onLoreScopeChange(id)}
              >
                {t(labelKey, { count })}
              </button>
            ))}
          </div>
          {isShared && (
            <div className="writing-lore-scope-hint">
              {t(sharedReadOnly ? 'writing.sharedLoreReadOnly' : 'writing.sharedLoreHint', {
                scope: scopeName,
              })}
            </div>
          )}

          {canEditLore && (
            <div className="writing-sidebar-toolbar">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => {
                  const category = loreFilter === 'all' ? 'character' : loreFilter;
                  if (isShared) onCreateSharedLore(category);
                  else onCreateLore(category);
                }}
              >
                <Plus size={12} />
                <span>{t('writing.loreAdd')}</span>
              </button>
              {activeWorkDetail && llm && onUpsertLoreProposal && (
                <button
                  type="button"
                  className={`writing-ai-mini-btn ${loreAiOpen ? 'is-active' : ''}`}
                  aria-expanded={loreAiOpen}
                  onClick={() => setLoreAiOpen((v) => !v)}
                >
                  <Sparkles size={11} />
                  <span>{t('writing.aiLoreBrainstormBtn')}</span>
                </button>
              )}
            </div>
          )}

          {activeWorkDetail && canEditLore && loreAiOpen && llm && onUpsertLoreProposal && (
            <div className="writing-sidebar-ai-box">
              <div className="writing-sidebar-ai-quick-row">
                <button
                  type="button"
                  className="writing-ai-mini-btn"
                  disabled={!engineReady || loreAiBusy}
                  onClick={() => void runLoreBrainstorm('extract')}
                >
                  <BookMarked size={11} />
                  <span>{t('writing.aiActExtractLore')}</span>
                </button>
              </div>
              <div className="writing-sidebar-ai-input-row">
                <input
                  type="text"
                  className="form-input"
                  value={loreAiPrompt}
                  disabled={!engineReady || loreAiBusy}
                  placeholder={t('writing.aiLoreBrainstormPlaceholder')}
                  aria-label={t('writing.aiLoreBrainstormPlaceholder')}
                  onChange={(e) => setLoreAiPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeComposing(e)) {
                      e.preventDefault();
                      void runLoreBrainstorm('brainstorm');
                    }
                  }}
                />
                {loreAiBusy ? (
                  <button
                    type="button"
                    className="writing-apply-btn"
                    onClick={stopSidebarAi}
                  >
                    <Square size={10} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="writing-apply-btn is-primary"
                    disabled={!engineReady}
                    onClick={() => void runLoreBrainstorm('brainstorm')}
                  >
                    {t('writing.aiLoreBrainstormRun')}
                  </button>
                )}
              </div>
              {!engineReady && (
                <div className="writing-sidebar-ai-notice">{t('writing.aiEngineNeedStart')}</div>
              )}
              {loreAiBusy && (
                <div className="writing-sidebar-ai-notice">
                  <Loader2 size={11} className="spin-icon" /> {t('writing.aiGenerating')}
                </div>
              )}
              {loreAiNotice && (
                <div className="writing-sidebar-ai-notice">{loreAiNotice}</div>
              )}
              {loreProposals.length > 0 && (
                <div className="writing-sidebar-ai-results">
                  {loreProposals.map((item, idx) => {
                    const exists = existingLoreSet.has(normalizeLoreTitle(item.title));
                    return (
                      <div key={idx} className="writing-sidebar-prop-card">
                        <div className="writing-proposal-card-top">
                          <span className="writing-lore-badge">
                            {t(LORE_CATEGORY_KEYS[item.category])}
                          </span>
                          <span className="writing-proposal-card-title">{item.title}</span>
                        </div>
                        {item.content && (
                          <div className="writing-sidebar-prop-body">{item.content}</div>
                        )}
                        <div className="writing-sidebar-prop-actions">
                          <button
                            type="button"
                            className={`writing-apply-btn ${item.applied ? '' : 'is-primary'}`}
                            disabled={item.applied}
                            onClick={async () => {
                              const res = await onUpsertLoreProposal(item, loreScope);
                              if (res) {
                                setLoreProposals((prev) =>
                                  prev.map((l, i) =>
                                    i === idx ? { ...l, applied: true } : l,
                                  ),
                                );
                              }
                            }}
                          >
                            {item.applied ? (
                              <Check size={10} />
                            ) : exists ? (
                              <RefreshCw size={10} />
                            ) : (
                              <Plus size={10} />
                            )}
                            <span>
                              {item.applied
                                ? t('writing.aiApplied')
                                : exists
                                  ? t('writing.aiApplyLoreUpdate')
                                  : t('writing.aiApplyLoreAdd')}
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  <div className="writing-sidebar-ai-footer">
                    {pendingLoreCount > 1 && (
                      <button
                        type="button"
                        className="writing-apply-btn is-primary"
                        onClick={() => void applyAllLoreProposals()}
                      >
                        {t('writing.aiApplyAll')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="writing-link-btn"
                      onClick={() => {
                        setLoreProposals([]);
                        setLoreAiNotice(null);
                      }}
                    >
                      {t('writing.aiClearSuggestions')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="writing-sidebar-filter">
            <div className="writing-filter-pills">
              <button
                type="button"
                className={`writing-filter-pill ${loreFilter === 'all' ? 'active' : ''}`}
                aria-pressed={loreFilter === 'all'}
                onClick={() => setLoreFilter('all')}
              >
                {t('writing.filterAll')}
              </button>
              {LORE_CATEGORIES.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  className={`writing-filter-pill ${loreFilter === cat ? 'active' : ''}`}
                  aria-pressed={loreFilter === cat}
                  onClick={() => setLoreFilter(cat)}
                >
                  {t(LORE_CATEGORY_KEYS[cat])}
                </button>
              ))}
            </div>
          </div>
          <div className="writing-sidebar-list">
            {filteredLore[loreScope].length === 0 && (
              <div className="writing-sidebar-hint">
                {t(isShared ? 'writing.emptySharedLore' : 'writing.emptyLore')}
              </div>
            )}
            {isShared &&
              filteredLore.shared.map((entry) => {
                const overridden = workLoreTitles.has(normalizeLoreTitle(entry.title));
                return (
                  <div
                    key={entry.id}
                    className={`writing-chapter-row ${activeLoreId === entry.id ? 'active' : ''}`}
                  >
                    <button
                      type="button"
                      className="writing-chapter-main"
                      onClick={() => onSelectLore(entry.id)}
                    >
                      <div className="writing-chapter-title">{entry.title}</div>
                      <div className="writing-list-card-meta">
                        <span className="writing-lore-badge">
                          {t(LORE_CATEGORY_KEYS[entry.category])}
                        </span>
                        {overridden ? (
                          <span title={t('writing.sharedLoreOverriddenHint')}>
                            {t('writing.sharedLoreOverridden')}
                          </span>
                        ) : (
                          entry.aliases && (
                            <span className="writing-lore-alias">{entry.aliases}</span>
                          )
                        )}
                      </div>
                    </button>
                    <div className="writing-row-actions">
                      {activeWorkDetail && !overridden && (
                        <button
                          type="button"
                          className="writing-icon-btn"
                          title={t('writing.loreCopyToWork')}
                          aria-label={t('writing.loreCopyToWork')}
                          onClick={() => onCopySharedLore(entry)}
                        >
                          <BookCopy size={12} />
                        </button>
                      )}
                      {!sharedReadOnly && (
                        <button
                          type="button"
                          className="writing-icon-btn danger"
                          title={t('writing.loreDelete')}
                          aria-label={t('writing.loreDelete')}
                          onClick={() => onDeleteSharedLore(entry)}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            {!isShared && filteredLore.work.map((entry) => {
              const selected = activeLoreId === entry.id;
              return (
                <div
                  key={entry.id}
                  className={`writing-chapter-row ${selected ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className="writing-chapter-main"
                    onClick={() => onSelectLore(entry.id)}
                  >
                    <div className="writing-chapter-title">{entry.title}</div>
                    <div className="writing-list-card-meta">
                      <span className="writing-lore-badge">
                        {t(LORE_CATEGORY_KEYS[entry.category])}
                      </span>
                      {entry.aliases && (
                        <span className="writing-lore-alias">{entry.aliases}</span>
                      )}
                    </div>
                  </button>
                  <div className="writing-row-actions">
                    {onShareLore && (
                      <button
                        type="button"
                        className="writing-icon-btn"
                        title={t('writing.loreShare')}
                        aria-label={t('writing.loreShare')}
                        onClick={() => onShareLore(entry)}
                      >
                        <Share2 size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="writing-icon-btn danger"
                      title={t('writing.loreDelete')}
                      aria-label={t('writing.loreDelete')}
                      onClick={() => onDeleteLore(entry)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'search' && (
        <div className="writing-sidebar-pane">
          <div className="writing-sidebar-filter">
            <div className="writing-search-input-wrap">
              <Search size={13} className="writing-search-icon" />
              <input
                type="text"
                className="form-input"
                value={searchQuery}
                placeholder={t('writing.fullSearchPlaceholder')}
                aria-label={t('writing.fullSearchPlaceholder')}
                onChange={(e) => onSearchQueryChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isImeComposing(e)) {
                    onRunSearch(searchQuery);
                  }
                }}
              />
            </div>
          </div>

          <div className="writing-sidebar-list">
            {!searchQuery.trim() && (
              <div className="writing-sidebar-hint">{t('writing.fullSearchHint')}</div>
            )}
            {searchQuery.trim() && isSearching && (
              <div className="writing-sidebar-hint">{t('common.loading')}</div>
            )}
            {searchQuery.trim() && !isSearching && searchHits.length === 0 && (
              <div className="writing-sidebar-hint">
                {t('writing.fullSearchEmpty', { query: searchQuery.trim() })}
              </div>
            )}
            {searchHits.map((hit) => (
              <button
                key={`${hit.targetKind}-${hit.targetId}`}
                type="button"
                className="writing-search-hit"
                onClick={() => onOpenSearchHit(hit)}
              >
                <div className="writing-search-hit-head">
                  <span
                    className={`writing-hit-badge is-${hit.targetKind === 'shared_lore' ? 'lore' : hit.targetKind}`}
                  >
                    {hit.targetKind === 'work'
                      ? t('writing.hitWork')
                      : hit.targetKind === 'chapter'
                        ? t('writing.hitChapter')
                        : hit.loreCategory
                          ? t(LORE_CATEGORY_KEYS[hit.loreCategory])
                          : t('writing.hitLore')}
                  </span>
                  <span className="writing-search-hit-title">{hit.targetTitle}</span>
                </div>
                <div className="writing-search-hit-work">
                  {hit.workId === null ? t('writing.sharedLoreName') : hit.workTitle}
                </div>
                <div className="writing-search-hit-snippet">{hit.snippet}</div>
              </button>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
};
