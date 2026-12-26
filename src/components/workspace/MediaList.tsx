import React, { useEffect, useState } from 'react';
import { BookmarkPlus, ChevronUp, Copy, Download, FolderInput, Play, Trash2 } from 'lucide-react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { MediaItem } from '../../types';
import { formatRelativeTime } from '../../utils/formatTime';
import { downloadBlob, loadMediaAudio } from '../../utils/mediaItems';
import { useT } from '../../utils/useI18n';
import { useToast } from '../ToastProvider';
import { MoveToProjectModal } from './MoveToProjectModal';
import { OpenedMedia } from './useMediaItems';

/** 展開時才讀取音訊，收合即釋放。 */
const MediaPlayer: React.FC<{ item: MediaItem; autoPlay: boolean }> = ({ item, autoPlay }) => {
  const { t } = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    loadMediaAudio(item)
      .then((blob) => {
        if (cancelled) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
    // 清單重新讀取時會換成新的物件，內容不變時不可重新載入而中斷播放
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id]);

  if (error) return <div className="media-error">{t('media.loadFailed', { error })}</div>;
  if (!url) return <div className="media-loading">{t('media.loading')}</div>;
  return <audio controls autoPlay={autoPlay} src={url} />;
};

interface MediaListProps {
  items: MediaItem[];
  opened: OpenedMedia | null;
  onOpen: (opened: OpenedMedia | null) => void;
  onDelete?: (item: MediaItem) => void;
  onMove?: (item: MediaItem, projectId: string | null, projectName: string) => void;
  onCopy?: (item: MediaItem, projectId: string | null, projectName: string) => void;
  onSaveToLibrary?: (item: MediaItem, projectId: string | null, projectName: string) => void;
  renderActions?: (item: MediaItem) => React.ReactNode;
}

export const MediaList: React.FC<MediaListProps> = ({
  items,
  opened,
  onOpen,
  onDelete,
  onMove,
  onCopy,
  onSaveToLibrary,
  renderActions,
}) => {
  const { t } = useT();
  const toast = useToast();
  const hasProjects = useWorkspaceStore((s) => s.projects.length > 0);
  const [moving, setMoving] = useState<MediaItem | null>(null);
  const [copying, setCopying] = useState<MediaItem | null>(null);
  const [saving, setSaving] = useState<MediaItem | null>(null);

  const handleDownload = async (item: MediaItem) => {
    try {
      downloadBlob(await loadMediaAudio(item), `gufo-${item.id}.${item.format}`);
    } catch (err: unknown) {
      toast.error(t('media.loadFailed', { error: String(err) }));
    }
  };

  return (
    <div className="media-list">
      {items.map((item) => {
        const isOpen = opened?.id === item.id;
        const { voice, lyrics, seed, truncated } = item.details;
        const meta = [
          voice,
          item.format ? item.format.toUpperCase() : t('media.scoreOnly'),
          `${(item.elapsedMs / 1000).toFixed(1)}s`,
          seed != null && `Seed ${seed}`,
          formatRelativeTime(item.createdAt),
        ].filter(Boolean);
        return (
          <div key={item.id} className={`audio-history-item ${isOpen ? 'active' : ''}`}>
            <div className={isOpen ? 'media-full-text' : 'audio-history-text'} title={item.prompt}>
              {item.prompt}
            </div>
            <div className="audio-history-meta">
              <span>
                {meta.join(' · ')}
                {truncated && <span className="media-badge">{t('music.truncatedBadge')}</span>}
                {item.unsaved &&
                  (item.persisted ? (
                    <span className="media-badge is-saved">{t('workspace.savedBadge')}</span>
                  ) : (
                    <span className="media-badge">{t('media.unsaved')}</span>
                  ))}
              </span>
              <div className="media-actions">
                {renderActions?.(item)}
                {onSaveToLibrary && item.unsaved && !item.persisted && (
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => {
                      if (hasProjects) setSaving(item);
                      else onSaveToLibrary(item, null, t('workspace.general'));
                    }}
                    title={t('workspace.saveToLibraryHint')}
                    aria-label={t('workspace.saveToLibrary')}
                  >
                    <BookmarkPlus size={12} />
                  </button>
                )}
                {item.format && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      aria-expanded={isOpen}
                      onClick={() => onOpen(isOpen ? null : { id: item.id, autoPlay: true })}
                      title={t(isOpen ? 'media.collapse' : 'media.play')}
                      aria-label={t(isOpen ? 'media.collapse' : 'media.play')}
                    >
                      {isOpen ? <ChevronUp size={12} /> : <Play size={12} />}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary-sm"
                      onClick={() => void handleDownload(item)}
                      title={t('media.download')}
                      aria-label={t('media.download')}
                    >
                      <Download size={12} />
                    </button>
                  </>
                )}
                {onMove && hasProjects && !item.unsaved && (
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => setMoving(item)}
                    title={t('workspace.move')}
                    aria-label={t('workspace.move')}
                  >
                    <FolderInput size={12} />
                  </button>
                )}
                {onCopy && hasProjects && !item.unsaved && (
                  <button
                    type="button"
                    className="btn-secondary-sm"
                    onClick={() => setCopying(item)}
                    title={t('workspace.copy')}
                    aria-label={t('workspace.copy')}
                  >
                    <Copy size={12} />
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    className="btn-secondary-sm danger"
                    onClick={() => onDelete(item)}
                    title={t('media.delete')}
                    aria-label={t('media.delete')}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
            {isOpen && (
              <>
                <MediaPlayer item={item} autoPlay={opened.autoPlay} />
                {lyrics && <div className="media-lyrics">{lyrics}</div>}
              </>
            )}
          </div>
        );
      })}

      {moving && onMove && (
        <MoveToProjectModal
          itemName={moving.prompt}
          currentProjectId={moving.projectId}
          onMove={(projectId, name) => onMove(moving, projectId, name)}
          onClose={() => setMoving(null)}
        />
      )}

      {copying && onCopy && (
        <MoveToProjectModal
          mode="copy"
          itemName={copying.prompt}
          currentProjectId={copying.projectId}
          onMove={(projectId, name) => onCopy(copying, projectId, name)}
          onClose={() => setCopying(null)}
        />
      )}

      {saving && onSaveToLibrary && (
        <MoveToProjectModal
          itemName={saving.prompt}
          currentProjectId={saving.projectId}
          includeCurrent
          title={t('workspace.saveToLibraryTitle')}
          onMove={(projectId, name) => onSaveToLibrary(saving, projectId, name)}
          onClose={() => setSaving(null)}
        />
      )}
    </div>
  );
};
