import { describe, expect, it } from 'vitest';
import {
  isSharedAcrossProjects,
  normalizeProjectIdList,
  projectKey,
  sameProjectIdSet,
  toggleProjectSelection,
} from '../projectMembers';

describe('projectMembers helpers', () => {
  it('maps null projectId to empty key', () => {
    expect(projectKey(null)).toBe('');
    expect(projectKey('proj-a')).toBe('proj-a');
  });

  it('normalizes and deduplicates project id lists with fallback', () => {
    expect(normalizeProjectIdList(undefined, 'proj-a')).toEqual(['proj-a']);
    expect(normalizeProjectIdList([], null)).toEqual([null]);
    expect(normalizeProjectIdList([null, '', 'proj-a', 'proj-a', ' proj-b '], 'proj-a')).toEqual([
      null,
      'proj-a',
      'proj-b',
    ]);
  });

  it('detects shared items across distinct projects', () => {
    expect(isSharedAcrossProjects(undefined)).toBe(false);
    expect(isSharedAcrossProjects(['proj-a'])).toBe(false);
    expect(isSharedAcrossProjects(['proj-a', 'proj-a'])).toBe(false);
    expect(isSharedAcrossProjects([null, 'proj-a'])).toBe(true);
    expect(isSharedAcrossProjects(['proj-a', 'proj-b'])).toBe(true);
  });

  it('compares project id sets regardless of order', () => {
    expect(sameProjectIdSet([null, 'a', 'b'], ['b', null, 'a'])).toBe(true);
    expect(sameProjectIdSet([null, 'a'], ['a'])).toBe(false);
  });

  it('enforces minCount when toggling selection', () => {
    expect(toggleProjectSelection(['a'], 'a', 1)).toEqual(['a']);
    expect(toggleProjectSelection(['a', 'b'], 'a', 1)).toEqual(['b']);
    expect(toggleProjectSelection(['a'], null, 1)).toEqual(['a', null]);
    expect(toggleProjectSelection(['a'], 'a', 0)).toEqual([]);
  });
});
