import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Archive,
  Code2,
  Feather,
  Folder,
  FolderPlus,
  Image as ImageIcon,
  Layers,
  Lock,
  MessageSquare,
  Mic,
  Music,
  Pencil,
  RotateCcw,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  PUBLIC_ENVIRONMENT_ID,
  selectActiveEnvironment,
  selectActiveProjectTabPrefs,
  useWorkspaceStore,
} from '../../store/useWorkspaceStore';
import { ChatSessionSummary, MediaItem, ProjectRepo, WritingWorkSummary } from '../../types';
import { formatRelativeTime } from '../../utils/formatTime';
import { TranslationKey } from '../../utils/i18n';
import type { ImageGalleryItem } from '../../utils/imageEncoding';
import { useT } from '../../utils/useI18n';
import { getVisibleCreationTabs } from '../../utils/workspaceTabPrefs';
import { LazyGalleryThumb } from '../image/ImageGalleryPanel';
import { BackupRestoreModal } from './BackupRestoreModal';
import { MediaList } from './MediaList';
import { ProjectManagerModal } from './ProjectManagerModal';
import { OpenedMedia } from './useMediaItems';
import { useWorkspaceActions } from './useWorkspaceActions';
import { WorkspaceTab } from './workspaceTabs';

interface RecentItems<T> {
  total: number;
  items: T[];
}

interface ProjectOverview {
  chat: RecentItems<ChatSessionSummary>;
  image: RecentItems<ImageGalleryItem>;
  speech: RecentItems<MediaItem>;
  music: RecentItems<MediaItem>;
  repos?: RecentItems<ProjectRepo>;
  writings?: RecentItems<WritingWorkSummary>;
  shared_lore?: number;
}

interface SectionProps {
  tab: WorkspaceTab;
  icon: React.ReactNode;
  titleKey: TranslationKey;
  newKey: TranslationKey;
  emptyKey: TranslationKey;
  recent: RecentItems<unknown> | undefined;
  onNew?: () => void;
  newDisabled?: boolean;
  /** 顯示在清單下方的補充資訊，沒有任何項目時也會顯示。 */
  note?: string;
  children: React.ReactNode;
}

const Section: React.FC<SectionProps> = ({
  tab,
  icon,
  titleKey,
  newKey,
  emptyKey,
  recent,
  onNew,
  newDisabled,
  note,
  children,
}) => {
  const { t } = useT();
  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  return (
    <section className="project-section" aria-label={t(titleKey)}>
      <div className="project-section-header">
        {icon}
        <h3>{t(titleKey)}</h3>
        {recent && <span className="project-count">{recent.total}</span>}
        <button
          type="button"
          className="btn-secondary-sm"
          disabled={newDisabled}
          onClick={onNew ?? (() => setActiveTab(tab))}
        >
          {t(newKey)}
        </button>
      </div>
      {recent && (recent.total > 0 ? children : <p className="project-empty">{t(emptyKey)}</p>)}
      {note && <p className="project-empty">{note}</p>}
      {recent && recent.total > recent.items.length && (
        <button type="button" className="project-view-all" onClick={() => setActiveTab(tab)}>
          {t('workspace.viewAll', { count: recent.total })}
        </button>
      )}
    </section>
  );
};

