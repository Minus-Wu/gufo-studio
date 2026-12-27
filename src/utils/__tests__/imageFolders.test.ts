import { describe, expect, it } from 'vitest';
import type { GalleryFolder } from '../imageEncoding';
import {
  UNCLASSIFIED_FOLDER_KEY,
  buildImageFolderTree,
  flattenImageFolderOptions,
  getImageFolderBreadcrumb,
  getImageFolderNameMap,
  hasExternalFilesDrag,
  isDescendantImageFolder,
  resolveCreationFolderId,
} from '../imageFolders';

function folder(
  id: string,
  name: string,
  parentId: string | null = null,
  sortOrder = 0,
  createdAt = 1,
): GalleryFolder {
  return { id, name, parentId, sortOrder, createdAt, updatedAt: createdAt };
}

describe('imageFolders helpers', () => {
  const treeFolders: GalleryFolder[] = [
    folder('b', 'Beta', null, 1, 10),
    folder('a', 'Alpha', null, 0, 20),
    folder('a2', 'Child B', 'a', 1, 30),
    folder('a1', 'Child A', 'a', 0, 40),
    folder('a1x', 'Grandchild', 'a1', 0, 50),
    folder('orphan', 'Orphan', 'missing-parent', 2, 60),
  ];

  it('builds sorted tree and computes direct/total counts recursively', () => {
    const roots = buildImageFolderTree(treeFolders, {
      total: 10,
      unclassified: 2,
      byFolder: { a: 1, a1: 2, a1x: 3, b: 1, orphan: 1 },
    });

    expect(roots.map((n) => n.folder.id)).toEqual(['a', 'b', 'orphan']);
    expect(roots[0].directCount).toBe(1);
    expect(roots[0].totalCount).toBe(6);
    expect(roots[0].children.map((n) => n.folder.id)).toEqual(['a1', 'a2']);
    expect(roots[0].children[0].totalCount).toBe(5);
    expect(roots[1].totalCount).toBe(1);
    expect(roots[2].totalCount).toBe(1);
  });

  it('flattens options with full path labels and excludes subtree safely', () => {
    expect(flattenImageFolderOptions(treeFolders)).toEqual([
      { id: 'a', name: 'Alpha', depth: 0, pathLabel: 'Alpha' },
      { id: 'a1', name: 'Child A', depth: 1, pathLabel: 'Alpha / Child A' },
      { id: 'a1x', name: 'Grandchild', depth: 2, pathLabel: 'Alpha / Child A / Grandchild' },
      { id: 'a2', name: 'Child B', depth: 1, pathLabel: 'Alpha / Child B' },
      { id: 'b', name: 'Beta', depth: 0, pathLabel: 'Beta' },
      { id: 'orphan', name: 'Orphan', depth: 0, pathLabel: 'Orphan' },
    ]);

    expect(flattenImageFolderOptions(treeFolders, 'a1').map((o) => o.id)).toEqual([
      'a',
      'a2',
      'b',
      'orphan',
    ]);
  });

  it('detects descendants and handles cycles without hanging', () => {
    expect(isDescendantImageFolder(treeFolders, 'a1x', 'a')).toBe(true);
    expect(isDescendantImageFolder(treeFolders, 'a', 'a')).toBe(true);
    expect(isDescendantImageFolder(treeFolders, 'b', 'a')).toBe(false);

    const cyclic: GalleryFolder[] = [
      folder('x', 'X', 'y'),
      folder('y', 'Y', 'x'),
    ];
    expect(isDescendantImageFolder(cyclic, 'x', 'z')).toBe(false);
    expect(getImageFolderBreadcrumb(cyclic, 'x').length).toBeLessThanOrEqual(2);
  });

  it('returns breadcrumb and name map accurately', () => {
    expect(getImageFolderBreadcrumb(treeFolders, 'a1x').map((f) => f.name)).toEqual([
      'Alpha',
      'Child A',
      'Grandchild',
    ]);
    expect(getImageFolderBreadcrumb(treeFolders, UNCLASSIFIED_FOLDER_KEY)).toEqual([]);
    expect(getImageFolderBreadcrumb(treeFolders, null)).toEqual([]);

    const nameMap = getImageFolderNameMap(treeFolders);
    expect(nameMap.get('a1x')).toEqual({
      name: 'Grandchild',
      pathLabel: 'Alpha / Child A / Grandchild',
    });
  });

  it('resolves creation folder id only for existing real folders', () => {
    expect(resolveCreationFolderId(null, treeFolders)).toBeNull();
    expect(resolveCreationFolderId(UNCLASSIFIED_FOLDER_KEY, treeFolders)).toBeNull();
    expect(resolveCreationFolderId('non-existent', treeFolders)).toBeNull();
    expect(resolveCreationFolderId('a1', treeFolders)).toBe('a1');
  });

  it('detects external file drags properly', () => {
    expect(hasExternalFilesDrag({ types: ['Files'] })).toBe(true);
    expect(hasExternalFilesDrag({ types: ['text/plain'] })).toBe(false);
    expect(hasExternalFilesDrag(null)).toBe(false);
  });
});
