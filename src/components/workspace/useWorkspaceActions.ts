import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useT } from '../../utils/useI18n';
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
    return useWorkspaceStore.getState().activeProjectId === id;
  };

  const toggleIncognito = async (): Promise<boolean> => {
    const next = !useWorkspaceStore.getState().incognito;
    if (!next && !(await confirmLeaveIncognito())) return false;
    useWorkspaceStore.getState().setIncognito(next);
    return true;
  };

  return { confirmLeaveIncognito, switchProject, toggleIncognito };
}
