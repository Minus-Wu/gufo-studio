import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BULK_CHANGE_THRESHOLD,
  DEFAULT_TYPING_MERGE_MS,
  createPromptHistory,
  matchPromptHistoryAction,
  recordPromptChange,
  redoPromptHistory,
  sealPromptHistory,
  undoPromptHistory,
} from '../promptHistory';

describe('promptHistory', () => {
  it('merges consecutive typing edits inside the merge window', () => {
    let state = createPromptHistory('');
    state = recordPromptChange(state, 'a', 'typing', 100);
    state = recordPromptChange(state, 'ab', 'typing', 100 + 200);
    state = recordPromptChange(state, 'abc', 'typing', 100 + 400);

    expect(state.present).toBe('abc');
    expect(state.past).toEqual(['']);

    const undone = undoPromptHistory(state);
    expect(undone.present).toBe('');
    expect(undone.future).toEqual(['abc']);
  });

  it('splits typing edits after the merge window expires or when sealed', () => {
    let state = createPromptHistory('a');
    state = recordPromptChange(state, 'ab', 'typing', 100);
    state = recordPromptChange(state, 'abc', 'typing', 100 + DEFAULT_TYPING_MERGE_MS + 1);
    expect(state.past).toEqual(['a', 'ab']);

    state = sealPromptHistory(state);
    state = recordPromptChange(state, 'abcd', 'typing', 100 + DEFAULT_TYPING_MERGE_MS + 2);
    expect(state.past).toEqual(['a', 'ab', 'abc']);
  });

  it('records bulk paste/delete and clear-to-empty as separate steps', () => {
    let state = createPromptHistory('hi');
    const longPaste = `hi ${'x'.repeat(DEFAULT_BULK_CHANGE_THRESHOLD + 1)}`;
    state = recordPromptChange(state, longPaste, 'typing', 100);
    expect(state.past).toEqual(['hi']);

    state = recordPromptChange(state, '', 'typing', 150);
    expect(state.past).toEqual(['hi', longPaste]);

    state = recordPromptChange(state, 'a', 'typing', 200);
    expect(state.past).toEqual(['hi', longPaste, '']);
  });

  it('keeps discrete edits (e.g. AI refine / presets) separate and supports multi-step undo/redo', () => {
    let state = createPromptHistory('');
    state = recordPromptChange(state, 'cat', 'typing', 100);
    state = recordPromptChange(state, 'fluffy cat, soft light', 'discrete', 150);
    state = recordPromptChange(state, 'fluffy cat, golden hour, 8k', 'discrete', 200);
    state = recordPromptChange(state, 'fluffy cat, golden hour, 8k!', 'typing', 250);

    expect(state.present).toBe('fluffy cat, golden hour, 8k!');
    expect(state.past).toEqual([
      '',
      'cat',
      'fluffy cat, soft light',
      'fluffy cat, golden hour, 8k',
    ]);

    state = undoPromptHistory(state);
    expect(state.present).toBe('fluffy cat, golden hour, 8k');
    state = undoPromptHistory(state);
    expect(state.present).toBe('fluffy cat, soft light');
    state = undoPromptHistory(state);
    expect(state.present).toBe('cat');

    state = redoPromptHistory(state);
    expect(state.present).toBe('fluffy cat, soft light');
    state = redoPromptHistory(state);
    expect(state.present).toBe('fluffy cat, golden hour, 8k');
    state = redoPromptHistory(state);
    expect(state.present).toBe('fluffy cat, golden hour, 8k!');
  });

  it('ignores duplicate values without clearing future', () => {
    let state = createPromptHistory('a');
    state = recordPromptChange(state, 'b', 'discrete', 100);
    state = undoPromptHistory(state);
    expect(state.future).toEqual(['b']);

    const unchangedTyping = recordPromptChange(state, 'a', 'typing', 200);
    const unchangedDiscrete = recordPromptChange(state, 'a', 'discrete', 200);
    expect(unchangedTyping).toBe(state);
    expect(unchangedDiscrete).toBe(state);
    expect(unchangedTyping.future).toEqual(['b']);
  });

  it('clears future when a new edit happens after undo', () => {
    let state = createPromptHistory('first');
    state = recordPromptChange(state, 'second', 'discrete', 100);
    state = recordPromptChange(state, 'third', 'discrete', 200);
    state = undoPromptHistory(state);
    expect(state.present).toBe('second');
    expect(state.future).toEqual(['third']);

    state = recordPromptChange(state, 'branch', 'discrete', 300);
    expect(state.present).toBe('branch');
    expect(state.past).toEqual(['first', 'second']);
    expect(state.future).toEqual([]);
  });

  it('enforces maxEntries limit on past and future', () => {
    let state = createPromptHistory('0');
    for (let i = 1; i <= 5; i += 1) {
      state = recordPromptChange(state, String(i), 'discrete', i * 100, { maxEntries: 3 });
    }
    expect(state.past).toEqual(['2', '3', '4']);
    expect(state.present).toBe('5');

    state = undoPromptHistory(state, 2);
    state = undoPromptHistory(state, 2);
    state = undoPromptHistory(state, 2);
    expect(state.present).toBe('2');
    expect(state.future).toEqual(['3', '4']);
  });

  it('returns the same state when undo/redo is called at stack boundaries and seal is idempotent', () => {
    const initial = createPromptHistory('only');
    expect(undoPromptHistory(initial)).toBe(initial);
    expect(redoPromptHistory(initial)).toBe(initial);
    expect(sealPromptHistory(initial)).toBe(initial);
  });

  it('matches undo/redo keyboard shortcuts correctly', () => {
    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'z' })).toBe('undo');
    expect(matchPromptHistoryAction({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'Z' })).toBe('undo');
    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: 'z' })).toBe('redo');
    expect(matchPromptHistoryAction({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: true, key: 'Z' })).toBe('redo');
    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'y' })).toBe('redo');
    expect(matchPromptHistoryAction({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'Y' })).toBe('redo');

    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: 'y' })).toBeNull();
    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: true, shiftKey: false, key: 'z' })).toBeNull();
    expect(matchPromptHistoryAction({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: 'z' })).toBeNull();
    expect(matchPromptHistoryAction({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'a' })).toBeNull();
  });
});
