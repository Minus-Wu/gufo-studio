import { useStudioStore } from '../../store/useStudioStore';
import {
  OpenRequest,
  selectActiveProjectTabPrefs,
  useWorkspaceStore,
} from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
import { resolveFallbackProjectTab } from '../../utils/workspaceTabPrefs';
import { useConfirm } from '../ToastProvider';

/** 切換專案與無痕模式；無痕模式已有內容時先確認，回傳是否已執行。 */
export function useWorkspaceActions() {
  const { t } = useT();
  const confirm = useConfirm();

  const confirmLeaveIncognito = async (): Promise<boolean> =>
    !useWorkspaceStore.getState().incognitoHasContent ||
    confirm({
      title: t('workspace.leaveIncognitoTitle'),
      message: t('workspace.leaveIncognitoMessage'),
      confirmText: t('workspace.leaveIncognitoConfirm'),
      danger: true,
    });

  const switchProject = async (id: string | null): Promise<boolean> => {
    const { activeProjectId, chatGenerating } = useWorkspaceStore.getState();
    if (id === activeProjectId) return true;
    if (chatGenerating || !(await confirmLeaveIncognito())) return false;
    useWorkspaceStore.getState().switchProject(id);
    const ws = useWorkspaceStore.getState();
    if (ws.activeProjectId !== id) return false;
    const studio = useStudioStore.getState();
    const fallback = resolveFallbackProjectTab(studio.activeTab, selectActiveProjectTabPrefs(ws));
    if (fallback !== studio.activeTab) {
      studio.setActiveTab(fallback);
    }
    return true;
  };

  const toggleIncognito = async (): Promise<boolean> => {
    const next = !useWorkspaceStore.getState().incognito;
    if (!next && !(await confirmLeaveIncognito())) return false;
    useWorkspaceStore.getState().setIncognito(next);
    return true;
  };

  /** 在對應的工作台開啟已儲存的內容；無痕模式看不到這些內容，要先離開。 */
  const openSaved = async (request: OpenRequest): Promise<void> => {
    if (useWorkspaceStore.getState().incognito && !(await toggleIncognito())) return;
    useWorkspaceStore.getState().setOpenRequest(request);
    useStudioStore.getState().setActiveTab(request.tab);
  };

  return { confirmLeaveIncognito, openSaved, switchProject, toggleIncognito };
}
