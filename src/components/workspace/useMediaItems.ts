import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { MediaDraft, MediaItem, MediaKind } from '../../types';
import { encodeMediaUpload } from '../../utils/mediaItems';
import { isSharedAcrossProjects, projectKey } from '../../utils/projectMembers';
import { useT } from '../../utils/useI18n';
import { useChoice, useConfirm, useToast } from '../ToastProvider';
import { useProjectItems } from './useProjectItems';

/** 展開播放器的作品。 */
export interface OpenedMedia {
  id: string;
  autoPlay: boolean;
}

/** 目前專案的語音或音樂作品。無痕模式的作品只留在記憶體，元件卸載時捨棄。 */
export function useMediaItems(kind: MediaKind, projectId: string | null, incognito: boolean) {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();
  const choose = useChoice();
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const [saved, setSaved] = useState<{ projectId: string | null; items: MediaItem[] }>();
  const [unsaved, setUnsaved] = useState<MediaItem[]>([]);
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const [opened, setOpened] = useState<OpenedMedia | null>(null);

  // 切換專案時停止播放前一個專案的作品
  const [shownProjectId, setShownProjectId] = useState(projectId);
  if (shownProjectId !== projectId) {
    setShownProjectId(projectId);
    setOpened(null);
  }
  const projectIdRef = useRef(projectId);
  useEffect(() => {
    projectIdRef.current = projectId;
  }, [projectId]);

  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    invoke<MediaItem[]>('media_list', { projectId, kind })
      .then((items) => {
        if (!cancelled) setSaved({ projectId, items });
      })
      .catch((err: unknown) => {
        console.error('讀取作品失敗:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [contentRevision, incognito, kind, projectId, revision]);

  const visibleUnsaved = useProjectItems(unsaved, projectId);
  const items = useMemo(
    () =>
      [...visibleUnsaved, ...(saved?.projectId === projectId ? saved.items : [])].sort(
        (a, b) => b.createdAt - a.createdAt,
      ),
    [projectId, saved, visibleUnsaved],
  );

  /** `draft.projectId` 是開始生成時的專案，不受途中切換影響。儲存失敗時留在記憶體。 */
  const add = async (draft: MediaDraft, audio: Blob | null, autoPlay: boolean) => {
    let id = `unsaved-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let isSaved = false;
    if (!incognito) {
      try {
        id = (await invoke<MediaItem>('media_save_item', await encodeMediaUpload(draft, audio))).id;
        isSaved = true;
        reload();
      } catch (err: unknown) {
        toast.error(t('media.saveFailed', { error: String(err) }), 0);
      }
    }
    if (!isSaved) {
      const item: MediaItem = { ...draft, id, createdAt: Date.now(), unsaved: true };
      setUnsaved((prev) => [audio ? { ...item, audio } : item, ...prev]);
    }
    if (draft.format && projectIdRef.current === draft.projectId) setOpened({ id, autoPlay });
  };

  const remove = async (targets: MediaItem[]) => {
    const savedTargets = targets.filter((item) => !item.unsaved);
    const sharedTargets = savedTargets.filter((item) => isSharedAcrossProjects(item.projectIds));

    if (sharedTargets.length > 0) {
      const action = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message:
          targets.length === 1
            ? t('workspace.sharedDeleteMessage', {
                name: targets[0].prompt,
                count: targets[0].projectIds?.length ?? 2,
              })
            : t('workspace.batchSharedDeleteMessage', { shared: sharedTargets.length }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!action || action === 'cancel') return;
      try {
        if (action === 'unlink') {
          const exclusiveIds = savedTargets
            .filter((item) => !isSharedAcrossProjects(item.projectIds))
            .map((item) => item.id);
          for (const item of sharedTargets) {
            await invoke('media_remove_item_from_project', { id: item.id, projectId });
          }
          if (exclusiveIds.length > 0) {
            await invoke('media_delete_items', { ids: exclusiveIds });
          }
          toast.success(t('workspace.unlinkedFromProject'));
        } else {
          const ids = savedTargets.map((item) => item.id);
          if (ids.length > 0) await invoke('media_delete_items', { ids });
        }
        setUnsaved((prev) => prev.filter((item) => !targets.includes(item)));
        useWorkspaceStore.getState().notifyContentChanged();
      } catch (err: unknown) {
        toast.error(
          action === 'unlink'
            ? t('workspace.unlinkFailed', { error: String(err) })
            : t('media.deleteFailed', { error: String(err) }),
        );
      }
      reload();
      return;
    }

    const ok = await confirm({
      title: t('media.deleteTitle'),
      message:
        targets.length > 1
          ? t('media.deleteManyMessage', { count: targets.length })
          : t('media.deleteMessage'),
      confirmText: t('media.delete'),
      danger: true,
    });
    if (!ok) return;
    const ids = savedTargets.map((item) => item.id);
    try {
      if (ids.length > 0) await invoke('media_delete_items', { ids });
      setUnsaved((prev) => prev.filter((item) => !targets.includes(item)));
      useWorkspaceStore.getState().notifyContentChanged();
    } catch (err: unknown) {
      toast.error(t('media.deleteFailed', { error: String(err) }));
    }
    reload();
  };

  const move = async (item: MediaItem, target: string | null, projectName: string) => {
    try {
      await invoke('media_move_item', {
        id: item.id,
        projectId: target,
        fromProjectKey: projectKey(projectId),
      });
      toast.success(t('workspace.moved', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.moveFailed', { error: String(err) }));
    }
    reload();
  };

  const setProjects = async (item: MediaItem, nextProjectIds: (string | null)[]) => {
    try {
      await invoke<(string | null)[]>('media_set_item_projects', {
        id: item.id,
        projectIds: nextProjectIds,
      });
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.projectsUpdated', { count: nextProjectIds.length }));
    } catch (err: unknown) {
      toast.error(t('workspace.projectsUpdateFailed', { error: String(err) }));
    }
    reload();
  };

  const copy = async (item: MediaItem, target: string | null, projectName: string) => {
    try {
      await invoke<MediaItem>('media_copy_item', { id: item.id, projectId: target });
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.copied', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.copyFailed', { error: String(err) }));
    }
  };

  /** 手動將無痕或儲存失敗的作品保存到非無痕作品庫。 */
  const saveToLibrary = async (item: MediaItem, target: string | null, projectName: string) => {
    if (!item.unsaved || item.persisted) return;
    const draft: MediaDraft = {
      kind: item.kind,
      projectId: target,
      prompt: item.prompt,
      format: item.format,
      details: item.details,
      elapsedMs: item.elapsedMs,
    };
    try {
      await invoke<MediaItem>('media_save_item', await encodeMediaUpload(draft, item.audio ?? null));
      useWorkspaceStore.getState().notifyContentChanged();
      if (incognito) {
        // 保持 unsaved: true，以免在無痕移除時誤刪已保存的磁碟副本
        setUnsaved((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, persisted: true } : entry)),
        );
      } else {
        setUnsaved((prev) => prev.filter((entry) => entry.id !== item.id));
        reload();
      }
      toast.success(t('workspace.savedTo', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.saveToLibraryFailed', { error: String(err) }));
    }
  };

  return { items, opened, setOpened, add, remove, move, copy, setProjects, saveToLibrary };
}