/** 專案總覽：左側選擇專案，右側列出專案中的對話與作品。 */
export const ProjectHomeView: React.FC = () => {
  const { t } = useT();
  const setActiveTab = useStudioStore((s) => s.setActiveTab);
  const projects = useWorkspaceStore((s) => s.projects);
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const chatGenerating = useWorkspaceStore((s) => s.chatGenerating);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const generalTabPrefs = useWorkspaceStore((s) => s.generalTabPrefs);
  const environments = useWorkspaceStore((s) => s.environments);
  const activeEnvironmentId = useWorkspaceStore((s) => s.activeEnvironmentId);
  const resetProjectTabPrefs = useWorkspaceStore((s) => s.resetProjectTabPrefs);
  const activeEnv = selectActiveEnvironment({ environments, activeEnvironmentId });
  const activeTabPrefs = selectActiveProjectTabPrefs({
    projects,
    activeProjectId,
    generalTabPrefs,
  });
  const visibleTabs = getVisibleCreationTabs(activeTabPrefs);
  const { openSaved, switchProject } = useWorkspaceActions();
  const project = projects.find((p) => p.id === activeProjectId);

  const [loaded, setLoaded] = useState<{ projectId: string | null; overview: ProjectOverview }>();
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<OpenedMedia | null>(null);
  /** 編輯中的專案；null 代表新增，undefined 代表未開啟。 */
  const [editingId, setEditingId] = useState<string | null>();
  const [showBackupModal, setShowBackupModal] = useState(false);
  const overview = loaded?.projectId === activeProjectId ? loaded.overview : undefined;

  useEffect(() => {
    let cancelled = false;
    invoke<ProjectOverview>('project_overview', { projectId: activeProjectId })
      .then((result) => {
        if (cancelled) return;
        setLoaded({ projectId: activeProjectId, overview: result });
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, chatGenerating, contentRevision]);

  const mediaList = (items: MediaItem[]) => (
    <MediaList items={items} opened={opened} onOpen={setOpened} />
  );

  return (
    <div className="project-home">
      <nav className="project-list" aria-label={t('workspace.projectList')}>
        {[{ id: null, name: t('workspace.general') }, ...projects].map((p) => (
          <button
            key={p.id ?? 'general'}
            type="button"
            className={`project-list-item ${p.id === activeProjectId ? 'active' : ''}`}
            aria-current={p.id === activeProjectId ? 'true' : undefined}
            disabled={chatGenerating && p.id !== activeProjectId}
            title={chatGenerating ? t('workspace.switchBlocked') : p.name}
            onClick={() => void switchProject(p.id)}
          >
            <Folder size={14} />
            <span>{p.name}</span>
          </button>
        ))}
        <button type="button" className="project-list-item" onClick={() => setEditingId(null)}>
          <FolderPlus size={14} />
          <span>{t('workspace.create')}</span>
        </button>
      </nav>

      <div className="project-content">
        <header className="project-heading">
          <div>
            <h2 className="project-heading-title">
              <span>{project?.name ?? t('workspace.general')}</span>
              {activeEnvironmentId !== PUBLIC_ENVIRONMENT_ID && (
                <span className="env-inline-badge is-active">
                  {activeEnv.hasPassword ? <Lock size={11} /> : <Layers size={11} />}
                  <span>{activeEnv.name}</span>
                </span>
              )}
            </h2>
            <p>
              {project
                ? project.instructions || t('workspace.noInstructions')
                : t('workspace.generalDesc')}
            </p>
          </div>
          <div className="project-heading-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setShowBackupModal(true)}
            >
              <Archive size={14} />
              <span>{t('backup.openButton')}</span>
            </button>
            {project && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setEditingId(project.id)}
              >
                <Pencil size={14} />
                <span>{t('workspace.edit')}</span>
              </button>
            )}
          </div>
        </header>

        {error && (
          <p className="media-error" role="alert">
            {t('workspace.overviewFailed', { error })}
          </p>
        )}

        {visibleTabs.length === 0 ? (
          <div className="project-all-hidden">
            <h3>{t('workspace.allTabsHiddenTitle')}</h3>
            <p>{t('workspace.allTabsHiddenDesc')}</p>
            <div className="project-all-hidden-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void resetProjectTabPrefs()}
              >
                <RotateCcw size={14} />
                <span>{t('workspace.resetTabs')}</span>
              </button>
              {project && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setEditingId(project.id)}
                >
                  <span>{t('workspace.openCustomizeTabs')}</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="project-sections">
            {visibleTabs.map((tab) => {
              switch (tab) {
                case 'chat':
                  return (
                    <Section
                      key="chat"
                      tab="chat"
                      icon={<MessageSquare size={16} />}
                      titleKey="nav.chat"
                      newKey="workspace.newChat"
                      emptyKey="workspace.emptyChat"
                      recent={overview?.chat}
                      newDisabled={chatGenerating}
                      onNew={() => {
                        // 無痕模式中直接使用無痕的對話，不必離開
                        if (useWorkspaceStore.getState().incognito) setActiveTab('chat');
                        else void openSaved({ tab: 'chat', sessionId: null });
                      }}
                    >
                      <div className="media-list">
                        {overview?.chat.items.map((session) => (
                          <button
                            key={session.id}
                            type="button"
                            className="project-chat-item"
                            disabled={chatGenerating}
                            onClick={() => void openSaved({ tab: 'chat', sessionId: session.id })}
                          >
                            <span className="project-chat-title">{session.title}</span>
                            <span className="project-chat-time">
                              {formatRelativeTime(session.updatedAt)}
                            </span>
                            {session.preview && (
                              <span className="project-chat-preview">{session.preview}</span>
                            )}
                          </button>
                        ))}
                      </div>
                    </Section>
                  );
                case 'image':
                  return (
                    <Section
                      key="image"
                      tab="image"
                      icon={<ImageIcon size={16} />}
                      titleKey="workspace.images"
                      newKey="workspace.newImage"
                      emptyKey="workspace.emptyImage"
                      recent={overview?.image}
                    >
                      <div className="project-image-grid">
                        {overview?.image.items.map((item) => (
                          <LazyGalleryThumb
                            key={item.id}
                            item={item}
                            onClick={() => void openSaved({ tab: 'image', item })}
                          />
                        ))}
                      </div>
                    </Section>
                  );
                case 'audio':
                  return (
                    <Section
                      key="audio"
                      tab="audio"
                      icon={<Mic size={16} />}
                      titleKey="nav.audio"
                      newKey="workspace.newAudio"
                      emptyKey="workspace.emptyAudio"
                      recent={overview?.speech}
                    >
                      {overview && mediaList(overview.speech.items)}
                    </Section>
                  );
                case 'music':
                  return (
                    <Section
                      key="music"
                      tab="music"
                      icon={<Music size={16} />}
                      titleKey="nav.music"
                      newKey="workspace.newMusic"
                      emptyKey="workspace.emptyMusic"
                      recent={overview?.music}
                    >
                      {overview && mediaList(overview.music.items)}
                    </Section>
                  );
                case 'writing':
                  return (
                    <Section
                      key="writing"
                      tab="writing"
                      icon={<Feather size={16} />}
                      titleKey="workspace.writings"
                      newKey="workspace.newWriting"
                      emptyKey="workspace.emptyWriting"
                      recent={overview?.writings}
                      note={
                        overview?.shared_lore
                          ? t('workspace.sharedLoreCount', { count: overview.shared_lore })
                          : undefined
                      }
                      onNew={() => {
                        if (useWorkspaceStore.getState().incognito) setActiveTab('writing');
                        else void openSaved({ tab: 'writing', workId: null });
                      }}
                    >
                      <div className="project-writing-list">
                        {overview?.writings?.items.map((work) => (
                          <button
                            key={work.id}
                            type="button"
                            className="project-writing-card"
                            onClick={() => void openSaved({ tab: 'writing', workId: work.id })}
                          >
                            <div className="project-writing-head">
                              <span className="project-writing-title">{work.title}</span>
                              <span className={`writing-kind-badge is-${work.kind}`}>
                                {work.kind === 'book'
                                  ? t('writing.kindBookShort')
                                  : t('writing.kindArticleShort')}
                              </span>
                            </div>
                            <div className="project-writing-meta">
                              {work.kind === 'book' && (
                                <span>{t('writing.chapterCount', { count: work.chapterCount })}</span>
                              )}
                              <span>{t('writing.statsChapter', { words: work.totalWords })}</span>
                              <span className="writing-meta-time">
                                {formatRelativeTime(work.updatedAt)}
                              </span>
                            </div>
                            {work.preview && (
                              <div className="project-writing-preview">{work.preview}</div>
                            )}
                          </button>
                        ))}
                      </div>
                    </Section>
                  );
                case 'code':
                  return (
                    <Section
                      key="code"
                      tab="code"
                      icon={<Code2 size={16} />}
                      titleKey="code.reposSectionTitle"
                      newKey="code.repoAdd"
                      emptyKey="code.reposEmpty"
                      recent={overview?.repos}
                      onNew={() => void openSaved({ tab: 'code', repoId: null })}
                    >
                      <div className="project-repo-list">
                        {overview?.repos?.items.map((repo) => (
                          <button
                            key={repo.id}
                            type="button"
                            className="project-repo-card"
                            onClick={() => void openSaved({ tab: 'code', repoId: repo.id })}
                          >
                            <div className="project-repo-head">
                              <span className="project-repo-name">{repo.displayName}</span>
                              <span className={`repo-mode-badge mode-${repo.storageMode}`}>
                                {repo.storageMode === 'managed'
                                  ? t('code.repoModeManaged')
                                  : t('code.repoModeLinked')}
                              </span>
                            </div>
                            <div className="project-repo-meta">
                              <span
                                className="project-repo-remote"
                                title={repo.remoteUrl || repo.localPath}
                              >
                                {repo.remoteUrl || t('code.repoLocalOnly')}
                              </span>
                              {repo.defaultBranch && (
                                <span className="project-repo-branch">{repo.defaultBranch}</span>
                              )}
                            </div>
                          </button>
                        ))}
                      </div>
                    </Section>
                  );
              }
            })}
          </div>
        )}
      </div>

      {editingId !== undefined && (
        <ProjectManagerModal
          initialProjectId={editingId}
          onClose={() => setEditingId(undefined)}
        />
      )}

      <BackupRestoreModal
        open={showBackupModal}
        initialScope="all"
        initialProjectId={activeProjectId}
        onClose={() => setShowBackupModal(false)}
      />
    </div>
  );
};
