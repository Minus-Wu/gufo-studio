import {
  LoreCategory,
  WritingChapter,
  WritingLoreCard,
  WritingSearchHit,
  WritingStatus,
  WritingWorkDetail,
  WritingWorkSummary,
} from '../types';
import { TranslationKey } from './i18n';

export const WRITING_STATUSES: readonly WritingStatus[] = [
  'draft',
  'revising',
  'completed',
] as const;

export const LORE_CATEGORIES: readonly LoreCategory[] = [
  'character',
  'location',
  'world',
  'outline',
  'note',
] as const;

export const WRITING_STATUS_KEYS: Record<WritingStatus, TranslationKey> = {
  draft: 'writing.statusDraft',
  revising: 'writing.statusRevising',
  completed: 'writing.statusCompleted',
};

export const LORE_CATEGORY_KEYS: Record<LoreCategory, TranslationKey> = {
  character: 'writing.loreCharacter',
  location: 'writing.loreLocation',
  world: 'writing.loreWorld',
  outline: 'writing.loreOutline',
  note: 'writing.loreNote',
};

export interface WritingTextStats {
  cjkChars: number;
  latinWords: number;
  words: number;
  charsNoSpaces: number;
  charsTotal: number;
  paragraphs: number;
  readingMinutes: number;
}

export type MarkdownFormatAction =
  | 'bold'
  | 'italic'
  | 'heading'
  | 'quote'
  | 'list'
  | 'rule'
  | 'code';

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x309f) || // Hiragana
    (code >= 0x30a0 && code <= 0x30ff) || // Katakana
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0x20000 && code <= 0x2ceaf) // CJK Extensions B-E
  );
}

const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const UNICODE_ALNUM_RE = /[\p{L}\p{N}]/u;

/**
 * 計算中英混排的字數、字元數、段落數與預估閱讀時間（與後端 `count_text_words_and_chars` 規則一致）。
 * - 中文閱讀速度約 400 字/分，英文約 220 詞/分。
 */
export function computeTextStats(text: string): WritingTextStats {
  if (!text) {
    return {
      cjkChars: 0,
      latinWords: 0,
      words: 0,
      charsNoSpaces: 0,
      charsTotal: 0,
      paragraphs: 0,
      readingMinutes: 0,
    };
  }

  let cjkChars = 0;
  let latinWords = 0;
  let charsNoSpaces = 0;
  let charsTotal = 0;
  let inLatinWord = false;
  let pendingJoiner = false;

  for (const ch of text) {
    charsTotal += 1;
    if (!/\s/.test(ch)) {
      charsNoSpaces += 1;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (isCjkCodePoint(code)) {
      cjkChars += 1;
      inLatinWord = false;
      pendingJoiner = false;
    } else if (ASCII_ALNUM_RE.test(ch) || UNICODE_ALNUM_RE.test(ch)) {
      if (!inLatinWord) {
        latinWords += 1;
        inLatinWord = true;
      }
      pendingJoiner = false;
    } else if ((ch === "'" || ch === '-' || ch === '’') && inLatinWord && !pendingJoiner) {
      pendingJoiner = true;
    } else {
      inLatinWord = false;
      pendingJoiner = false;
    }
  }

  const words = cjkChars + latinWords;
  const paragraphs = text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean).length;
  const rawMinutes = cjkChars / 400 + latinWords / 220;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(rawMinutes));

  return {
    cjkChars,
    latinWords,
    words,
    charsNoSpaces,
    charsTotal,
    paragraphs,
    readingMinutes,
  };
}

export function sumWorkStats(chapters: Array<{ content: string }>): WritingTextStats {
  let cjkChars = 0;
  let latinWords = 0;
  let words = 0;
  let charsNoSpaces = 0;
  let charsTotal = 0;
  let paragraphs = 0;

  for (const ch of chapters) {
    const s = computeTextStats(ch.content);
    cjkChars += s.cjkChars;
    latinWords += s.latinWords;
    words += s.words;
    charsNoSpaces += s.charsNoSpaces;
    charsTotal += s.charsTotal;
    paragraphs += s.paragraphs;
  }
  const readingMinutes =
    words === 0 ? 0 : Math.max(1, Math.ceil(cjkChars / 400 + latinWords / 220));
  return { cjkChars, latinWords, words, charsNoSpaces, charsTotal, paragraphs, readingMinutes };
}

