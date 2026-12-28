import { beforeEach, describe, expect, it } from 'vitest';
import type { TerminalShellProfile } from '../../types';
import {
  PREFERRED_SHELL_STORAGE_KEY,
  clampTerminalHeight,
  formatTerminalExcerptForChat,
  loadPreferredShellId,
  pickInitialShellId,
  savePreferredShellId,
  stripTerminalAnsi,
} from '../terminalHelpers';

const PROFILES: TerminalShellProfile[] = [
  { id: 'pwsh', label: 'PowerShell 7', program: 'pwsh.exe', args: [], isDefault: true },
  { id: 'cmd', label: 'Command Prompt (CMD)', program: 'cmd.exe', args: [], isDefault: false },
  { id: 'git-bash', label: 'Git Bash', program: 'bash.exe', args: [], isDefault: false },
];

describe('terminalHelpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('persists and loads preferred shell id', () => {
    expect(loadPreferredShellId()).toBeNull();
    savePreferredShellId('git-bash');
    expect(localStorage.getItem(PREFERRED_SHELL_STORAGE_KEY)).toBe('git-bash');
    expect(loadPreferredShellId()).toBe('git-bash');
  });

  it('picks preferred shell when available and falls back to default', () => {
    expect(pickInitialShellId([], 'pwsh')).toBeNull();
    expect(pickInitialShellId(PROFILES, 'git-bash')).toBe('git-bash');
    expect(pickInitialShellId(PROFILES, 'missing-shell')).toBe('pwsh');
    expect(pickInitialShellId(PROFILES, null)).toBe('pwsh');
  });

  it('clamps terminal height within safe bounds', () => {
    expect(clampTerminalHeight(80, 500)).toBe(160);
    expect(clampTerminalHeight(320, 500)).toBe(320);
    expect(clampTerminalHeight(900, 500)).toBe(500);
    expect(clampTerminalHeight(300, 120)).toBe(240);
  });

  it('strips ANSI escapes and formats excerpt for AI chat', () => {
    const raw = '\x1b[31merror[E0308]\x1b[0m: mismatched types\r\n';
    expect(stripTerminalAnsi(raw)).toBe('error[E0308]: mismatched types\r\n');
    const prompt = formatTerminalExcerptForChat('PowerShell 7', 'demo-repo', raw);
    expect(prompt).toContain('demo-repo');
    expect(prompt).toContain('PowerShell 7');
    expect(prompt).toContain('error[E0308]: mismatched types');
    expect(prompt).not.toContain('\x1b[');
  });
});
