import { describe, expect, it, vi } from 'vitest';
import {
  activeTarget,
  FullImageCache,
  ImagePreview,
  neighborOf,
  openPreview,
  PreviewGalleryTarget,
  previewIndex,
  removeFromPreview,
  showInPane,
  sideBySidePartner,
  stepTarget,
  toggleBeforeAfter,
  toggleSideBySide,
  updatePreviewItem,
} from '../imagePreview';

const disk = (id: string, createdAt: number, prompt = '同一批') =>
  ({ kind: 'disk', item: { id, createdAt, prompt } }) as unknown as PreviewGalleryTarget;
const session = (id: string, prompt = '同一批') =>
  ({ kind: 'session', entry: { id, prompt } }) as unknown as PreviewGalleryTarget;

const idOf = (target: PreviewGalleryTarget | null | undefined) =>
  target && (target.kind === 'disk' ? target.item.id : target.entry.id);
const shownIds = (preview: ImagePreview | null) => preview?.shown.map(idOf);

// 與圖庫相同：未存檔在前，其餘由新到舊
const [s1, a, b, c] = [session('s1'), disk('a', 30), disk('b', 20), disk('c', 10)];
const list = [s1, a, b, c];

describe('imagePreview 切換', () => {
  it('依圖庫順序跨越未存檔與已存檔的圖片，到兩端為止', () => {
    expect(idOf(neighborOf(list, s1, 1))).toBe('a');
    expect(idOf(neighborOf(list, a, -1))).toBe('s1');
    expect(neighborOf(list, s1, -1)).toBeNull();
    expect(neighborOf(list, c, 1)).toBeNull();
  });

  it('不同來源的相同 id 視為不同圖片', () => {
    expect(previewIndex([session('x'), disk('x', 1)], disk('x', 1))).toBe(1);
  });

  it('圖片已不在清單時，依建立時間從原本的位置繼續', () => {
    const withoutB = [s1, a, c];
    expect(idOf(neighborOf(withoutB, b, 1))).toBe('c');
    expect(idOf(neighborOf(withoutB, b, -1))).toBe('a');
    expect(neighborOf([s1, a], c, 1)).toBeNull();
    expect(idOf(neighborOf([s1, a], c, -1))).toBe('a');
    expect(neighborOf([a, b], session('gone'), 1)).toBeNull();
  });
});

describe('imagePreview 並排', () => {
  it('優先與同一批的相鄰圖片並排', () => {
    const other = disk('old', 1, '另一個提示詞');
    expect(idOf(sideBySidePartner([a, b, other], b))).toBe('a');
    expect(idOf(sideBySidePartner([a, b, other], a))).toBe('b');
    expect(idOf(sideBySidePartner([other, disk('older', 0, '更早')], other))).toBe('older');
    expect(sideBySidePartner([a], a)).toBeNull();
  });

  it('只移動操作中的一側，並略過另一側的圖片', () => {
    let preview = toggleSideBySide(openPreview(s1), list);
    expect(shownIds(preview)).toEqual(['s1', 'a']);
    expect(preview.active).toBe(1);

    preview = showInPane(preview, 1, stepTarget(preview, list, 1)!);
    expect(shownIds(preview)).toEqual(['s1', 'b']);

    preview = { ...preview, active: 0 };
    preview = showInPane(preview, 0, stepTarget(preview, list, 1)!);
    expect(shownIds(preview)).toEqual(['a', 'b']);
    expect(idOf(stepTarget(preview, list, 1))).toBe('c');
  });

  it('結束並排時留下操作中的圖片', () => {
    const preview = toggleSideBySide(openPreview(a), list);
    expect(shownIds(toggleSideBySide(preview, list))).toEqual(['b']);
    expect(shownIds(toggleSideBySide({ ...preview, active: 0 }, list))).toEqual(['a']);
  });

  it('只有一張圖片時維持單張', () => {
    expect(shownIds(toggleSideBySide(openPreview(a), [a]))).toEqual(['a']);
  });

  it('並排與前後對比不會同時開啟', () => {
    const compared = toggleBeforeAfter(openPreview(a));
    expect(compared.beforeAfter).toBe(true);
    const sideBySide = toggleSideBySide(compared, list);
    expect(sideBySide.beforeAfter).toBe(false);
    expect(toggleBeforeAfter(sideBySide)).toMatchObject({ shown: [b], beforeAfter: true });
  });
});

describe('imagePreview 內容異動', () => {
  const preview = toggleSideBySide(openPreview(a), list);

  it('更新兩側中符合的圖片', () => {
    const updated = updatePreviewItem({ ...preview, active: 0 }, 'b', { favorite: true });
    expect(updated.shown[1]).toMatchObject({ item: { id: 'b', favorite: true } });
    expect(updated.shown[0]).toBe(a);
  });

  it('移除後留下另一張，沒有剩餘時關閉', () => {
    const rest = removeFromPreview(preview, 'disk', 'b')!;
    expect(idOf(activeTarget(rest))).toBe('a');
    expect(rest.shown).toHaveLength(1);
    expect(removeFromPreview(rest, 'disk', 'a')).toBeNull();
    expect(removeFromPreview(rest, 'session', 'a')).toBe(rest);
  });
});

describe('FullImageCache', () => {
  it('不重複讀取，超過上限時捨棄最久沒用到的', async () => {
    const read = vi.fn(async (id: string) => `src-${id}`);
    const cache = new FullImageCache(read, 2);
    await cache.load('a');
    await cache.load('b');
    await cache.load('a');
    await cache.load('c');
    expect(read).toHaveBeenCalledTimes(3);
    expect(cache.peek('a')).toBe('src-a');
    expect(cache.peek('b')).toBeUndefined();
  });

  it('讀取失敗後可以再試', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('missing')).mockResolvedValue('ok');
    const cache = new FullImageCache(read);
    await expect(cache.load('a')).rejects.toThrow('missing');
    await expect(cache.load('a')).resolves.toBe('ok');
  });
});
