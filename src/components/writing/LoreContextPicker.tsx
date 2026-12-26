import React, { useState } from 'react';
import { WritingLoreCard } from '../../types';
import { useT } from '../../utils/useI18n';
import { LORE_CATEGORY_KEYS } from '../../utils/writingHelpers';

interface LoreContextPickerProps {
  labelKey: 'writing.aiCtxLore' | 'writing.aiCtxSharedLore';
  cards: WritingLoreCard[];
  included: boolean;
  excludedIds: string[];
  mentionedIds: Set<string>;
  /** 超過字數上限，只送出名稱的卡片。 */
  namesOnlyIds?: string[];
  onIncludedChange: (included: boolean) => void;
  onExcludedChange: (ids: string[]) => void;
}

/** AI 脈絡中的一組設定卡：整組開關，以及逐張挑選。 */
export const LoreContextPicker: React.FC<LoreContextPickerProps> = ({
  labelKey,
  cards,
  included,
  excludedIds,
  mentionedIds,
  namesOnlyIds = [],
  onIncludedChange,
  onExcludedChange,
}) => {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const excluded = new Set(excludedIds);
  const namesOnly = new Set(namesOnlyIds);
  if (cards.length === 0) return null;

  return (
    <div className="writing-ai-lore-ctx">
      <div className="writing-ai-lore-ctx-head">
        <label className="project-checkbox">
          <input
            type="checkbox"
            checked={included}
            onChange={(e) => onIncludedChange(e.target.checked)}
          />
          <span>
            {t(labelKey, {
              selected: cards.filter((l) => !excluded.has(l.id)).length,
              total: cards.length,
            })}
          </span>
        </label>
        <button type="button" className="writing-link-btn" onClick={() => setOpen((v) => !v)}>
          {t(open ? 'writing.aiHideLore' : 'writing.aiPickLore')}
        </button>
      </div>
      {included && namesOnly.size > 0 && (
        <div className="writing-ai-lore-limit">
          {t('writing.sharedLoreLimit', { count: namesOnly.size })}
        </div>
      )}
      {open && included && (
        <div className="writing-ai-lore-picker">
          {cards.map((entry) => (
            <label key={entry.id} className="writing-ai-lore-item">
              <input
                type="checkbox"
                checked={!excluded.has(entry.id)}
                onChange={() =>
                  onExcludedChange(
                    excluded.has(entry.id)
                      ? excludedIds.filter((id) => id !== entry.id)
                      : [...excludedIds, entry.id],
                  )
                }
              />
              <span>
                [{t(LORE_CATEGORY_KEYS[entry.category])}] {entry.title}
              </span>
              {namesOnly.has(entry.id) ? (
                <span className="writing-ai-mentioned-badge is-names-only">
                  {t('writing.sharedLoreNameOnly')}
                </span>
              ) : (
                mentionedIds.has(entry.id) && (
                  <span className="writing-ai-mentioned-badge">{t('writing.aiMentioned')}</span>
                )
              )}
            </label>
          ))}
        </div>
      )}
    </div>
  );
};