/** 將使用者輸入的逗號分隔標籤字串正規化（去除空白與開頭 `#`，去重保留大小寫）。 */
export function normalizeTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const clean = part.trim().replace(/^#+/, '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

export interface ParsedChapterDraft {
  title: string;
  content: string;
}

/**
 * 將匯入的 Markdown 依標題自動切分為多章節。
 * - 略過 fenced code block (` ``` ` / `~~~`) 內的 `#`。
 * - 若有 2 個以上 `# ` 標題則依一級標題切分；否則若有 2 個以上 `## ` 標題則依二級標題切分。
 * - 標題前的非空文字保留為「前言」。若不足 2 個標題則回傳單章。
 */
export function parseMarkdownToChapters(
  rawContent: string,
  fallbackTitle: string,
): ParsedChapterDraft[] {
  const normalized = rawContent.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  interface HeadingLine {
    lineIdx: number;
    level: number;
    title: string;
  }

  const headings: HeadingLine[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (ch === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const hMatch = /^(#{1,2})\s+(.+?)\s*$/.exec(line);
    if (hMatch) {
      headings.push({
        lineIdx: i,
        level: hMatch[1].length,
        title: hMatch[2].replace(/\s+#+\s*$/, '').trim(),
      });
    }
  }

  const h1 = headings.filter((h) => h.level === 1);
  const h2 = headings.filter((h) => h.level === 2);
  const splitTargets = h1.length >= 2 ? h1 : h2.length >= 2 ? h2 : null;

  if (!splitTargets) {
    return [
      {
        title: fallbackTitle.trim() || '第一章',
        content: normalized.trim(),
      },
    ];
  }

  const chapters: ParsedChapterDraft[] = [];
  const preface = lines.slice(0, splitTargets[0].lineIdx).join('\n').trim();
  if (preface) {
    chapters.push({ title: '前言', content: preface });
  }

  for (let i = 0; i < splitTargets.length; i += 1) {
    const cur = splitTargets[i];
    const nextLine = i + 1 < splitTargets.length ? splitTargets[i + 1].lineIdx : lines.length;
    const body = lines.slice(cur.lineIdx + 1, nextLine).join('\n').trim();
    chapters.push({
      title: cur.title || `第 ${chapters.length + 1} 章`,
      content: body,
    });
  }

  return chapters;
}

const LORE_EXPORT_LABELS: Record<LoreCategory, string> = {
  character: '角色',
  location: '地點',
  world: '世界觀',
  outline: '大綱',
  note: '筆記',
};

function stripMarkdownBasic(md: string): string {
  return md
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^>\s?/gm, '');
}

export function formatChapterExport(
  workTitle: string,
  chapter: WritingChapter,
  format: 'md' | 'txt',
  isArticle: boolean,
): string {
  const title = isArticle ? workTitle : `${workTitle} — ${chapter.title}`;
  if (format === 'txt') {
    return `${title}\n\n${stripMarkdownBasic(chapter.content).trim()}\n`;
  }
  const heading = isArticle ? `# ${workTitle}` : `# ${chapter.title}`;
  const meta = !isArticle && workTitle.trim() ? `> 作品：${workTitle}\n\n` : '';
  return `${heading}\n\n${meta}${chapter.content.trim()}\n`;
}

export function formatWorkExport(
  detail: WritingWorkDetail,
  format: 'md' | 'txt',
  options?: { includeOverview?: boolean; includeLore?: boolean },
): string {
  const includeOverview = options?.includeOverview ?? true;
  const includeLore = options?.includeLore ?? false;
  const { work, lore } = detail;
  const chapters = [...detail.chapters].sort((a, b) => a.seq - b.seq);
  const isArticle = work.kind === 'article';

  if (format === 'txt') {
    const parts: string[] = [work.title];
    if (includeOverview) {
      if (work.summary.trim()) parts.push(work.summary.trim());
      if (work.tags.length > 0) parts.push(`標籤：${work.tags.join('、')}`);
    }
    const bodyChapters = isArticle ? chapters.slice(0, 1) : chapters;
    for (const ch of bodyChapters) {
      if (!isArticle) {
        parts.push(`${'='.repeat(24)}\n${ch.title}\n${'='.repeat(24)}`);
      }
      if (ch.content.trim()) {
        parts.push(stripMarkdownBasic(ch.content).trim());
      }
    }
    if (includeLore && lore.length > 0) {
      parts.push(`${'='.repeat(24)}\n設定集附錄\n${'='.repeat(24)}`);
      for (const cat of LORE_CATEGORIES) {
        const items = lore.filter((l) => l.category === cat);
        if (items.length === 0) continue;
        parts.push(`【${LORE_EXPORT_LABELS[cat]}】`);
        for (const item of items) {
          const aliasText = item.aliases.trim() ? `（別名：${item.aliases.trim()}）` : '';
          parts.push(`- ${item.title}${aliasText}\n${stripMarkdownBasic(item.content).trim()}`);
        }
      }
    }
    return `${parts.join('\n\n')}\n`;
  }

  const sections: string[] = [`# ${work.title}`];
  if (includeOverview) {
    const metaLines: string[] = [];
    if (work.summary.trim()) metaLines.push(work.summary.trim());
    if (work.tags.length > 0) metaLines.push(`標籤：${work.tags.map((t) => `#${t}`).join(' ')}`);
    if (metaLines.length > 0) sections.push(metaLines.join('\n\n'));
    if (!isArticle && chapters.length > 1) {
      const toc = ['## 目錄', '', ...chapters.map((c, i) => `${i + 1}. ${c.title}`)].join('\n');
      sections.push(toc);
    }
  }

  const bodyChapters = isArticle ? chapters.slice(0, 1) : chapters;
  for (const ch of bodyChapters) {
    if (isArticle) {
      if (ch.content.trim()) sections.push(ch.content.trim());
    } else {
      const block = [`## ${ch.title}`];
      if (ch.content.trim()) block.push(ch.content.trim());
      sections.push(block.join('\n\n'));
    }
  }

  if (includeLore && lore.length > 0) {
    const loreLines: string[] = ['---', '', '## 設定集附錄'];
    for (const cat of LORE_CATEGORIES) {
      const items = lore.filter((l) => l.category === cat);
      if (items.length === 0) continue;
      loreLines.push('', `### ${LORE_EXPORT_LABELS[cat]}`);
      for (const item of items) {
        loreLines.push('', `#### ${item.title}`);
        if (item.aliases.trim()) {
          loreLines.push(`- 別名：${item.aliases.trim()}`);
        }
        if (item.content.trim()) {
          loreLines.push('', item.content.trim());
        }
      }
    }
    sections.push(loreLines.join('\n'));
  }

  return `${sections.join('\n\n')}\n`;
}

function compactPreviewText(content: string): string {
  const flat = content.trim().split(/\s+/).filter(Boolean).join(' ');
  const chars = Array.from(flat);
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}...` : flat;
}

/** 供無痕模式即時重算作品摘要與字數。 */
export function buildIncognitoWorkSummary(detail: WritingWorkDetail): WritingWorkSummary {
  const sorted = [...detail.chapters].sort((a, b) => a.seq - b.seq);
  const stats = sumWorkStats(sorted);
  const preview = detail.work.summary.trim()
    ? compactPreviewText(detail.work.summary)
    : compactPreviewText(sorted[0]?.content ?? '');
  return {
    ...detail.work,
    chapterCount: sorted.length,
    loreCount: detail.lore.length,
    totalWords: stats.words,
    totalChars: stats.charsNoSpaces,
    preview,
  };
}

function extractSnippetCi(text: string, needleLower: string): string | null {
  if (!text || !needleLower) return null;
  const flat = text.split(/\s+/).filter(Boolean).join(' ');
  const lower = flat.toLowerCase();
  const idx = lower.indexOf(needleLower);
  if (idx === -1) return null;
  const start = Math.max(0, idx - 30);
  const end = Math.min(flat.length, idx + needleLower.length + 30);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

/** 無痕模式於記憶體執行的全文搜尋。 */
export function searchIncognitoWorks(
  works: WritingWorkDetail[],
  query: string,
  sharedLore: WritingLoreCard[] = [],
): WritingSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: WritingSearchHit[] = [];

  for (const detail of works) {
    const { work } = detail;
    const workSnippet =
      extractSnippetCi(work.summary, needle) ??
      extractSnippetCi(work.tags.join(' '), needle) ??
      extractSnippetCi(work.title, needle);
    if (workSnippet) {
      hits.push({
        workId: work.id,
        workTitle: work.title,
        workKind: work.kind,
        targetKind: 'work',
        targetId: work.id,
        targetTitle: work.title,
        snippet: workSnippet,
        updatedAt: work.updatedAt,
      });
    }

    for (const chap of detail.chapters) {
      const snippet =
        extractSnippetCi(chap.content, needle) ??
        extractSnippetCi(chap.synopsis, needle) ??
        extractSnippetCi(chap.title, needle);
      if (snippet) {
        hits.push({
          workId: work.id,
          workTitle: work.title,
          workKind: work.kind,
          targetKind: 'chapter',
          targetId: chap.id,
          targetTitle: chap.title,
          snippet,
          updatedAt: chap.updatedAt,
        });
      }
    }

    for (const lore of detail.lore) {
      const snippet =
        extractSnippetCi(lore.content, needle) ??
        extractSnippetCi(lore.aliases, needle) ??
        extractSnippetCi(lore.title, needle);
      if (snippet) {
        hits.push({
          workId: work.id,
          workTitle: work.title,
          workKind: work.kind,
          targetKind: 'lore',
          targetId: lore.id,
          targetTitle: lore.title,
          loreCategory: lore.category,
          snippet,
          updatedAt: lore.updatedAt,
        });
      }
    }
  }

  for (const lore of sharedLore) {
    const snippet =
      extractSnippetCi(lore.content, needle) ??
      extractSnippetCi(lore.aliases, needle) ??
      extractSnippetCi(lore.title, needle);
    if (snippet) {
      hits.push({
        workId: null,
        workTitle: '',
        workKind: null,
        targetKind: 'shared_lore',
        targetId: lore.id,
        targetTitle: lore.title,
        loreCategory: lore.category,
        snippet,
        updatedAt: lore.updatedAt,
      });
    }
  }

  return hits.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 80);
}

/** 輕量 Markdown 工具列語法插入，計算新的文字與選取範圍。 */
export function insertMarkdownSyntax(
  text: string,
  selStart: number,
  selEnd: number,
  action: MarkdownFormatAction,
): { value: string; selectionStart: number; selectionEnd: number } {
  const start = Math.max(0, Math.min(selStart, text.length));
  const end = Math.max(start, Math.min(selEnd, text.length));
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);

  const wrap = (prefix: string, suffix: string, placeholder: string) => {
    const inner = selected || placeholder;
    const value = `${before}${prefix}${inner}${suffix}${after}`;
    return {
      value,
      selectionStart: start + prefix.length,
      selectionEnd: start + prefix.length + inner.length,
    };
  };

  const prefixLine = (prefix: string, placeholder: string) => {
    const needsLeadingNewline = before.length > 0 && !before.endsWith('\n');
    const lead = needsLeadingNewline ? '\n' : '';
    const inner = selected || placeholder;
    const lines = inner
      .split('\n')
      .map((line) => `${prefix}${line}`)
      .join('\n');
    const value = `${before}${lead}${lines}${after}`;
    const newStart = start + lead.length;
    return { value, selectionStart: newStart, selectionEnd: newStart + lines.length };
  };

  switch (action) {
    case 'bold':
      return wrap('**', '**', '粗體文字');
    case 'italic':
      return wrap('*', '*', '斜體文字');
    case 'heading':
      return prefixLine('## ', '標題');
    case 'quote':
      return prefixLine('> ', '引用內容');
    case 'list':
      return prefixLine('- ', '項目內容');
    case 'rule': {
      const lead = before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
      const trail = after.startsWith('\n') ? '\n' : '\n\n';
      const insert = `${lead}---${trail}`;
      const cursor = start + insert.length;
      return { value: `${before}${insert}${after}`, selectionStart: cursor, selectionEnd: cursor };
    }
    case 'code': {
      const lead = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
      const inner = selected || '程式碼';
      const block = `${lead}\`\`\`\n${inner}\n\`\`\`\n`;
      const contentStart = start + lead.length + 4;
      return {
        value: `${before}${block}${after}`,
        selectionStart: contentStart,
        selectionEnd: contentStart + inner.length,
      };
    }
  }
}
