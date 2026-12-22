import { useCallback, useMemo, useState } from 'react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';

/** 只存在記憶體的作品依專案篩選；專案刪除時若選擇保留內容，作品會改列在「一般」。 */
export function useProjectItems<T extends { projectId: string | null }>(
  items: T[],
  projectId: string | null,
): T[] {
  const releasedProjectIds = useWorkspaceStore((s) => s.releasedProjectIds);
  return useMemo(
    () =>
      items.filter(
        (item) =>
          item.projectId === projectId ||
          (projectId === null &&
            item.projectId !== null &&
            releasedProjectIds.includes(item.projectId)),
      ),
    [items, projectId, releasedProjectIds],
  );
}

/** 各專案分開保留的文字。非同步工作完成時要傳入開始當下的 `target`，才不會寫到切換後的專案。 */
export function useProjectText(
  projectId: string | null,
): [string, (text: string, target?: string | null) => void] {
  const [texts, setTexts] = useState<Record<string, string>>({});
  const setText = useCallback(
    (text: string, target: string | null = projectId) =>
      setTexts((prev) => ({ ...prev, [target ?? '']: text })),
    [projectId],
  );
  return [texts[projectId ?? ''] ?? '', setText];
}
