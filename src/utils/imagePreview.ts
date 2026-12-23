import type { GeneratedImageEntry, ImageGalleryItem } from './imageEncoding';

export type PreviewGalleryTarget =
  | { kind: 'disk'; item: ImageGalleryItem }
  | { kind: 'session'; entry: GeneratedImageEntry };

/** 圖片檢視視窗的內容。並排時 `shown` 有兩張，切換與操作都只作用在 `active` 那一張。 */
export interface ImagePreview {
  shown: [PreviewGalleryTarget] | [PreviewGalleryTarget, PreviewGalleryTarget];
  active: 0 | 1;
  /** 與參考原圖的前後對比；不與並排同時使用。 */
  beforeAfter: boolean;
}

const keyOf = (kind: PreviewGalleryTarget['kind'], id: string) => `${kind}-${id}`;

const previewKey = (target: PreviewGalleryTarget) =>
  keyOf(target.kind, target.kind === 'disk' ? target.item.id : target.entry.id);

const detailsOf = (target: PreviewGalleryTarget) =>
  target.kind === 'disk' ? target.item : target.entry;

export const openPreview = (target: PreviewGalleryTarget): ImagePreview => ({
  shown: [target],
  active: 0,
  beforeAfter: false,
});

export const activeTarget = (preview: ImagePreview): PreviewGalleryTarget =>
  preview.shown[preview.active] ?? preview.shown[0];

export const isSideBySide = (preview: ImagePreview): boolean => preview.shown.length === 2;

/** 圖片在清單中的位置，不在清單中時為 -1。清單會隨新的生成改變，所以不可記住位置。 */
export const previewIndex = (
  list: PreviewGalleryTarget[],
  target: PreviewGalleryTarget,
): number => {
  const key = previewKey(target);
  return list.findIndex((candidate) => previewKey(candidate) === key);
};

/**
 * 清單中的前一張（-1）或後一張（1），略過 `skip`。
 *
 * 圖片可能不在清單中，例如在「只看收藏」時取消收藏；此時依建立時間找出它原本的位置，
 * 讓使用者能繼續往下看。圖庫由新到舊排列。
 */
export function neighborOf(
  list: PreviewGalleryTarget[],
  target: PreviewGalleryTarget,
  step: -1 | 1,
  skip?: PreviewGalleryTarget,
): PreviewGalleryTarget | null {
  let index = previewIndex(list, target);
  if (index < 0) {
    if (target.kind !== 'disk') return null;
    const older = list.findIndex(
      (candidate) =>
        candidate.kind === 'disk' && candidate.item.createdAt <= target.item.createdAt,
    );
    const insertAt = older < 0 ? list.length : older;
    index = step === 1 ? insertAt - 1 : insertAt;
  }
  const skipKey = skip && previewKey(skip);
  for (let i = index + step; i >= 0 && i < list.length; i += step) {
    if (previewKey(list[i]) !== skipKey) return list[i];
  }
  return null;
}

/** 目前操作的那一張可以切換到的圖片；並排時略過另一側正在顯示的圖片。 */
export function stepTarget(
  preview: ImagePreview,
  list: PreviewGalleryTarget[],
  step: -1 | 1,
  side: 0 | 1 = preview.active,
): PreviewGalleryTarget | null {
  const current = preview.shown[side];
  return current ? neighborOf(list, current, step, preview.shown[side === 0 ? 1 : 0]) : null;
}

export function showInPane(
  preview: ImagePreview,
  side: 0 | 1,
  target: PreviewGalleryTarget,
): ImagePreview {
  if (preview.shown.length === 1) return { ...preview, shown: [target] };
  const [left, right] = preview.shown;
  return { ...preview, shown: side === 0 ? [target, right] : [left, target], active: side };
}

/** 並排時的另一張：優先選相鄰且提示詞相同的圖片，通常就是同一批輸出。 */
export function sideBySidePartner(
  list: PreviewGalleryTarget[],
  target: PreviewGalleryTarget,
): PreviewGalleryTarget | null {
  const next = neighborOf(list, target, 1);
  const previous = neighborOf(list, target, -1);
  const { prompt } = detailsOf(target);
  return (
    [next, previous].find((candidate) => candidate && detailsOf(candidate).prompt === prompt) ??
    next ??
    previous
  );
}

/** 切換並排；結束並排時留下目前操作的那一張。 */
export function toggleSideBySide(
  preview: ImagePreview,
  list: PreviewGalleryTarget[],
): ImagePreview {
  const current = activeTarget(preview);
  if (isSideBySide(preview)) return openPreview(current);
  const partner = sideBySidePartner(list, current);
  return partner ? { shown: [current, partner], active: 1, beforeAfter: false } : preview;
}

/** 切換前後對比；並排中則只留下目前操作的那一張來對比。 */
export const toggleBeforeAfter = (preview: ImagePreview): ImagePreview => ({
  ...openPreview(activeTarget(preview)),
  beforeAfter: !preview.beforeAfter,
});

/** 更新檢視中的圖庫圖片，例如收藏狀態。 */
export function updatePreviewItem(
  preview: ImagePreview,
  id: string,
  patch: Partial<ImageGalleryItem>,
): ImagePreview {
  const update = (target: PreviewGalleryTarget): PreviewGalleryTarget =>
    target.kind === 'disk' && target.item.id === id
      ? { kind: 'disk', item: { ...target.item, ...patch } }
      : target;
  const [first, second] = preview.shown;
  return { ...preview, shown: second ? [update(first), update(second)] : [update(first)] };
}

/** 圖片被刪除或移走後，並排時留下另一張，否則關閉。 */
export function removeFromPreview(
  preview: ImagePreview,
  kind: PreviewGalleryTarget['kind'],
  id: string,
): ImagePreview | null {
  const rest = preview.shown.filter((target) => previewKey(target) !== keyOf(kind, id));
  if (rest.length === preview.shown.length) return preview;
  return rest.length > 0 ? openPreview(rest[0]) : null;
}

/** 保留幾張原圖，讓來回切換時不必重新讀取。原圖有數 MB，所以只留檢視中與前後的幾張。 */
export class FullImageCache {
  private readonly entries = new Map<string, { promise: Promise<string>; src?: string }>();

  constructor(
    private readonly read: (id: string) => Promise<string>,
    private readonly capacity = 6,
  ) {}

  peek(id: string): string | undefined {
    return this.entries.get(id)?.src;
  }

  load(id: string): Promise<string> {
    const cached = this.entries.get(id);
    if (cached) {
      this.entries.delete(id);
      this.entries.set(id, cached);
      return cached.promise;
    }
    const entry: { promise: Promise<string>; src?: string } = {
      promise: this.read(id).then(
        (src) => {
          entry.src = src;
          return src;
        },
        (err: unknown) => {
          if (this.entries.get(id) === entry) this.entries.delete(id);
          throw err;
        },
      ),
    };
    this.entries.set(id, entry);
    if (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return entry.promise;
  }
}
