import { describe, expect, it } from 'vitest';
import { ChatMessage, ToolCallTrace } from '../../types';
import { collectModifiedFilesFromMessages, parseCodeToolTrace } from '../codeToolTrace';

const makeTrace = (overrides: Partial<ToolCallTrace>): ToolCallTrace => ({
  id: 't1',
  name: 'code_read_file',
  source: 'builtin',
  argumentsJson: '{}',
  status: 'completed',
  elapsedMs: 12,
  ...overrides,
});

describe('codeToolTrace', () => {
  it('parses all supported coding tools and returns null for non-code tools', () => {
    expect(parseCodeToolTrace(makeTrace({ name: 'get_current_time' }))).toBeNull();

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_list_repos',
          argumentsJson: JSON.stringify({ repo: 'web' }),
        }),
      ),
    ).toMatchObject({ kind: 'list_repos', target: 'web' });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_list_files',
          argumentsJson: JSON.stringify({ subdir: 'src', query: 'ts' }),
          result: 'src/a.ts\nsrc/b.ts\n... truncated',
        }),
      ),
    ).toMatchObject({ kind: 'list_files', target: 'src (ts)', matchCount: 2 });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_read_file',
          argumentsJson: JSON.stringify({ path: 'src/app.ts', start_line: 10, end_line: 20 }),
          filePath: 'src/app.ts',
        }),
      ),
    ).toMatchObject({
      kind: 'read_file',
      target: 'src/app.ts L10-20',
      filePath: 'src/app.ts',
      line: 10,
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_show_image',
          argumentsJson: JSON.stringify({ path: 'shots/a.jpg' }),
          result: JSON.stringify({ path: 'shots/a.jpg', mime: 'image/jpeg' }),
        }),
      ),
    ).toMatchObject({
      kind: 'show_image',
      actionLabel: '貼出圖片',
      target: 'shots/a.jpg',
    });

    const genSaved = parseCodeToolTrace(
      makeTrace({
        name: 'generate_image',
        argumentsJson: JSON.stringify({ prompt: 'a cute rabbit icon', size: '512x512', save_path: 'assets/rabbit.png' }),
        result: JSON.stringify({ ok: true, size: '512x512', saved_to_workspace: 'assets/rabbit.png' }),
      }),
    );
    expect(genSaved).toMatchObject({
      kind: 'generate_image',
      actionLabel: '生成圖片',
      target: 'assets/rabbit.png (512x512)',
    });
    expect(genSaved?.filePath).toBeUndefined();

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'generate_image',
          argumentsJson: JSON.stringify({ prompt: 'minimalist white rabbit mascot on warm peach background' }),
          result: JSON.stringify({ ok: true, size: '1024x1024' }),
        }),
      ),
    ).toMatchObject({
      kind: 'generate_image',
      actionLabel: '生成圖片',
      target: 'minimalist white rabbit mascot on warm peach bac… (1024x1024)',
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_search',
          argumentsJson: JSON.stringify({ query: 'needle' }),
          result: 'src/a.ts:1: needle\nsrc/b.ts:4: needle',
        }),
      ),
    ).toMatchObject({ kind: 'search', target: '"needle"', matchCount: 2 });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_semantic_search',
          argumentsJson: JSON.stringify({ query: 'login flow' }),
          result: '[1] src/auth.ts (0.91)\nbody\n[2] src/session.ts (0.82)\nbody',
        }),
      ),
    ).toMatchObject({
      kind: 'search',
      actionLabel: '語意搜尋',
      target: '"login flow"',
      matchCount: 2,
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_git_info',
          argumentsJson: JSON.stringify({ include_diff: true, diff_path: 'src/app.ts' }),
          result: JSON.stringify({ branch: 'main', diff: '-old\n+new' }),
        }),
      ),
    ).toMatchObject({
      kind: 'git',
      actionLabel: '檢視 Git Diff',
      target: 'src/app.ts',
      filePath: 'src/app.ts',
      diff: '-old\n+new',
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_edit_file',
          argumentsJson: JSON.stringify({ path: 'src/app.ts' }),
          result: JSON.stringify({ path: 'src/app.ts', added_lines: 3, removed_lines: 1 }),
          diff: '-a\n+b',
          filePath: 'src/app.ts',
        }),
      ),
    ).toMatchObject({
      kind: 'edit_file',
      addedLines: 3,
      removedLines: 1,
      diff: '-a\n+b',
      filePath: 'src/app.ts',
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_write_file',
          argumentsJson: JSON.stringify({ path: 'src/new.ts' }),
          result: JSON.stringify({
            path: 'src/new.ts',
            created: true,
            added_lines: 5,
            removed_lines: 0,
          }),
        }),
      ),
    ).toMatchObject({
      kind: 'write_file',
      actionLabel: '建立檔案',
      created: true,
      addedLines: 5,
      removedLines: 0,
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_run_command',
          argumentsJson: JSON.stringify({ command: 'npm test' }),
          result: JSON.stringify({
            command: 'npm test',
            exit_code: 1,
            timed_out: false,
            stdout: 'out',
            stderr: 'err',
          }),
        }),
      ),
    ).toMatchObject({
      kind: 'run_command',
      target: 'npm test',
      exitCode: 1,
      stdout: 'out',
      stderr: 'err',
    });

    expect(
      parseCodeToolTrace(
        makeTrace({
          name: 'code_run_diagnostics',
          argumentsJson: JSON.stringify({ checker: 'tsc' }),
          result: JSON.stringify({
            checker: 'tsc',
            command: 'npx tsc --noEmit',
            exit_code: 2,
            error_count: 3,
            warning_count: 1,
            raw_output_preview: 'err text',
          }),
        }),
      ),
    ).toMatchObject({
      kind: 'run_diagnostics',
      target: 'tsc (npx tsc --noEmit)',
      exitCode: 2,
      errorCount: 3,
      warningCount: 1,
      stdout: 'err text',
    });
  });

  it('aggregates modified files across completed edit/write traces only', () => {
    const messages: ChatMessage[] = [
      {
        id: 'm1',
        role: 'assistant',
        content: 'done',
        timestamp: 1,
        toolTraces: [
          makeTrace({
            id: 't1',
            name: 'code_edit_file',
            result: JSON.stringify({ path: 'src/a.ts', added_lines: 2, removed_lines: 1 }),
          }),
          makeTrace({
            id: 't2',
            name: 'code_write_file',
            result: JSON.stringify({
              path: 'src/new.ts',
              created: true,
              added_lines: 10,
              removed_lines: 0,
            }),
          }),
          makeTrace({
            id: 't3',
            name: 'code_edit_file',
            status: 'denied',
            result: JSON.stringify({ path: 'src/skip.ts', added_lines: 5, removed_lines: 0 }),
          }),
          makeTrace({
            id: 't4',
            name: 'code_edit_file',
            result: JSON.stringify({ path: 'src/a.ts', added_lines: 3, removed_lines: 2 }),
          }),
        ],
      },
    ];

    expect(collectModifiedFilesFromMessages(messages)).toEqual([
      {
        path: 'src/a.ts',
        addedLines: 5,
        removedLines: 3,
        created: false,
        lastStatus: 'completed',
      },
      {
        path: 'src/new.ts',
        addedLines: 10,
        removedLines: 0,
        created: true,
        lastStatus: 'completed',
      },
    ]);
  });
});
