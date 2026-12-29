import { describe, expect, it } from 'vitest';
import { ChatMessage, CodeFileEntry, CodeGitInfo, ProjectRepo } from '../../types';
import {
  buildCodeAgentSystemPrompt,
  buildCompactTreeSnapshot,
  estimateCodeContextOverview,
  filterMentionFiles,
  findActiveAtMention,
} from '../codeAgentContext';

const sampleFiles: CodeFileEntry[] = [
  { path: 'src', name: 'src', isDir: true, size: 0, depth: 0 },
  { path: 'src/components', name: 'components', isDir: true, size: 0, depth: 1 },
  { path: 'src/components/CodeView.tsx', name: 'CodeView.tsx', isDir: false, size: 1200, depth: 2 },
  { path: 'src/utils/chat.ts', name: 'chat.ts', isDir: false, size: 400, depth: 2 },
  { path: 'README.md', name: 'README.md', isDir: false, size: 200, depth: 0 },
  { path: 'AGENTS.md', name: 'AGENTS.md', isDir: false, size: 500, depth: 0 },
];

const sampleGit: CodeGitInfo = {
  isGitRepo: true,
  branch: 'feat/opencode',
  entries: [{ path: 'src/components/CodeView.tsx', status: 'M' }],
  diff: '',
  diffTruncated: false,
};

const sampleRepos: ProjectRepo[] = [
  {
    id: 'r1',
    projectId: 'p1',
    displayName: 'frontend',
    storageMode: 'linked',
    localPath: 'D:\\Code\\frontend',
    remoteName: 'origin',
    remoteUrl: '',
    remoteHistory: [],
    defaultBranch: 'main',
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 'r2',
    projectId: 'p1',
    displayName: 'backend',
    storageMode: 'linked',
    localPath: 'D:\\Code\\backend',
    remoteName: 'origin',
    remoteUrl: '',
    remoteHistory: [],
    defaultBranch: 'main',
    createdAt: 1,
    updatedAt: 1,
  },
];

