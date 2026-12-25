import { describe, expect, it } from 'vitest';
import {
  buildFileTree,
  detectWorkspacePresets,
  formatCommandErrorForChat,
  formatDiagnosticsForChat,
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

  it('formats structured diagnostics reports for AI fix loop', () => {
    const prompt = formatDiagnosticsForChat({
      checker: 'tsc',
      command: 'npx.cmd tsc --noEmit',
      exitCode: 2,
      timedOut: false,
      elapsedMs: 250,
      errorCount: 1,
      warningCount: 1,
      diagnostics: [
        {
          file: 'src/App.tsx',
          line: 10,
          column: 3,
          severity: 'error',
          code: 'TS2322',
          message: 'bad type',
          source: 'tsc',
        },
        {
          file: 'src/App.tsx',
          line: 20,
          column: null,
          severity: 'warning',
          code: null,
          message: 'unused var',
          source: 'eslint',
        },
      ],
      rawOutputPreview: '',
    });
    expect(prompt).toContain('tsc');
    expect(prompt).toContain('1 個錯誤、1 個警告');
    expect(prompt).toContain('src/App.tsx:10:3 [TS2322]: bad type');
    expect(prompt).toContain('src/App.tsx:20: unused var');
    expect(prompt).toContain('code_run_diagnostics');
  });
});
