import { describe, expect, it } from 'vitest';
import {
  collectKnownTags,
  hasTag,
  MAX_IMAGE_TAGS,
  MAX_TAG_LENGTH,
  mergeTags,
  normalizeTag,
  normalizeTagList,
  parseTagInput,
} from '../imageTags';

describe('imageTags', () => {
  it('normalizes leading #, whitespace, and max length', () => {
    expect(normalizeTag('  ##風景  攝影  ')).toBe('風景 攝影');
    expect(normalizeTag('###   ')).toBe('');
    expect(normalizeTag('a'.repeat(50)).length).toBe(MAX_TAG_LENGTH);
  });

  it('parses comma, full-width comma, ideographic comma, and newlines with deduplication', () => {
    expect(parseTagInput('#Portrait, portrait，精選、人像\n#art')).toEqual([
      'Portrait',
      '精選',
      '人像',
      'art',
    ]);
  });

  it('caps tag count at MAX_IMAGE_TAGS', () => {
    const many = Array.from({ length: 30 }, (_, i) => `tag${i}`);
    expect(normalizeTagList(many)).toHaveLength(MAX_IMAGE_TAGS);
  });

  it('supports case-insensitive hasTag and mergeTags', () => {
    expect(hasTag(['Portrait', '精選'], '#portrait')).toBe(true);
    expect(hasTag(['Portrait'], '風景')).toBe(false);
    expect(mergeTags(['Portrait', 'Art'], ['2026', 'portrait'], ['#art'])).toEqual([
      'Portrait',
      '2026',
    ]);
  });

  it('collects unique sorted tags across items and lists', () => {
    const result = collectKnownTags([
      { tags: ['風景', '#Beta'] },
      { tags: ['beta', 'alpha'] },
      ['精選', 'Alpha'],
    ]);
    expect(result).toHaveLength(4);
    expect(new Set(result)).toEqual(new Set(['alpha', 'Beta', '風景', '精選']));
    expect(result).toEqual([...result].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  });
});
