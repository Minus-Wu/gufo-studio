import { describe, expect, it } from 'vitest';
import type { AgentImportCandidate } from '../../types';
import {
  defaultImportSelection,
  handoffBudgetChars,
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
});
