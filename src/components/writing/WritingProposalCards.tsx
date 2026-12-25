import React, { useMemo, useState } from 'react';
import {
  BookMarked,
  Check,
  ChevronRight,
  Compass,
  FilePlus2,
  ListPlus,
  RefreshCw,
  Settings2,
  Wand2,
} from 'lucide-react';
import { useT } from '../../utils/useI18n';
import {
  WritingChapterEditMode,
  WritingChapterEditProposal,
  WritingChapterProposalItem,
  WritingChoiceOption,
  WritingLoreProposalItem,
  WritingProposal,
  WritingWorkMetaProposal,
} from '../../utils/writingAi';
import { LORE_CATEGORY_KEYS } from '../../utils/writingHelpers';
import { WritingDiffPreview } from './WritingDiffPreview';

interface WritingProposalCardsProps {
  proposals: WritingProposal[];
  isBook: boolean;
  existingLoreTitles: string[];
  currentChapterContent: string;
  currentSynopsis: string;
  currentSelectionText: string;
  disabled?: boolean;
  onChooseOption: (option: WritingChoiceOption) => void;
  onUpsertLore: (entry: WritingLoreProposalItem) => Promise<'created' | 'updated' | false>;
  onApplyChapter: (
    item: WritingChapterProposalItem,
    mode: 'create' | 'synopsis',
  ) => Promise<boolean>;
  onApplyWorkMeta: (meta: WritingWorkMetaProposal) => Promise<boolean>;
  onApplyChapterEdit: (edit: WritingChapterEditProposal) => Promise<boolean>;
}

const EDIT_MODE_KEYS: Record<
  WritingChapterEditMode,
  | 'writing.aiEditModeSelection'
  | 'writing.aiEditModePassage'
  | 'writing.aiEditModeAppend'
  | 'writing.aiEditModeReplaceAll'
  | 'writing.aiEditModeSynopsis'
> = {
  replace_selection: 'writing.aiEditModeSelection',
  replace_passage: 'writing.aiEditModePassage',
  append: 'writing.aiEditModeAppend',
  replace_all: 'writing.aiEditModeReplaceAll',
  update_synopsis: 'writing.aiEditModeSynopsis',
};

