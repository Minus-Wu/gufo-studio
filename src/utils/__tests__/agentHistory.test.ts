import { describe, expect, it } from 'vitest';
import type { AgentFolder, AgentImportCandidate } from '../../types';
import {
  AGENT_SOURCES,
  agentSourceBadgeClass,
  agentSourceLabelKey,
  buildFolderTree,
  collectFolderConversationIds,
  computeRangeSelection,
  defaultImportSelection,
  flattenFolderOptions,
  handoffBudgetChars,
  isDescendantFolder,
  matchKindLabelKey,
  pathBasename,
  visibleMessageWindow,
} from '../agentHistory';

describe('agentHistory utils', () => {
  it('computes handoff budget clamped within bounds', () => {
    expect(handoffBudgetChars(undefined)).toBe(16_000);
    expect(handoffBudgetChars(0)).toBe(16_000);
    expect(handoffBudgetChars(NaN)).toBe(16_000);
    expect(handoffBudgetChars(4_096)).toBe(6_000);
    expect(handoffBudgetChars(32_768)).toBe(13_107);
    expect(handoffBudgetChars(200_000)).toBe(40_000);
  });

  it('selects new or updated candidates and respects includeSubagents', () => {
    const candidates: AgentImportCandidate[] = [
      {
        sourceId: 'new-main',
        title: 'New',
        workspacePaths: [],
        lastActivityAt: 1,
        size: 10,
        isSubagent: false,
        alreadyImported: false,
        needsUpdate: false,
      },
      {
        sourceId: 'upd-main',
        title: 'Upd',
        workspacePaths: [],
        lastActivityAt: 2,
        size: 20,
        isSubagent: false,
        alreadyImported: true,
        needsUpdate: true,
      },
      {
        sourceId: 'same-main',
        title: 'Same',
        workspacePaths: [],
        lastActivityAt: 3,
        size: 30,
        isSubagent: false,
        alreadyImported: true,
        needsUpdate: false,
      },
      {
        sourceId: 'new-sub',
        title: 'Sub',
        workspacePaths: [],
        lastActivityAt: 4,
        size: 40,
        isSubagent: true,
        alreadyImported: false,
        needsUpdate: false,
      },
    ];
    expect(defaultImportSelection(candidates, false)).toEqual(['new-main', 'upd-main']);
    expect(defaultImportSelection(candidates, true)).toEqual(['new-main', 'upd-main', 'new-sub']);
  });

  it('calculates visible message window start index', () => {
    expect(visibleMessageWindow(0, 40)).toBe(0);
    expect(visibleMessageWindow(20, 40)).toBe(0);
    expect(visibleMessageWindow(100, 40)).toBe(60);
    expect(visibleMessageWindow(100, 80)).toBe(20);
    expect(visibleMessageWindow(100, 120)).toBe(0);
  });

  it('maps match kind to translation keys and extracts basename', () => {
    expect(matchKindLabelKey('exact')).toBe('agentHistory.matchExact');
    expect(matchKindLabelKey('contains')).toBe('agentHistory.matchContains');
    expect(matchKindLabelKey('name')).toBe('agentHistory.matchName');
    expect(matchKindLabelKey(null)).toBeNull();
    expect(pathBasename('d:\\Code\\Minus-Wu\\gufo-studio\\')).toBe('gufo-studio');
    expect(pathBasename('/home/dev/demo')).toBe('demo');
  });

  it('builds folder tree, flattens options without excluded subtree, and guards cycles', () => {
    const folders: AgentFolder[] = [
      { id: 'f1', parentId: null, name: 'Work', sortOrder: 0, createdAt: 1, updatedAt: 1 },
      { id: 'f2', parentId: 'f1', name: 'Gufo', sortOrder: 0, createdAt: 2, updatedAt: 2 },
      { id: 'f3', parentId: 'missing', name: 'Orphan', sortOrder: 1, createdAt: 3, updatedAt: 3 },
    ];
    const items = [
      {
        id: 'c1',
        source: 'antigravity',
        sourceId: 's1',
        title: 'A',
        preview: '',
        workspacePaths: [],
        parentSourceId: '',
        messageCount: 1,
        startedAt: 0,
        lastActivityAt: 0,
        importedAt: 0,
        repoId: null,
        repoName: null,
        projectId: null,
        projectName: null,
        continuedSessionId: null,
        hasHandoffSummary: false,
        folderId: 'f2',
      },
      {
        id: 'c2',
        source: 'antigravity',
        sourceId: 's2',
        title: 'B',
        preview: '',
        workspacePaths: [],
        parentSourceId: '',
        messageCount: 1,
        startedAt: 0,
        lastActivityAt: 0,
        importedAt: 0,
        repoId: null,
        repoName: null,
        projectId: null,
        projectName: null,
        continuedSessionId: null,
        hasHandoffSummary: false,
        folderId: null,
      },
    ];

    const tree = buildFolderTree(folders, items);
    expect(tree.roots.map((r) => r.folder.id)).toEqual(['f1', 'f3']);
    expect(tree.roots[0].totalCount).toBe(1);
    expect(tree.roots[0].children[0].items.map((i) => i.id)).toEqual(['c1']);
    expect(tree.unclassified.map((i) => i.id)).toEqual(['c2']);

    expect(flattenFolderOptions(folders)).toEqual([
      { id: 'f1', name: 'Work', depth: 0, pathLabel: 'Work' },
      { id: 'f2', name: 'Gufo', depth: 1, pathLabel: 'Work / Gufo' },
      { id: 'f3', name: 'Orphan', depth: 0, pathLabel: 'Orphan' },
    ]);
    expect(flattenFolderOptions(folders, 'f1').map((o) => o.id)).toEqual(['f3']);

    expect(isDescendantFolder(folders, 'f2', 'f1')).toBe(true);
    expect(isDescendantFolder(folders, 'f1', 'f1')).toBe(true);
    expect(isDescendantFolder(folders, 'f3', 'f1')).toBe(false);

    expect(collectFolderConversationIds(tree.roots[0])).toEqual(['c1']);
    expect(computeRangeSelection(['a', 'b', 'c', 'd'], 'b', 'd')).toEqual(['b', 'c', 'd']);
    expect(computeRangeSelection(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['b', 'c', 'd']);
    expect(computeRangeSelection(['a', 'b', 'c'], null, 'b')).toEqual(['b']);
    expect(computeRangeSelection(['a', 'b', 'c'], 'missing', 'c')).toEqual(['c']);
  });

  it('maps agent sources to translation keys and badge classes', () => {
    expect(AGENT_SOURCES).toEqual([
      'antigravity',
      'opencode',
      'claude_code',
      'copilot_vscode',
      'copilot_cli',
    ]);
    expect(agentSourceLabelKey('antigravity')).toBe('agentHistory.sourceAntigravity');
    expect(agentSourceLabelKey('opencode')).toBe('agentHistory.sourceOpencode');
    expect(agentSourceLabelKey('claude_code')).toBe('agentHistory.sourceClaudeCode');
    expect(agentSourceLabelKey('copilot_vscode')).toBe('agentHistory.sourceCopilotVscode');
    expect(agentSourceLabelKey('copilot_cli')).toBe('agentHistory.sourceCopilotCli');
    expect(agentSourceLabelKey('unknown')).toBe('agentHistory.sourceAntigravity');

    expect(agentSourceBadgeClass('antigravity')).toBe('source-antigravity');
    expect(agentSourceBadgeClass('opencode')).toBe('source-opencode');
    expect(agentSourceBadgeClass('claude_code')).toBe('source-claude');
    expect(agentSourceBadgeClass('copilot_vscode')).toBe('source-copilot');
    expect(agentSourceBadgeClass('copilot_cli')).toBe('source-copilot');
  });
});
