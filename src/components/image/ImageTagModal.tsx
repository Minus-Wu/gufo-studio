import React, { useEffect, useState } from 'react';
import { Plus, Tag, X } from 'lucide-react';
import { hasTag, mergeTags, normalizeTagList, parseTagInput } from '../../utils/imageTags';
import { isImeComposing } from '../../utils/keyboard';
import { useT } from '../../utils/useI18n';

interface ImageTagModalBaseProps {
  availableTags: string[];
  onClose: () => void;
}

interface SingleImageTagModalProps extends ImageTagModalBaseProps {
  mode: 'single';
  itemName: string;
  initialTags: string[];
  onSave: (tags: string[]) => Promise<void> | void;
}

interface BatchImageTagModalProps extends ImageTagModalBaseProps {
  mode: 'batch';
  itemCount: number;
  existingTags: string[];
  onApply: (addTags: string[], removeTags: string[]) => Promise<void> | void;
}

export type ImageTagModalProps = SingleImageTagModalProps | BatchImageTagModalProps;

export const ImageTagModal: React.FC<ImageTagModalProps> = (props) => {
  const { availableTags, onClose } = props;
  const { t } = useT();
  const [inputValue, setInputValue] = useState('');
  const [tags, setTags] = useState<string[]>(() =>
    props.mode === 'single' ? normalizeTagList(props.initialTags) : [],
  );
  const [removeTags, setRemoveTags] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);

  const modalTitle =
    props.mode === 'single' ? t('image.editTags') : t('image.batchTagsTitle');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const addParsed = (raw: string) => {
    const parsed = parseTagInput(raw);
    if (parsed.length === 0) return;
    setTags((prev) => mergeTags(prev, parsed));
    setRemoveTags((prev) =>
      prev.filter((item) => !parsed.some((p) => p.toLowerCase() === item.toLowerCase())),
    );
    setInputValue('');
  };

  const toggleSuggestedTag = (tag: string) => {
    if (hasTag(tags, tag)) {
      setTags((prev) => prev.filter((item) => item.toLowerCase() !== tag.toLowerCase()));
    } else {
      setTags((prev) => mergeTags(prev, [tag]));
      setRemoveTags((prev) => prev.filter((item) => item.toLowerCase() !== tag.toLowerCase()));
    }
  };

  const toggleRemoveExisting = (tag: string) => {
    setRemoveTags((prev) =>
      hasTag(prev, tag)
        ? prev.filter((item) => item.toLowerCase() !== tag.toLowerCase())
        : [...prev, tag],
    );
  };

  const handleSubmit = async () => {
    if (isSaving) return;
    const pending = parseTagInput(inputValue);
    const finalTags = pending.length > 0 ? mergeTags(tags, pending) : tags;
    const finalRemove = removeTags.filter(
      (item) => !finalTags.some((added) => added.toLowerCase() === item.toLowerCase()),
    );

    setIsSaving(true);
    try {
      if (props.mode === 'single') {
        await props.onSave(finalTags);
      } else {
        await props.onApply(finalTags, finalRemove);
      }
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  const suggestions = availableTags.filter((tag) => !hasTag(tags, tag));

  return (
    <div className="confirm-modal-backdrop" onClick={onClose}>
      <div
        className="confirm-modal image-tag-modal"
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="confirm-modal-header">
          <Tag size={18} color="var(--text-sky)" />
          <h3>{modalTitle}</h3>
        </div>

        <p className="confirm-modal-body image-tag-modal-subtitle">
          {props.mode === 'single'
            ? props.itemName
            : t('image.batchMoveItemName', { count: props.itemCount })}
        </p>

        <div className="image-tag-input-row">
          <input
            type="text"
            className="form-input"
            autoFocus
            value={inputValue}
            disabled={isSaving}
            placeholder={t('image.tagInputPlaceholder')}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeComposing(e)) {
                e.preventDefault();
                addParsed(inputValue);
              }
            }}
          />
          <button
            type="button"
            className="btn-secondary-sm"
            disabled={isSaving || !inputValue.trim()}
            onClick={() => addParsed(inputValue)}
          >
            <Plus size={13} />
            {t('image.tagAdd')}
          </button>
        </div>

        <div className="image-tag-section">
          <span className="image-tag-section-label">
            {props.mode === 'single' ? t('image.tagCurrent') : t('image.tagBatchAddSection')}
          </span>
          {tags.length > 0 ? (
            <div className="image-tag-list">
              {tags.map((tag) => (
                <span key={tag} className="image-tag-pill">
                  #{tag}
                  <button
                    type="button"
                    className="image-tag-pill-remove"
                    aria-label={t('image.tagRemoveAria', { tag })}
                    disabled={isSaving}
                    onClick={() =>
                      setTags((prev) =>
                        prev.filter((item) => item.toLowerCase() !== tag.toLowerCase()),
                      )
                    }
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <span className="image-tag-empty">{t('image.tagEmpty')}</span>
          )}
        </div>

        {props.mode === 'batch' && props.existingTags.length > 0 && (
          <div className="image-tag-section">
            <span className="image-tag-section-label">{t('image.tagBatchRemoveSection')}</span>
            <div className="image-tag-list">
              {props.existingTags.map((tag) => {
                const marked = hasTag(removeTags, tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    className={`image-tag-suggestion ${marked ? 'is-removing' : ''}`}
                    aria-pressed={marked}
                    disabled={isSaving}
                    onClick={() => toggleRemoveExisting(tag)}
                  >
                    {marked ? `− #${tag}` : `#${tag}`}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {suggestions.length > 0 && (
          <div className="image-tag-section">
            <span className="image-tag-section-label">{t('image.tagSuggestions')}</span>
            <div className="image-tag-list">
              {suggestions.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="image-tag-suggestion"
                  disabled={isSaving}
                  onClick={() => toggleSuggestedTag(tag)}
                >
                  + #{tag}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="confirm-modal-actions">
          <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isSaving}
            onClick={() => void handleSubmit()}
          >
            {props.mode === 'single' ? t('image.tagSave') : t('image.tagApply')}
          </button>
        </div>
      </div>
    </div>
  );
};
