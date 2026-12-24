import { describe, expect, it } from 'vitest';
import {
  buildFileTree,
  detectWorkspacePresets,
  formatCommandErrorForChat,
  formatGitReviewForChat,
} from '../codeTree';

describe('codeTree', () => {
  it('builds a directory-first sorted tree', () => {
    const tree = buildFileTree([
      { path: 'README.md', name: 'README.md', isDir: false, size: 10, depth: 0 },
      { path: 'src', name: 'src', isDir: true, size: 0, depth: 0 },
      { path: 'src/b.ts', name: 'b.ts', isDir: false, size: 20, depth: 1 },
      { path: 'src/a.ts', name: 'a.ts', isDir: false, size: 20, depth: 1 },
      { path: 'app.ts', name: 'app.ts', isDir: false, size: 10, depth: 0 },
    ]);

    expect(tree.map((n) => n.entry.path)).toEqual(['src', 'app.ts', 'README.md']);
    expect(tree[0].children.map((n) => n.entry.name)).toEqual(['a.ts', 'b.ts']);
  });

  it('detects command presets from workspace root files', () => {
    const presets = detectWorkspacePresets([
      { path: 'package.json', name: 'package.json', isDir: false, size: 1, depth: 0 },
      { path: 'Cargo.toml', name: 'Cargo.toml', isDir: false, size: 1, depth: 0 },
      { path: 'src/Cargo.toml', name: 'Cargo.toml', isDir: false, size: 1, depth: 1 },
    ]);
    expect(presets.map((p) => p.label)).toEqual([
      'npm test',
      'npm run build',
      'cargo test',
      'cargo clippy',
      'git status',
    ]);
  });

  it('formats command failures and git diffs for chat prompts', () => {
    const cmdText = formatCommandErrorForChat('npm test', {
      command: 'npm test',
      cwd: 'D:/demo',
      exitCode: 1,
      stdout: 'FAIL foo.test.ts',
      stderr: 'AssertionError',
      truncated: false,
      timedOut: false,
      elapsedMs: 420,
    });
    expect(cmdText).toContain('npm test');
    expect(cmdText).toContain('exit code: 1');
    expect(cmdText).toContain('FAIL foo.test.ts');
    expect(cmdText).toContain('AssertionError');

    const reviewText = formatGitReviewForChat({
      isGitRepo: true,
      branch: 'main',
      entries: [{ path: 'src/a.ts', status: 'M' }],
      diff: '--- a/src/a.ts\n+++ b/src/a.ts\n-1\n+2',
      diffTruncated: false,
    });
    expect(reviewText).toContain('main');
    expect(reviewText).toContain('[M] src/a.ts');
    expect(reviewText).toContain('```diff');
  });
});