export const WritingProposalCards: React.FC<WritingProposalCardsProps> = ({
  proposals,
  isBook,
  existingLoreTitles,
  currentChapterContent,
  currentSynopsis,
  currentSelectionText,
  disabled = false,
  onChooseOption,
  onUpsertLore,
  onApplyChapter,
  onApplyWorkMeta,
  onApplyChapterEdit,
}) => {
  const { t } = useT();
  const [appliedKeys, setAppliedKeys] = useState<Record<string, boolean>>({});
  const [chosenMap, setChosenMap] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const normalizedExisting = useMemo(
    () => new Set(existingLoreTitles.map((s) => s.trim().toLowerCase()).filter(Boolean)),
    [existingLoreTitles],
  );

  const markApplied = (key: string) => {
    setAppliedKeys((prev) => ({ ...prev, [key]: true }));
  };

  const handleLoreClick = async (key: string, entry: WritingLoreProposalItem) => {
    if (busyKey || appliedKeys[key]) return;
    setBusyKey(key);
    try {
      const result = await onUpsertLore(entry);
      if (result) markApplied(key);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLoreAll = async (propId: string, entries: WritingLoreProposalItem[]) => {
    if (busyKey) return;
    setBusyKey(`${propId}-all`);
    try {
      for (const [idx, entry] of entries.entries()) {
        const key = `${propId}-lore-${idx}`;
        if (appliedKeys[key]) continue;
        const ok = await onUpsertLore(entry);
        if (ok) markApplied(key);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleChapterClick = async (
    key: string,
    item: WritingChapterProposalItem,
    mode: 'create' | 'synopsis',
  ) => {
    if (busyKey || appliedKeys[key]) return;
    setBusyKey(key);
    try {
      const ok = await onApplyChapter(item, mode);
      if (ok) markApplied(key);
    } finally {
      setBusyKey(null);
    }
  };

  const handleChaptersAll = async (propId: string, chapters: WritingChapterProposalItem[]) => {
    if (busyKey) return;
    setBusyKey(`${propId}-chap-all`);
    try {
      for (const [idx, ch] of chapters.entries()) {
        const key = `${propId}-chap-${idx}-create`;
        if (appliedKeys[key]) continue;
        const ok = await onApplyChapter(ch, 'create');
        if (ok) markApplied(key);
      }
    } finally {
      setBusyKey(null);
    }
  };

  if (proposals.length === 0) return null;

  return (
    <div className="writing-proposals-stack">
      {proposals.map((prop) => {
        if (prop.kind === 'choices') {
          const pickedId = chosenMap[prop.id];
          return (
            <div key={prop.id} className="writing-proposal-section">
              <div className="writing-proposal-head">
                <Compass size={12} />
                <span>{prop.prompt || t('writing.aiProposalChoices')}</span>
              </div>
              <div className="writing-choice-list">
                {prop.options.map((opt) => {
                  const chosen = pickedId === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`writing-choice-card ${chosen ? 'is-chosen' : ''}`}
                      disabled={disabled || Boolean(pickedId)}
                      onClick={() => {
                        setChosenMap((prev) => ({ ...prev, [prop.id]: opt.id }));
                        onChooseOption(opt);
                      }}
                    >
                      <div className="writing-choice-main">
                        <span className="writing-choice-title">{opt.title}</span>
                        {opt.description && (
                          <span className="writing-choice-desc">{opt.description}</span>
                        )}
                      </div>
                      <span className="writing-choice-arrow">
                        {chosen ? <Check size={13} /> : <ChevronRight size={13} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        }

        if (prop.kind === 'lore') {
          const pendingCount = prop.entries.filter(
            (_, idx) => !appliedKeys[`${prop.id}-lore-${idx}`],
          ).length;
          return (
            <div key={prop.id} className="writing-proposal-section">
              <div className="writing-proposal-head">
                <BookMarked size={12} />
                <span>{t('writing.aiProposalLore')}</span>
                {prop.entries.length > 1 && pendingCount > 0 && (
                  <button
                    type="button"
                    className="writing-link-btn writing-proposal-head-action"
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleLoreAll(prop.id, prop.entries)}
                  >
                    {t('writing.aiApplyAll')}
                  </button>
                )}
              </div>
              <div className="writing-proposal-card-list">
                {prop.entries.map((entry, idx) => {
                  const key = `${prop.id}-lore-${idx}`;
                  const applied = Boolean(appliedKeys[key]);
                  const exists = normalizedExisting.has(entry.title.trim().toLowerCase());
                  return (
                    <div key={key} className="writing-proposal-card">
                      <div className="writing-proposal-card-top">
                        <span className="writing-lore-badge">
                          {t(LORE_CATEGORY_KEYS[entry.category])}
                        </span>
                        <span className="writing-proposal-card-title">{entry.title}</span>
                      </div>
                      {entry.aliases && (
                        <div className="writing-proposal-card-alias">{entry.aliases}</div>
                      )}
                      {entry.content && (
                        <div className="writing-proposal-card-body">{entry.content}</div>
                      )}
                      <div className="writing-proposal-card-actions">
                        <button
                          type="button"
                          className={`writing-apply-btn ${applied ? '' : 'is-primary'}`}
                          disabled={applied || Boolean(busyKey)}
                          onClick={() => void handleLoreClick(key, entry)}
                        >
                          {applied ? (
                            <Check size={11} />
                          ) : exists ? (
                            <RefreshCw size={11} />
                          ) : (
                            <BookMarked size={11} />
                          )}
                          <span>
                            {applied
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
              </div>
            </div>
          );
        }

        if (prop.kind === 'chapters') {
          const pendingCount = prop.chapters.filter(
            (_, idx) => !appliedKeys[`${prop.id}-chap-${idx}-create`],
          ).length;
          return (
            <div key={prop.id} className="writing-proposal-section">
              <div className="writing-proposal-head">
                <FilePlus2 size={12} />
                <span>{t('writing.aiProposalChapters')}</span>
                {isBook && prop.chapters.length > 1 && pendingCount > 0 && (
                  <button
                    type="button"
                    className="writing-link-btn writing-proposal-head-action"
                    disabled={Boolean(busyKey)}
                    onClick={() => void handleChaptersAll(prop.id, prop.chapters)}
                  >
                    {t('writing.aiApplyAll')}
                  </button>
                )}
              </div>
              <div className="writing-proposal-card-list">
                {prop.chapters.map((ch, idx) => {
                  const createKey = `${prop.id}-chap-${idx}-create`;
                  const synKey = `${prop.id}-chap-${idx}-syn`;
                  const created = Boolean(appliedKeys[createKey]);
                  const synApplied = Boolean(appliedKeys[synKey]);
                  return (
                    <div key={createKey} className="writing-proposal-card">
                      <div className="writing-proposal-card-title">{ch.title}</div>
                      {ch.synopsis && (
                        <div className="writing-proposal-card-body">{ch.synopsis}</div>
                      )}
                      <div className="writing-proposal-card-actions">
                        {isBook && (
                          <button
                            type="button"
                            className={`writing-apply-btn ${created ? '' : 'is-primary'}`}
                            disabled={created || Boolean(busyKey)}
                            onClick={() => void handleChapterClick(createKey, ch, 'create')}
                          >
                            {created ? <Check size={11} /> : <FilePlus2 size={11} />}
                            <span>
                              {created ? t('writing.aiApplied') : t('writing.aiApplyNewChapter')}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="writing-apply-btn"
                          disabled={synApplied || Boolean(busyKey)}
                          onClick={() => void handleChapterClick(synKey, ch, 'synopsis')}
                        >
                          {synApplied ? <Check size={11} /> : <ListPlus size={11} />}
                          <span>
                            {synApplied ? t('writing.aiApplied') : t('writing.aiApplySynopsis')}
                          </span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        }

        if (prop.kind === 'work_meta') {
          const key = `${prop.id}-meta`;
          const applied = Boolean(appliedKeys[key]);
          const { meta } = prop;
          return (
            <div key={prop.id} className="writing-proposal-section">
              <div className="writing-proposal-head">
                <Settings2 size={12} />
                <span>{t('writing.aiProposalWorkMeta')}</span>
              </div>
              <div className="writing-proposal-card">
                {meta.title && (
                  <div className="writing-meta-diff-row">
                    <span className="writing-meta-diff-label">{t('writing.aiMetaTitle')}</span>
                    <span>{meta.title}</span>
                  </div>
                )}
                {meta.summary && (
                  <div className="writing-meta-diff-row">
                    <span className="writing-meta-diff-label">{t('writing.aiMetaSummary')}</span>
                    <span>{meta.summary}</span>
                  </div>
                )}
                {meta.tags && meta.tags.length > 0 && (
                  <div className="writing-meta-diff-row">
                    <span className="writing-meta-diff-label">{t('writing.aiMetaTags')}</span>
                    <span>{meta.tags.map((tag) => `#${tag}`).join(' ')}</span>
                  </div>
                )}
                {meta.stylePrompt && (
                  <div className="writing-meta-diff-row">
                    <span className="writing-meta-diff-label">{t('writing.aiMetaStyle')}</span>
                    <span>{meta.stylePrompt}</span>
                  </div>
                )}
                <div className="writing-proposal-card-actions">
                  <button
                    type="button"
                    className={`writing-apply-btn ${applied ? '' : 'is-primary'}`}
                    disabled={applied || Boolean(busyKey)}
                    onClick={async () => {
                      setBusyKey(key);
                      try {
                        const ok = await onApplyWorkMeta(meta);
                        if (ok) markApplied(key);
                      } finally {
                        setBusyKey(null);
                      }
                    }}
                  >
                    <Check size={11} />
                    <span>{applied ? t('writing.aiApplied') : t('writing.aiApplyWorkMeta')}</span>
                  </button>
                </div>
              </div>
            </div>
          );
        }

        // chapter_edit
        const editKey = `${prop.id}-edit`;
        const applied = Boolean(appliedKeys[editKey]);
        const { edit } = prop;
        const diffBefore =
          edit.originalText ??
          (edit.mode === 'update_synopsis'
            ? currentSynopsis
            : edit.mode === 'replace_selection'
              ? currentSelectionText
              : edit.mode === 'replace_all'
                ? currentChapterContent
                : '');
        const showDiff = Boolean(diffBefore.trim()) && edit.mode !== 'append';

        return (
          <div key={prop.id} className="writing-proposal-section">
            <div className="writing-proposal-head">
              <Wand2 size={12} />
              <span>{t('writing.aiProposalEdit')}</span>
              <span className="writing-lore-badge">{t(EDIT_MODE_KEYS[edit.mode])}</span>
            </div>
            <div className="writing-proposal-card">
              {edit.reason && <div className="writing-proposal-card-reason">{edit.reason}</div>}
              {showDiff ? (
                <WritingDiffPreview before={diffBefore} after={edit.newText} />
              ) : (
                <div className="writing-proposal-card-body">{edit.newText}</div>
              )}
              <div className="writing-proposal-card-actions">
                <button
                  type="button"
                  className={`writing-apply-btn ${applied ? '' : 'is-primary'}`}
                  disabled={applied || Boolean(busyKey)}
                  onClick={async () => {
                    setBusyKey(editKey);
                    try {
                      const ok = await onApplyChapterEdit(edit);
                      if (ok) markApplied(editKey);
                    } finally {
                      setBusyKey(null);
                    }
                  }}
                >
                  <Check size={11} />
                  <span>{applied ? t('writing.aiApplied') : t('writing.aiApply')}</span>
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
