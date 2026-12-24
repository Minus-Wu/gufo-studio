import { describe, expect, it, vi } from 'vitest';
import {
  activeTarget,
  comparePartner,
  FullImageCache,
  ImagePreview,
  isSameBatch,
  neighborOf,
  openPairPreview,
  openPreview,
  pickTarget,
  PreviewGalleryTarget,
  previewIndex,
  previewKey,
  removeFromPreview,
  showInPane,
  stepTarget,
  toggleLayout,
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

describe('imagePreview 同一次生成', () => {
  const run = (id: string, createdAt: number, elapsedMs: number, kind: 'disk' | 'session' = 'disk') => {
    const source = { id, createdAt, elapsedMs, prompt: '貓' };
    return (kind === 'disk'
      ? { kind, item: source }
      : { kind, entry: source }) as unknown as PreviewGalleryTarget;
  };
  // 以相同提示詞連續生成兩次，各三張；由新到舊
  const second = [run('b3', 9002, 500), run('b2', 9001, 500), run('b1', 9000, 500)];
  const first = [run('a3', 5002, 480), run('a2', 5001, 480), run('a1', 5000, 480)];
  const runs = [...second, ...first];

  it('提示詞相同但不同次生成的圖片不算同一批', () => {
    const batchOf = (target: PreviewGalleryTarget) =>
      runs.filter((candidate) => isSameBatch(candidate, target)).map(idOf);
    expect(batchOf(second[2])).toEqual(['b3', 'b2', 'b1']);
    expect(batchOf(first[0])).toEqual(['a3', 'a2', 'a1']);
    expect(isSameBatch(run('x', 5000, 480), run('y', 5010, 480))).toBe(false);
  });

  it('部分圖片存檔失敗而暫存時，仍屬於同一批', () => {
    expect(isSameBatch(run('x', 5000, 480), run('y', 5001, 480, 'session'))).toBe(true);
  });

  it('一批的最後一張優先與同一批的比較，而不是前一次生成的', () => {
    expect(idOf(comparePartner(runs, second[2]))).toBe('b2');
    expect(idOf(comparePartner(runs, first[0]))).toBe('a2');
  });

  it('沒有同一批的圖片時，依序選提示詞相同的與相鄰的', () => {
    const other = disk('old', 1, '另一個提示詞');
    expect(idOf(comparePartner([a, b, other], b))).toBe('a');
    expect(idOf(comparePartner([other, disk('older', 0, '更早')], other))).toBe('older');
    expect(comparePartner([a], a)).toBeNull();
  });
});

describe('imagePreview 比較', () => {
  it('只移動操作中的一側，並略過另一側的圖片', () => {
    let preview = toggleLayout(openPreview(s1), 'sideBySide', list);
    expect(shownIds(preview)).toEqual(['s1', 'a']);
    expect(preview.active).toBe(1);

    preview = showInPane(preview, 1, stepTarget(preview, list, 1)!);
    expect(shownIds(preview)).toEqual(['s1', 'b']);

    preview = { ...preview, active: 0 };
    preview = showInPane(preview, 0, stepTarget(preview, list, 1)!);
    expect(shownIds(preview)).toEqual(['a', 'b']);
    expect(idOf(stepTarget(preview, list, 1))).toBe('c');
  });

  it('點選的圖片換到操作中的一側；已在另一側時改為操作那一側', () => {
    const preview = toggleLayout(openPreview(a), 'overlay', list);
    expect(shownIds(preview)).toEqual(['a', 'b']);
    expect(shownIds(pickTarget(preview, c))).toEqual(['a', 'c']);
    expect(pickTarget(preview, a)).toEqual({ ...preview, active: 0 });
    expect(shownIds(pickTarget(openPreview(a), c))).toEqual(['c']);
  });

  it('openPairPreview 與 previewKey 可開啟任意兩張圖片並切換並排或重疊', () => {
    const first = disk('first', 100, '日出');
    const second = session('second', '夜景');
    expect(previewKey(first)).toBe('disk-first');
    expect(previewKey(second)).toBe('session-second');

    const pair = openPairPreview(first, second);
    expect(pair).toEqual({ shown: [first, second], active: 0, layout: 'sideBySide' });

    const overlay = openPairPreview(first, second, 'overlay');
    expect(overlay).toEqual({ shown: [first, second], active: 0, layout: 'overlay' });

    // 不同批次的兩張圖仍能透過 toggleLayout 在並排與重疊間互換，並保留原本兩張
    expect(toggleLayout(pair, 'overlay', [first, second])).toEqual({
      shown: [first, second],
      active: 0,
      layout: 'overlay',
    });
    expect(toggleLayout(overlay, 'sideBySide', [first, second])).toEqual({
      shown: [first, second],
      active: 0,
      layout: 'sideBySide',
    });
  });

  it('在並排與重疊之間切換時保留兩張圖片', () => {
    const preview = { ...toggleLayout(openPreview(a), 'sideBySide', list), active: 0 as const };
    expect(toggleLayout(preview, 'overlay', list)).toEqual({ ...preview, layout: 'overlay' });
  });

  it('結束比較時留下操作中的圖片', () => {
    const preview = toggleLayout(openPreview(a), 'sideBySide', list);
    expect(shownIds(toggleLayout(preview, 'sideBySide', list))).toEqual(['b']);
    expect(shownIds(toggleLayout({ ...preview, active: 0 }, 'sideBySide', list))).toEqual(['a']);
  });

  it('只有一張圖片時維持單張', () => {
    expect(toggleLayout(openPreview(a), 'overlay', [a])).toEqual(openPreview(a));
  });

  it('與參考原圖對比時只留下一張，切換圖片後仍維持', () => {
    const paired = toggleLayout(openPreview(a), 'sideBySide', list);
    const compared = toggleLayout(paired, 'beforeAfter', list);
    expect(compared).toEqual({ shown: [b], active: 0, layout: 'beforeAfter' });
    expect(showInPane(compared, 0, c)).toMatchObject({ shown: [c], layout: 'beforeAfter' });
    expect(toggleLayout(compared, 'sideBySide', list).layout).toBe('sideBySide');
  });
});

describe('imagePreview 內容異動', () => {
  const preview = toggleLayout(openPreview(a), 'sideBySide', list);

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
