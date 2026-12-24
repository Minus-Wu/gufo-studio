export const MAX_IMAGE_TAGS = 20;
export const MAX_TAG_LENGTH = 32;

/** 正規化單一標籤：去除前後空白與開頭 `#`、壓縮內部空白並限制長度。 */
export function normalizeTag(raw: string): string {
  const stripped = raw.trim().replace(/^#+/, '').trim();
  if (!stripped) return '';
  const collapsed = stripped.replace(/\s+/g, ' ');
  return Array.from(collapsed).slice(0, MAX_TAG_LENGTH).join('').trim();
}

/** 正規化標籤陣列：不分大小寫去重，保留首次寫法並限制上限數量。 */
export function normalizeTagList(raw: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = normalizeTag(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_IMAGE_TAGS) break;
  }
  return out;
}

/** 拆解使用者輸入的標籤字串（支援 `,`、`、`、`，` 與換行分隔）。 */
export function parseTagInput(raw: string): string[] {
  if (!raw.trim()) return [];
  return normalizeTagList(raw.split(/[,，、\r\n]+/));
}

/** 判斷標籤清單是否包含指定標籤（不分大小寫、忽略前綴 `#`）。 */
export function hasTag(tags: readonly string[] | undefined, target: string): boolean {
  const cleanTarget = normalizeTag(target).toLowerCase();
  if (!cleanTarget || !tags?.length) return false;
  return tags.some((tag) => normalizeTag(tag).toLowerCase() === cleanTarget);
}

/** 合併增刪標籤並回傳正規化結果。 */
export function mergeTags(
  existing: readonly string[],
  addTags: readonly string[],
  removeTags: readonly string[] = [],
): string[] {
  const removeSet = new Set(normalizeTagList(removeTags).map((tag) => tag.toLowerCase()));
  const kept = existing.filter((tag) => !removeSet.has(normalizeTag(tag).toLowerCase()));
  return normalizeTagList([...kept, ...addTags]);
}

/** 從多筆圖片或字串清單彙整唯一標籤並依小寫排序。 */
export function collectKnownTags(
  sources: ReadonlyArray<{ tags?: readonly string[] } | readonly string[]>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    const list = Array.isArray(source) ? source : (source as { tags?: readonly string[] }).tags ?? [];
    for (const raw of list) {
      const clean = normalizeTag(raw);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}
