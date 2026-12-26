import { describe, expect, it } from 'vitest';
import type { AgentMessage, AgentToolCall } from '../../types';
import {
  collectConversationImages,
  extractToolTargetName,
  parseUserMessageContent,
  shouldCollapseText,
  summarizeToolGroup,
} from '../agentMessageFormat';
import { MESSAGES } from '../i18n';

const t = (key: keyof (typeof MESSAGES)['zh-TW'], vars?: Record<string, string | number>) => {
  let text = MESSAGES['zh-TW'][key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(`{${k}}`, String(v));
    }
  }
  return text;
};

describe('agentMessageFormat utils', () => {
  it('strips system-reminder tags and splits Background/Task sections', () => {
    const raw = [
      '<system-reminder>',
      'Linked sessions now: foo',
      '</system-reminder>',
      '',
      'Background (from the session that started this one):',
      'Bevy 0.20 repo rules',
      '',
      'Task:',
      '修正頭髮陰影',
    ].join('\n');

    const parsed = parseUserMessageContent(raw);
    expect(parsed.kind).toBe('task');
    expect(parsed.body).toBe('修正頭髮陰影');
    expect(parsed.context).toBe('Bevy 0.20 repo rules');
    expect(parsed.systemReminders).toEqual(['Linked sessions now: foo']);
    expect(parsed.copyText).toBe('修正頭髮陰影');
  });

  it('handles plain user messages and reminder-only messages', () => {
    const plain = parseUserMessageContent('請幫我檢查這個錯誤');
    expect(plain.kind).toBe('plain');
    expect(plain.body).toBe('請幫我檢查這個錯誤');
    expect(plain.context).toBeNull();
    expect(plain.systemReminders).toEqual([]);

    const onlyReminder = parseUserMessageContent('<system-reminder>meta</system-reminder>');
    expect(onlyReminder.kind).toBe('plain');
    expect(onlyReminder.body).toBe('');
    expect(onlyReminder.systemReminders).toEqual(['meta']);
  });

  it('collapses long text by line count or char length', () => {
    expect(shouldCollapseText('短文字')).toBe(false);
    expect(shouldCollapseText('1\n2\n3\n4\n5\n6')).toBe(false);
    expect(shouldCollapseText('1\n2\n3\n4\n5\n6\n7')).toBe(true);
    expect(shouldCollapseText('a'.repeat(361))).toBe(true);
  });

  it('extracts tool target file names and summarizes tool groups', () => {
    const tcRead: AgentToolCall = {
      name: 'Read',
      summary: 'C:\\tmp\\shots\\iso.png',
      images: [{ id: 'claude_code__s1/aa.png', mimeType: 'image/png', label: 'iso.png' }],
      isError: false,
    };
    expect(extractToolTargetName(tcRead)).toBe('iso.png');

    const group1 = summarizeToolGroup(
      [
        { name: 'Bash', summary: 'ls', isError: false },
        { name: 'Bash', summary: 'cargo test', isError: true },
        tcRead,
        { name: 'mcp__ccd_turn__update_plan', summary: 'plan', isError: false },
      ],
      t,
    );
    expect(group1.label).toBe('執行了 2 個指令、讀取 iso.png、1 個失敗');
    expect(group1.errorCount).toBe(1);
    expect(group1.images).toHaveLength(1);

    const group2 = summarizeToolGroup(
      [{ name: 'mcp__ccd_turn__update_plan', summary: 'plan', isError: false }],
      t,
    );
    expect(group2.label).toBe('更新進度 1 次');
  });

  it('collects deduplicated conversation images in order', () => {
    const img1 = { id: 'c/1.png', mimeType: 'image/png', label: '1.png' };
    const img2 = { id: 'c/2.png', mimeType: 'image/png', label: '2.png' };
    const messages: AgentMessage[] = [
      {
        id: 'm1',
        role: 'user',
        content: '',
        toolCalls: [],
        attachments: [],
        images: [img1],
        timestamp: 1,
        isError: false,
      },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        toolCalls: [
          { name: 'Read', summary: '', images: [img1, img2], isError: false },
        ],
        attachments: [],
        timestamp: 2,
        isError: false,
      },
    ];
    expect(collectConversationImages(messages)).toEqual([img1, img2]);
  });
});
