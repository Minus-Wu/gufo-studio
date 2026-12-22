// @ts-expect-error 專案未安裝 @types/node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Vitest 會把匯入的 CSS 換成空字串，因此直接讀檔
const css = readFileSync('src/styles.css', 'utf8');

const components = import.meta.glob<string>('../../components/**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** 讀取含有指定變數宣告的區塊；深色是第一個，淺色以 data-theme 選取。 */
function readVars(selector: RegExp): Record<string, string> {
  const body = css.match(selector)?.[1] ?? '';
  return Object.fromEntries(
    [...body.matchAll(/(--[a-z-]+): (#[0-9a-f]{6});/g)].map(([, name, value]) => [name, value]),
  );
}

const themes = {
  深色: readVars(/\.mask-canvas-stage \{([^}]*--text-primary[^}]*)\}/),
  淺色: readVars(/:root\[data-theme="light"\] \{([^}]*--text-primary[^}]*)\}/),
};

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('主題對比度', () => {
  it.each(Object.entries(themes))('%s主題的文字顏色在每種底色上都達 4.5', (_, vars) => {
    const texts = Object.keys(vars).filter((name) => name.startsWith('--text-'));
    const surfaces = Object.keys(vars).filter((name) =>
      /^--(bg-|code-bg|surface-|bubble-user-bg)/.test(name),
    );
    expect(texts).toHaveLength(10);
    expect(surfaces.length).toBeGreaterThanOrEqual(7);
    const failures = texts.flatMap((text) =>
      surfaces
        .map((surface) => ({ text, surface, ratio: contrast(vars[text], vars[surface]) }))
        .filter(({ ratio }) => ratio < 4.5),
    );
    expect(failures).toEqual([]);
  });

  it('元件不寫死文字顏色', () => {
    const hardcoded = Object.entries(components).flatMap(([file, source]) =>
      [...source.matchAll(/\bcolor(?:=|: ?)['"]#[0-9a-fA-F]{3,8}['"]/g)].map(
        ([match]) => `${file} ${match}`,
      ),
    );
    expect(hardcoded).toEqual([]);
  });
});
