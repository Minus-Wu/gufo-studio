import { describe, expect, it } from 'vitest';
import { KnowledgeBaseSummary, McpToolInfo } from '../../types';
import {
  DEFAULT_MCP_CONFIG,
  ToolCallAccumulator,
  buildOpenAiToolsList,
  formatCurrentDateTimeToolResult,
  formatToolResultForModel,
  normalizeGenerateImageArgs,
  safeParseToolArgs,
} from '../toolCalling';

const sampleKb: KnowledgeBaseSummary = {
  id: 'kb-1',
  name: 'Rust Docs',
  description: '',
  doc_count: 2,
  chunk_count: 10,
  embedded_chunk_count: 10,
  embedding_model_tag: null,
  created_at: 1,
  updated_at: 1,
};

const sampleMcpTool: McpToolInfo = {
  server_id: 'fs',
  server_name: 'Filesystem',
  tool_name: 'read_file',
  qualified_name: 'mcp__fs__read_file',
  description: 'Read a text file',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
  require_approval: true,
};

describe('toolCalling utilities', () => {
  it('merges streamed SSE tool_calls deltas accurately across multiple parallel calls', () => {
    const acc = new ToolCallAccumulator();
    acc.pushDelta([
      { index: 0, id: 'call_a', function: { name: 'web_', arguments: '{"qu' } },
      { index: 1, id: 'call_b', function: { name: 'get_current_time', arguments: '{' } },
    ]);
    acc.pushDelta([
      { index: 0, function: { name: 'search', arguments: 'ery":"gufo"}' } },
      { index: 1, function: { arguments: '}' } },
    ]);

    expect(acc.hasCalls()).toBe(true);
    expect(acc.finalize()).toEqual([
      {
        id: 'call_a',
        type: 'function',
        function: { name: 'web_search', arguments: '{"query":"gufo"}' },
      },
      {
        id: 'call_b',
        type: 'function',
        function: { name: 'get_current_time', arguments: '{}' },
      },
    ]);
  });

  it('builds OpenAI tools list combining built-in and MCP tools', () => {
    const reg = buildOpenAiToolsList({
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        auto_approve_builtin: false,
      },
      kbList: [sampleKb],
      selectedKbIds: [],
      mcpTools: [sampleMcpTool],
    });

    expect(reg.hasBuiltinWebSearch).toBe(true);
    expect(reg.hasBuiltinRagSearch).toBe(true);
    expect(reg.hasBuiltinImageGen).toBe(true);
    expect(reg.tools.map((t) => t.function.name)).toEqual([
      'get_current_time',
      'web_search',
      'rag_search',
      'generate_image',
      'mcp__fs__read_file',
    ]);
    expect(reg.lookup.get('get_current_time')?.requireApproval).toBe(false);
    expect(reg.lookup.get('web_search')?.requireApproval).toBe(true);
    expect(reg.lookup.get('generate_image')?.requireApproval).toBe(true);
    expect(reg.lookup.get('mcp__fs__read_file')?.requireApproval).toBe(true);

    const noKbReg = buildOpenAiToolsList({
      mcpConfig: DEFAULT_MCP_CONFIG,
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      imageToolAvailable: false,
    });
    expect(noKbReg.hasBuiltinRagSearch).toBe(false);
    expect(noKbReg.hasBuiltinImageGen).toBe(false);
    expect(noKbReg.hasBuiltinCodeTools).toBe(false);
    expect(noKbReg.tools.map((t) => t.function.name)).toEqual(['get_current_time', 'web_search']);
  });

  it('registers coding tools only when workspacePath is bound and applies risk approval matrix', () => {
    const reg = buildOpenAiToolsList({
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        builtin_web_search: false,
        builtin_rag_search: false,
        builtin_datetime: false,
        builtin_image_gen: false,
        builtin_code_tools: true,
        auto_approve_code_read: true,
        auto_approve_code_write: false,
        auto_approve_code_exec: false,
      },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspacePath: 'D:\\Code\\Demo',
    });

    expect(reg.hasBuiltinCodeTools).toBe(true);
    expect(reg.tools.map((t) => t.function.name)).toEqual([
      'code_list_repos',
      'code_list_files',
      'code_read_file',
      'code_show_image',
      'code_search',
      'code_semantic_search',
      'code_git_info',
      'code_edit_file',
      'code_write_file',
      'code_run_command',
      'code_run_diagnostics',
    ]);
    expect(reg.lookup.get('code_list_repos')).toMatchObject({ risk: 'read', requireApproval: false });
    expect(reg.lookup.get('code_read_file')).toMatchObject({ risk: 'read', requireApproval: false });
    expect(reg.lookup.get('code_semantic_search')).toMatchObject({
      risk: 'read',
      requireApproval: false,
    });
    expect(reg.lookup.get('code_edit_file')).toMatchObject({ risk: 'write', requireApproval: true });
    expect(reg.lookup.get('code_write_file')).toMatchObject({ risk: 'write', requireApproval: true });
    expect(reg.lookup.get('code_run_command')).toMatchObject({ risk: 'exec', requireApproval: true });
    expect(reg.lookup.get('code_run_diagnostics')).toMatchObject({
      risk: 'exec',
      requireApproval: true,
    });

    // 除 code_list_repos 外的其餘 9 個工具皆接受選填 repo 參數
    for (const tool of reg.tools) {
      const props = (tool.function.parameters.properties ?? {}) as Record<string, unknown>;
      if (tool.function.name === 'code_list_repos') {
        expect(props.repo).toBeUndefined();
      } else {
        expect(props.repo).toBeDefined();
      }
    }

    // 僅傳入 workspaceRepos（無 workspacePath）時同樣會啟用程式工具
    const multiOnlyReg = buildOpenAiToolsList({
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: true },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspaceRepos: [
        {
          id: 'r1',
          projectId: 'p1',
          displayName: 'api',
          storageMode: 'managed',
          localPath: 'D:\\repos\\r1',
          remoteName: 'origin',
          remoteUrl: 'https://example.com/org/api.git',
          remoteHistory: [],
          defaultBranch: 'main',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    expect(multiOnlyReg.hasBuiltinCodeTools).toBe(true);

    const disabledReg = buildOpenAiToolsList({
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: false },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspacePath: 'D:\\Code\\Demo',
    });
    expect(disabledReg.hasBuiltinCodeTools).toBe(false);
  });

  it('normalizes generate_image arguments safely', () => {
    expect(normalizeGenerateImageArgs({ prompt: '   ' }, false).error).toMatch(/non-empty/);
    expect(
      normalizeGenerateImageArgs(
        { prompt: 'a cyberpunk owl', negative_prompt: ' blur ', size: '1344x768', steps: 99 },
        false,
      ).value,
    ).toEqual({
      prompt: 'a cyberpunk owl',
      negativePrompt: 'blur',
      size: '1344x768',
      steps: 60,
    });
    expect(
      normalizeGenerateImageArgs({ prompt: 'cat', size: 'bad-size', steps: 40 }, true).value,
    ).toEqual({
      prompt: 'cat',
      negativePrompt: '',
      size: '1024x1024',
      steps: 8,
    });
    expect(
      normalizeGenerateImageArgs({ prompt: 'icon', size: '512x512', save_path: ' assets/icon.png ' }, true).value,
    ).toEqual({
      prompt: 'icon',
      negativePrompt: '',
      size: '512x512',
      steps: 8,
      savePath: 'assets/icon.png',
    });
    expect(
      normalizeGenerateImageArgs({ prompt: 'sprite', size: '256x256' }, true).value?.size,
    ).toBe('256x256');
  });

  it('adds save_path, repo, and saveRequiresApproval to generate_image only in build mode with workspace', () => {
    const buildReg = buildOpenAiToolsList({
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        builtin_code_tools: true,
        auto_approve_code_write: false,
      },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspacePath: 'D:\\Code\\Demo',
      codeAgentMode: 'build',
    });
    const buildTool = buildReg.tools.find((t) => t.function.name === 'generate_image');
    const buildProps = buildTool?.function.parameters.properties as Record<string, unknown>;
    expect(buildProps.save_path).toBeDefined();
    expect(buildProps.repo).toBeDefined();
    expect((buildProps.size as { enum?: unknown }).enum).toBeUndefined();
    const buildEntry = buildReg.lookup.get('generate_image');
    expect(buildEntry?.kind === 'builtin' ? buildEntry.saveRequiresApproval : undefined).toBe(true);

    const buildAutoReg = buildOpenAiToolsList({
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        builtin_code_tools: true,
        auto_approve_code_write: false,
      },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspacePath: 'D:\\Code\\Demo',
      codeAgentMode: 'build',
      sessionAutoApprove: { write: true },
    });
    const buildAutoEntry = buildAutoReg.lookup.get('generate_image');
    expect(buildAutoEntry?.kind === 'builtin' ? buildAutoEntry.saveRequiresApproval : undefined).toBe(false);

    const planReg = buildOpenAiToolsList({
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: true },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
      workspacePath: 'D:\\Code\\Demo',
      codeAgentMode: 'plan',
    });
    const planTool = planReg.tools.find((t) => t.function.name === 'generate_image');
    const planProps = planTool?.function.parameters.properties as Record<string, unknown>;
    expect(planProps.save_path).toBeUndefined();
    expect(planProps.repo).toBeUndefined();
    const planEntry = planReg.lookup.get('generate_image');
    expect(planEntry?.kind === 'builtin' ? planEntry.saveRequiresApproval : undefined).toBeUndefined();

    const noWsReg = buildOpenAiToolsList({
      mcpConfig: { ...DEFAULT_MCP_CONFIG, builtin_code_tools: true },
      kbList: [],
      selectedKbIds: [],
      mcpTools: [],
    });
    const noWsTool = noWsReg.tools.find((t) => t.function.name === 'generate_image');
    const noWsProps = noWsTool?.function.parameters.properties as Record<string, unknown>;
    expect(noWsProps.save_path).toBeUndefined();
  });

  it('parses tool arguments safely and truncates oversized tool output', () => {
    expect(safeParseToolArgs('')).toEqual({ args: {} });
    expect(safeParseToolArgs('{"q":"hello"}')).toEqual({ args: { q: 'hello' } });
    expect(safeParseToolArgs('{bad').error).toMatch(/Invalid JSON/);
    expect(safeParseToolArgs('["arr"]').error).toMatch(/JSON object/);

    const huge = 'A'.repeat(200) + 'B'.repeat(200) + 'C'.repeat(200);
    const truncated = formatToolResultForModel(huge, 120);
    expect(truncated).toContain('truncated');
    expect(truncated.startsWith('A')).toBe(true);
    expect(truncated.endsWith('C')).toBe(true);

    const dt = JSON.parse(formatCurrentDateTimeToolResult(new Date('2026-12-19T05:00:00Z')));
    expect(dt.iso_utc).toBe('2026-12-19T05:00:00.000Z');
    expect(dt.weekday).toBe('Saturday');
  });
});
