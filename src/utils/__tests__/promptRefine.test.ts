import { describe, expect, it } from 'vitest';
import {
  buildRefineRequest,
  cleanRefinedPrompt,
  NEGATIVE_MAX_ITEMS,
  NEGATIVE_REWRITE_EXTRA_ITEMS,
  RefineInput,
} from '../promptRefine';

const input = (patch: Partial<RefineInput>): RefineInput => ({
  target: 'positive',
  prompt: '',
  negativePrompt: '',
  referenceCount: 0,
  ...patch,
});
const NEGATIVE = { target: 'negative', negativePrompt: '' } as const;
const POSITIVE = { target: 'positive', negativePrompt: '' } as const;

describe('buildRefineRequest', () => {
  it('沒有可潤飾的內容時回傳 null', () => {
    expect(buildRefineRequest(input({ prompt: '  ' }))).toBeNull();
    expect(buildRefineRequest(input({ target: 'negative' }))).toBeNull();
    expect(buildRefineRequest(input({ negativePrompt: '模糊' }))).toBeNull();
  });

  it('沒有參考圖時擴寫畫面，有參考圖時改寫成編輯指令', () => {
    const create = buildRefineRequest(input({ prompt: ' 茶壺 ' }));
    expect(create?.user).toBe('茶壺');
    expect(create?.system).toContain('text-to-image');

    const edit = buildRefineRequest(input({ prompt: '換衣服', referenceCount: 2 }));
    expect(edit?.system).toContain('The user uploaded 2 images');
    expect(edit?.system).toContain('Change the outfit of the person in the first image');
  });

  it('只有一張參考圖時不提到「第一張圖」，避免整張圖的修改被寫成只改人物', () => {
    const system = buildRefineRequest(input({ prompt: '改成水彩', referenceCount: 1 }))?.system;
    expect(system).toContain('The user uploaded one image');
    expect(system).not.toContain('first image');
  });

  it('反向提示詞有內容時改寫該內容，留空時依正向提示詞建議', () => {
    const rewrite = buildRefineRequest(
      input({ target: 'negative', prompt: '茶壺', negativePrompt: '模糊' }),
    );
    expect(rewrite?.user).toBe('模糊');
    const suggest = buildRefineRequest(input({ target: 'negative', prompt: '茶壺' }));
    expect(suggest?.user).toBe('茶壺');
    expect(suggest?.system).not.toBe(rewrite?.system);
  });

  it('使用者列出很多反向項目時放寬長度上限', () => {
    const many = Array.from({ length: 40 }, (_, i) => `defect ${i}`).join(', ');
    const short = buildRefineRequest(input({ target: 'negative', negativePrompt: '模糊' }));
    const long = buildRefineRequest(input({ target: 'negative', negativePrompt: many }));
    expect(short?.maxTokens).toBe(180);
    expect(long?.maxTokens).toBeGreaterThan(180);
  });
});

describe('cleanRefinedPrompt', () => {
  it('去除思考內容與包住整段的引號', () => {
    expect(cleanRefinedPrompt('<think>嗯</think>\n"A red teapot"', POSITIVE)).toBe('A red teapot');
    expect(cleanRefinedPrompt('<think>只有思考</think>', POSITIVE)).toBe('');
  });

  it('保留結尾屬於畫面文字的引號', () => {
    const text = 'Change the text on the sign to "深夜食堂"';
    expect(cleanRefinedPrompt(text, POSITIVE)).toBe(text);
    expect(cleanRefinedPrompt('"開" and "關"', POSITIVE)).toBe('"開" and "關"');
  });

  it('模型把結果包成工具呼叫時只取內容', () => {
    const raw =
      '<invoke name="rewrite_prompt">\n<parameter name="prompt">Transform the image into a watercolor.</parameter>\n</invoke>';
    expect(cleanRefinedPrompt(raw, POSITIVE)).toBe('Transform the image into a watercolor.');
  });

  it('反向提示詞移除重複項目，並統一以逗號分隔', () => {
    expect(cleanRefinedPrompt('Blurry, blurry，watermark、text\nhat.', NEGATIVE)).toBe(
      'Blurry, watermark, text, hat',
    );
  });

  it('反向提示詞被截斷時捨棄不完整的最後一項', () => {
    expect(cleanRefinedPrompt('blurry, watermark, extra fin', NEGATIVE, 'length')).toBe(
      'blurry, watermark',
    );
    expect(cleanRefinedPrompt('blurry, watermark, extra fingers', NEGATIVE, 'stop')).toBe(
      'blurry, watermark, extra fingers',
    );
  });

  it('反向提示詞過長時只保留上限內的項目', () => {
    const reply = Array.from({ length: 60 }, (_, i) => `defect ${i}`).join(', ');
    expect(cleanRefinedPrompt(reply, NEGATIVE).split(', ')).toHaveLength(NEGATIVE_MAX_ITEMS);
  });

  it('模型把使用者列的項目排在最後時，不會被上限切掉', () => {
    const own = Array.from({ length: 30 }, (_, i) => `item ${i}`);
    const typed = own.map((_, i) => `項目 ${i}`);
    const added = Array.from({ length: NEGATIVE_REWRITE_EXTRA_ITEMS }, (_, i) => `added ${i}`);
    const result = cleanRefinedPrompt([...added, ...own].join(', '), {
      target: 'negative',
      negativePrompt: typed.join('、'),
    });
    expect(result.split(', ')).toEqual([...added, ...own]);
  });

  it('模型漏掉使用者已寫成英文的項目時補回', () => {
    const negativePrompt = 'blurry, lowres, bad hands, watermark, 不要帽子';
    expect(cleanRefinedPrompt('hat, blurry', { target: 'negative', negativePrompt })).toBe(
      'blurry, lowres, bad hands, watermark, hat',
    );
  });

  it('否定寫法與整句說明不補回，避免變成雙重否定', () => {
    const negativePrompt = 'no hat, without glasses, please make the picture look clean';
    expect(cleanRefinedPrompt('hat, glasses', { target: 'negative', negativePrompt })).toBe(
      'hat, glasses',
    );
  });

  it('模型沒有回傳內容時視為失敗，不以使用者的項目充當結果', () => {
    expect(cleanRefinedPrompt('', { target: 'negative', negativePrompt: 'blurry' })).toBe('');
  });
});
