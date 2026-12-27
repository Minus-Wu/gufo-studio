import type { GalleryFolder, GalleryFolderCounts } from './imageEncoding';

export const UNCLASSIFIED_FOLDER_KEY = '__unclassified__';

export type ImageFolderSelection = null | typeof UNCLASSIFIED_FOLDER_KEY | string;

export interface ImageFolderTreeNode {
  folder: GalleryFolder;
  children: ImageFolderTreeNode[];
  directCount: number;
  totalCount: number;
}

export interface ImageFolderOption {
  id: string;
  name: string;
  depth: number;
  pathLabel: string;
}

function compareFolders(a: GalleryFolder, b: GalleryFolder): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  if (byName !== 0) return byName;
  return a.createdAt - b.createdAt;
}

/** 判斷 `candidateId` 是否等於 `ancestorId` 或其子孫資料夾（防循環拖放／移動）。 */
export function isDescendantImageFolder(
  folders: readonly GalleryFolder[],
  candidateId: string,
  ancestorId: string,
): boolean {
  if (candidateId === ancestorId) return true;
  const parentMap = new Map<string, string | null>();
  for (const f of folders) parentMap.set(f.id, f.parentId);
  const visited = new Set<string>();
  let curr: string | null | undefined = candidateId;
  while (curr) {
    if (curr === ancestorId) return true;
    if (visited.has(curr)) return false;
    visited.add(curr);
    curr = parentMap.get(curr) ?? null;
  }
  return false;
}

/** 將扁平資料夾與各資料夾直接圖片數量組成樹狀結構，並計算包含子樹的總數。 */
export function buildImageFolderTree(
  folders: readonly GalleryFolder[],
  counts?: GalleryFolderCounts | null,
): ImageFolderTreeNode[] {
  const nodeMap = new Map<string, ImageFolderTreeNode>();
  const sortedFolders = [...folders].sort(compareFolders);

  for (const folder of sortedFolders) {
    const directCount = counts?.byFolder?.[folder.id] ?? 0;
    nodeMap.set(folder.id, {
      folder,
      children: [],
      directCount,
      totalCount: directCount,
    });
  }

  const roots: ImageFolderTreeNode[] = [];
  for (const folder of sortedFolders) {
    const node = nodeMap.get(folder.id)!;
    const parent =
      folder.parentId && folder.parentId !== folder.id
        ? nodeMap.get(folder.parentId)
        : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const computeTotals = (node: ImageFolderTreeNode, visiting: Set<string>): number => {
    if (visiting.has(node.folder.id)) return node.directCount;
    visiting.add(node.folder.id);
    let total = node.directCount;
    for (const child of node.children) {
      total += computeTotals(child, visiting);
    }
    visiting.delete(node.folder.id);
    node.totalCount = total;
    return total;
  };

  for (const root of roots) {
    computeTotals(root, new Set());
  }

  return roots;
}

/** 依 DFS 順序攤平資料夾選項，並可排除指定資料夾及其子樹（防循環移動）。 */
export function flattenImageFolderOptions(
  folders: readonly GalleryFolder[],
  excludeSubtreeId?: string | null,
): ImageFolderOption[] {
  const roots = buildImageFolderTree(folders);
  const options: ImageFolderOption[] = [];

  const visit = (node: ImageFolderTreeNode, depth: number, prefix: string[]) => {
    if (excludeSubtreeId && node.folder.id === excludeSubtreeId) return;
    const parts = [...prefix, node.folder.name];
    options.push({
      id: node.folder.id,
      name: node.folder.name,
      depth,
      pathLabel: parts.join(' / '),
    });
    for (const child of node.children) {
      visit(child, depth + 1, parts);
    }
  };

  for (const root of roots) {
    visit(root, 0, []);
  }
  return options;
}

/** 回傳從根層級到指定資料夾的完整路徑陣列（防循環）。 */
export function getImageFolderBreadcrumb(
  folders: readonly GalleryFolder[],
  folderId: string | null,
): GalleryFolder[] {
  if (!folderId || folderId === UNCLASSIFIED_FOLDER_KEY) return [];
  const byId = new Map<string, GalleryFolder>();
  for (const f of folders) byId.set(f.id, f);

  const trail: GalleryFolder[] = [];
  const visited = new Set<string>();
  let curr: string | null | undefined = folderId;
  while (curr) {
    if (visited.has(curr)) break;
    const found = byId.get(curr);
    if (!found) break;
    visited.add(curr);
    trail.push(found);
    curr = found.parentId;
  }
  return trail.reverse();
}

/** 建立資料夾 ID 對顯示名稱與完整路徑的查表。 */
export function getImageFolderNameMap(
  folders: readonly GalleryFolder[],
): Map<string, { name: string; pathLabel: string }> {
  const map = new Map<string, { name: string; pathLabel: string }>();
  for (const opt of flattenImageFolderOptions(folders)) {
    map.set(opt.id, { name: opt.name, pathLabel: opt.pathLabel });
  }
  return map;
}

/** 生圖／匯入時解析要寫入的真實資料夾 ID；只有目前選取的是存在的真實資料夾才回傳之。 */
export function resolveCreationFolderId(
  selectedFolder: ImageFolderSelection,
  folders: readonly GalleryFolder[],
): string | null {
  if (!selectedFolder || selectedFolder === UNCLASSIFIED_FOLDER_KEY) return null;
  return folders.some((f) => f.id === selectedFolder) ? selectedFolder : null;
}

/** 判斷拖曳事件是否夾帶外部檔案（避免圖庫卡片／資料夾內部拖曳誤觸發 PNG 匯入遮罩）。 */
export function hasExternalFilesDrag(
  dataTransfer: Pick<DataTransfer, 'types'> | null | undefined,
): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}