describe('codeAgentContext', () => {
  it('detects active @file mentions and ignores emails or whitespace', () => {
    expect(findActiveAtMention('@Code', 5)).toEqual({ start: 0, end: 5, query: 'Code' });
    expect(findActiveAtMention('請看 @src/ch', 10)).toEqual({
      start: 3,
      end: 10,
      query: 'src/ch',
    });
    expect(findActiveAtMention('(@README', 8)).toEqual({ start: 1, end: 8, query: 'README' });
    expect(findActiveAtMention('user@example.com', 16)).toBeNull();
    expect(findActiveAtMention('@src/app.ts 繼續', 14)).toBeNull();
    expect(findActiveAtMention('沒有提及', 4)).toBeNull();
  });

  it('filters mention files by score, skips directories, and respects limit', () => {
    expect(filterMentionFiles(sampleFiles, '').every((f) => !f.isDir)).toBe(true);
    expect(filterMentionFiles(sampleFiles, 'README.md')[0].path).toBe('README.md');
    expect(filterMentionFiles(sampleFiles, 'chat')[0].path).toBe('src/utils/chat.ts');
    // 子序列比對
    expect(filterMentionFiles(sampleFiles, 'cview')[0].path).toBe(
      'src/components/CodeView.tsx',
    );
    expect(filterMentionFiles(sampleFiles, '', 2)).toHaveLength(2);
  });

  it('builds compact tree snapshot sorted by depth and truncates when exceeding max', () => {
    expect(buildCompactTreeSnapshot([])).toContain('尚未載入');
    const snap = buildCompactTreeSnapshot(sampleFiles, 3);
    expect(snap).toContain('src/');
    expect(snap).toContain('共 6 個項目');
    const full = buildCompactTreeSnapshot(sampleFiles);
    expect(full.indexOf('src/')).toBeLessThan(full.indexOf('AGENTS.md'));
    expect(full).not.toContain('共 6 個項目');
  });

  it('builds Build and Plan system prompts with rules, tree, guideline, @files, and repos', () => {
    const buildPrompt = buildCodeAgentSystemPrompt({
      mode: 'build',
      workspacePath: 'D:\\Code\\frontend',
      activeRepo: sampleRepos[0],
      repos: sampleRepos,
      files: sampleFiles,
      gitInfo: sampleGit,
      guideline: { path: 'AGENTS.md', content: 'A'.repeat(4500) },
      attachedFiles: [
        {
          path: 'README.md',
          content: '# Demo\nHello',
          totalLines: 2,
          truncated: false,
        },
      ],
      isWindows: true,
    });

    expect(buildPrompt).toContain('絕對不要在還沒呼叫工具查閱前');
    expect(buildPrompt).toContain('Build（修改實作模式）');
    expect(buildPrompt).toContain('請自主連續完成使用者的整個任務');
    expect(buildPrompt).toContain('Windows PowerShell');
    expect(buildPrompt).toContain('專案包含 2 個 Git 儲存庫');
    expect(buildPrompt).toContain('frontend [active]');
    expect(buildPrompt).toContain('Git 分支：feat/opencode');
    expect(buildPrompt).toContain('M src/components/CodeView.tsx');
    expect(buildPrompt).toContain('【專案規範（AGENTS.md）】');
    expect(buildPrompt).toContain('... [已截斷]');
    expect(buildPrompt).toContain('--- README.md (2 lines) ---');

    const planPrompt = buildCodeAgentSystemPrompt({
      mode: 'plan',
      workspacePath: 'D:\\Code\\frontend',
      files: sampleFiles,
      isWindows: false,
      hasImageGenTool: true,
    });

    expect(planPrompt).toContain('Plan（唯讀規劃模式）');
    expect(planPrompt).toContain('不要只看一兩個檔案就提前結束');
    expect(planPrompt).toContain('generate_image');
    expect(planPrompt).not.toContain('save_path');
    expect(planPrompt).not.toContain('Windows PowerShell');

    const buildWithImgPrompt = buildCodeAgentSystemPrompt({
      mode: 'build',
      workspacePath: 'D:\\Code\\frontend',
      files: sampleFiles,
      hasImageGenTool: true,
    });
    expect(buildWithImgPrompt).toContain('generate_image');
    expect(buildWithImgPrompt).toContain('save_path');
  });

  it('estimates itemized context overview breakdown, exact server anchor, cache hit, and thresholds', () => {
    const guidelineText = '請遵守專案規範'.repeat(40);
    const systemPrompt = buildCodeAgentSystemPrompt({
      mode: 'build',
      workspacePath: 'D:\\Code\\frontend',
      files: sampleFiles,
      guideline: { path: 'AGENTS.md', content: guidelineText },
    });
    const toolsJson = JSON.stringify([{ type: 'function', function: { name: 'code_read_file' } }]);

    const estimateOnly = estimateCodeContextOverview({
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: '幫我檢查這張截圖',
          timestamp: 1,
          images: [{ url: 'data:image/png;base64,AAA', name: 'shot.png' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          content: '已完成檢查',
          timestamp: 2,
          toolTraces: [
            {
              id: 't1',
              name: 'code_read_file',
              source: 'builtin',
              argumentsJson: '{"path":"README.md"}',
              result: 'line 1\nline 2',
              status: 'completed',
            },
          ],
        },
      ],
      systemPrompt,
      guidelineContent: guidelineText,
      toolDefinitionsJson: toolsJson,
      draftInput: '下一步加上測試',
      draftImageCount: 1,
      draftAttachedCount: 2,
      queuedPrompts: [
        {
          id: 'q1',
          text: '記得跑 lint',
          attachedPaths: ['src/utils/chat.ts'],
          images: [],
          createdAt: 3,
        },
      ],
      contextWindow: 32768,
    });

    expect(estimateOnly.isExactBase).toBe(false);
    expect(estimateOnly.turnCount).toBe(2);
    expect(estimateOnly.toolCallCount).toBe(1);
    expect(estimateOnly.imageCount).toBe(2);
    expect(estimateOnly.attachedFileCount).toBe(3);
    expect(estimateOnly.queuedCount).toBe(1);
    expect(estimateOnly.breakdown.guideline).toBeGreaterThan(0);
    expect(estimateOnly.breakdown.systemAndWorkspace).toBeGreaterThan(0);
    expect(estimateOnly.breakdown.toolsSchema).toBeGreaterThan(0);
    expect(estimateOnly.breakdown.toolOutputs).toBeGreaterThan(0);
    expect(estimateOnly.breakdown.draftAndQueue).toBeGreaterThan(2000);
    expect(estimateOnly.usedTokens).toBe(
      estimateOnly.breakdown.systemAndWorkspace +
        estimateOnly.breakdown.guideline +
        estimateOnly.breakdown.toolsSchema +
        estimateOnly.breakdown.historyMessages +
        estimateOnly.breakdown.toolOutputs +
        estimateOnly.breakdown.draftAndQueue,
    );
    expect(estimateOnly.remainingTokens).toBe(32768 - estimateOnly.usedTokens);
    expect(estimateOnly.level).toBe('normal');

    const exactMsgs: ChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: '開始分析',
        timestamp: 1,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '分析完成',
        timestamp: 2,
        metrics: {
          promptTokens: 7800,
          completionTokens: 200,
          cachedTokens: 3900,
        },
      },
      {
        id: 'u2',
        role: 'user',
        content: '接著重構',
        timestamp: 3,
      },
    ];

    const warning = estimateCodeContextOverview({
      messages: exactMsgs,
      systemPrompt,
      draftInput: '',
      draftImageCount: 0,
      draftAttachedCount: 0,
      contextWindow: 10000,
    });
    expect(warning.isExactBase).toBe(true);
    expect(warning.lastPromptTokens).toBe(7800);
    expect(warning.lastCompletionTokens).toBe(200);
    expect(warning.cacheHitTokens).toBe(3900);
    expect(warning.cacheHitPct).toBe(50);
    expect(warning.usedTokens).toBeGreaterThan(8000);
    expect(warning.level).toBe('warning');

    const danger = estimateCodeContextOverview({
      messages: [
        {
          id: 'a2',
          role: 'assistant',
          content: '接近上限',
          timestamp: 4,
          metrics: { promptTokens: 9100, completionTokens: 150 },
        },
      ],
      systemPrompt,
      draftInput: '',
      draftImageCount: 0,
      draftAttachedCount: 0,
      contextWindow: 10000,
    });
    expect(danger.level).toBe('danger');
    expect(danger.remainingTokens).toBe(750);
  });
});
