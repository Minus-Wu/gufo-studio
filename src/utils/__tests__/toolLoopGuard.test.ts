import { describe, expect, it } from 'vitest';
import { canonicalizeToolArgs, ToolLoopGuard } from '../toolLoopGuard';

describe('ToolLoopGuard', () => {
  it('canonicalizes object key order and command whitespace', () => {
    const a = canonicalizeToolArgs('code_run_command', {
      timeout_secs: 30,
      command: 'cargo   build\n-p studio',
    });
    const b = canonicalizeToolArgs('code_run_command', {
      command: '  cargo build -p studio  ',
      timeout_secs: 30,
    });
    expect(a).toBe(b);
  });

  it('blocks identical failed tool call in the same workspace epoch', () => {
    const guard = new ToolLoopGuard();
    const args = { command: 'cargo build -p studio' };

    expect(guard.checkBeforeExecute('code_run_command', args).blocked).toBe(false);
    guard.recordOutcome('code_run_command', args, { status: 'error' });

    const second = guard.checkBeforeExecute('code_run_command', args);
    expect(second.blocked).toBe(true);
    expect(second.previousAttempts).toBe(1);
    expect(second.reason).toContain('已攔截重複失敗');
  });

  it('allows re-running a failed command after a successful code edit or command advances epoch', () => {
    const guard = new ToolLoopGuard();
    const cmdArgs = { command: 'cargo test -p studio' };

    guard.recordOutcome('code_run_command', cmdArgs, { status: 'error' });
    expect(guard.checkBeforeExecute('code_run_command', cmdArgs).blocked).toBe(true);

    // 編輯失敗不推進 epoch
    guard.recordOutcome('code_edit_file', { path: 'src/lib.rs' }, { status: 'error' });
    expect(guard.checkBeforeExecute('code_run_command', cmdArgs).blocked).toBe(true);

    // 編輯成功推進 epoch，允許重新驗證同一指令
    guard.recordOutcome('code_edit_file', { path: 'src/lib.rs' }, { status: 'completed' });
    expect(guard.checkBeforeExecute('code_run_command', cmdArgs).blocked).toBe(false);

    // 指令失敗再次攔截後，其他指令成功執行（如安裝套件/下載素材）也會推進 epoch
    guard.recordOutcome('code_run_command', cmdArgs, { status: 'error' });
    expect(guard.checkBeforeExecute('code_run_command', cmdArgs).blocked).toBe(true);
    guard.recordOutcome('code_run_command', { command: 'npm install' }, { status: 'completed' });
    expect(guard.checkBeforeExecute('code_run_command', cmdArgs).blocked).toBe(false);
  });

  it('blocks a command after two timeouts even with different timeout_secs or edits', () => {
    const guard = new ToolLoopGuard();

    guard.recordOutcome(
      'code_run_command',
      { command: 'cargo build -p studio', timeout_secs: 30 },
      { status: 'error', timedOut: true },
    );
    guard.recordOutcome('code_write_file', { path: 'src/main.rs' }, { status: 'completed' });
    expect(
      guard.checkBeforeExecute('code_run_command', {
        command: 'cargo build -p studio',
        timeout_secs: 60,
      }).blocked,
    ).toBe(false);

    guard.recordOutcome(
      'code_run_command',
      { command: 'cargo   build -p studio', timeout_secs: 60 },
      { status: 'error', timedOut: true },
    );

    const third = guard.checkBeforeExecute('code_run_command', {
      command: 'cargo build -p studio',
      timeout_secs: 120,
    });
    expect(third.blocked).toBe(true);
    expect(third.previousAttempts).toBe(2);
    expect(third.reason).toContain('連續逾時 2 次');
  });

  it('forces final answer after repeated blocked duplicates or 8 consecutive failed rounds', () => {
    const dupGuard = new ToolLoopGuard();
    const args = { command: 'npm test' };
    dupGuard.recordOutcome('code_run_command', args, { status: 'error' });
    expect(dupGuard.checkBeforeExecute('code_run_command', args).blocked).toBe(true);
    expect(dupGuard.shouldForceFinalAnswer()).toBe(false);
    expect(dupGuard.checkBeforeExecute('code_run_command', args).blocked).toBe(true);
    expect(dupGuard.shouldForceFinalAnswer()).toBe(true);

    const roundGuard = new ToolLoopGuard();
    for (let i = 0; i < 7; i++) {
      roundGuard.endRound(false);
    }
    expect(roundGuard.shouldForceFinalAnswer()).toBe(false);
    // 有成功即重設
    roundGuard.endRound(true);
    for (let i = 0; i < 7; i++) {
      roundGuard.endRound(false);
    }
    expect(roundGuard.shouldForceFinalAnswer()).toBe(false);
    roundGuard.endRound(false);
    expect(roundGuard.shouldForceFinalAnswer()).toBe(true);
  });
});
