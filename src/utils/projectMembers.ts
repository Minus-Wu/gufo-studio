/**
 * 多專案共享關聯的純邏輯工具。
 * 後端以空字串 `""` 作為 SQLite `project_key` 代表「一般」（`null`）。
 */

export function projectKey(projectId: string | null): string {
  return projectId ?? '';
}

export function normalizeProjectIdList(
  projectIds: (string | null)[] | undefined,
  fallbackProjectId: string | null,
): (string | null)[] {
  const source = projectIds && projectIds.length > 0 ? projectIds : [fallbackProjectId];
  const seen = new Set<string>();
  const out: (string | null)[] = [];
  for (const id of source) {
    const normalized = id && id.trim().length > 0 ? id.trim() : null;
    const key = projectKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out.length > 0 ? out : [fallbackProjectId];
}

export function isSharedAcrossProjects(projectIds: (string | null)[] | undefined): boolean {
  if (!projectIds || projectIds.length < 2) return false;
  const seen = new Set<string>();
  for (const id of projectIds) {
    seen.add(projectKey(id));
    if (seen.size > 1) return true;
  }
  return false;
}

export function sameProjectIdSet(a: (string | null)[], b: (string | null)[]): boolean {
  const setA = new Set(a.map(projectKey));
  const setB = new Set(b.map(projectKey));
  if (setA.size !== setB.size) return false;
  for (const key of setA) {
    if (!setB.has(key)) return false;
  }
  return true;
}

export function toggleProjectSelection(
  selected: (string | null)[],
  target: string | null,
  minCount = 1,
): (string | null)[] {
  const targetKey = projectKey(target);
  const exists = selected.some((id) => projectKey(id) === targetKey);
  if (exists) {
    if (selected.length <= minCount) return selected;
    return selected.filter((id) => projectKey(id) !== targetKey);
  }
  return [...selected, target];
}
