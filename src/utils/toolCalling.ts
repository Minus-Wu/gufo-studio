import { KnowledgeBaseSummary, McpConfig, McpToolInfo, ProjectRepo } from '../types';
import { validateImageSize } from './imageModels';

export const DEFAULT_MCP_CONFIG: McpConfig = {
  builtin_web_search: true,
  builtin_rag_search: true,
  builtin_datetime: true,
  builtin_image_gen: true,
  builtin_code_tools: true,
  auto_approve_builtin: true,
  auto_approve_code_read: true,
  auto_approve_code_write: false,
  auto_approve_code_exec: false,
  max_tool_rounds: 5,
  servers: [],
};

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface AggregatedToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * 聚合 OpenAI Chat Completions SSE 串流中分片送達的 `delta.tool_calls`。
 */
export class ToolCallAccumulator {
  private calls = new Map<number, { id: string; name: string; args: string }>();
  private fallbackCounter = 0;

  pushDelta(deltas: ToolCallDelta[] | undefined): void {
    if (!deltas || deltas.length === 0) return;
    for (const d of deltas) {
      const idx =
        typeof d.index === 'number' && Number.isFinite(d.index) && d.index >= 0
          ? d.index
          : this.calls.size > 0 && !d.id && !d.function?.name
          ? Math.max(...Array.from(this.calls.keys()))
          : this.fallbackCounter++;

      const entry = this.calls.get(idx) ?? { id: '', name: '', args: '' };
      if (d.id) {
        entry.id = d.id;
      }
      if (d.function?.name) {
        entry.name += d.function.name;
      }
      if (d.function?.arguments) {
        entry.args += d.function.arguments;
      }
      this.calls.set(idx, entry);
    }
  }

  hasCalls(): boolean {
    for (const entry of this.calls.values()) {
      if (entry.name.trim().length > 0) return true;
    }
    return false;
  }

  finalize(): AggregatedToolCall[] {
    return Array.from(this.calls.entries())
      .sort((a, b) => a[0] - b[0])
      .filter(([, entry]) => entry.name.trim().length > 0)
      .map(([idx, entry]) => ({
        id: entry.id.trim() || `call_${idx + 1}`,
        type: 'function' as const,
        function: {
          name: entry.name.trim(),
          arguments: entry.args || '{}',
        },
      }));
  }
}

export type BuiltinToolId =
  | 'web_search'
  | 'rag_search'
  | 'get_current_time'
  | 'generate_image'
  | 'code_list_repos'
  | 'code_list_files'
  | 'code_read_file'
  | 'code_show_image'
  | 'code_search'
  | 'code_semantic_search'
  | 'code_git_info'
  | 'code_edit_file'
  | 'code_write_file'
  | 'code_run_command'
  | 'code_run_diagnostics';

export type ToolRiskLevel = 'read' | 'write' | 'exec';

export type RegisteredToolEntry =
  | {
      kind: 'builtin';
      builtinId: BuiltinToolId;
      name: string;
      sourceLabel: string;
      requireApproval: boolean;
      risk?: ToolRiskLevel;
      saveRequiresApproval?: boolean;
    }
  | {
      kind: 'mcp';
      serverId: string;
      serverName: string;
      toolName: string;
      name: string;
      sourceLabel: string;
      requireApproval: boolean;
      risk?: ToolRiskLevel;
    };

export interface BuiltToolsRegistry {
  tools: OpenAiToolDefinition[];
  lookup: Map<string, RegisteredToolEntry>;
  hasBuiltinWebSearch: boolean;
  hasBuiltinRagSearch: boolean;
  hasBuiltinImageGen: boolean;
  hasBuiltinCodeTools: boolean;
}

export function buildOpenAiToolsList(params: {
  mcpConfig: McpConfig;
  kbList: KnowledgeBaseSummary[];
  selectedKbIds: string[];
  mcpTools: McpToolInfo[];
  imageToolAvailable?: boolean;
  workspacePath?: string;
  workspaceRepos?: ProjectRepo[];
  codeAgentMode?: 'build' | 'plan';
  sessionAutoApprove?: { write?: boolean; exec?: boolean };
  includeImageGen?: boolean;
  forceCodeTools?: boolean;
}): BuiltToolsRegistry {
  const {
    mcpConfig,
    kbList,
    selectedKbIds,
    mcpTools,
    imageToolAvailable = true,
    workspacePath,
    workspaceRepos = [],
    codeAgentMode = 'build',
    sessionAutoApprove,
    includeImageGen = true,
    forceCodeTools = false,
  } = params;
  const tools: OpenAiToolDefinition[] = [];
  const lookup = new Map<string, RegisteredToolEntry>();
  let hasBuiltinWebSearch = false;
  let hasBuiltinRagSearch = false;
  let hasBuiltinImageGen = false;
  let hasBuiltinCodeTools = false;
  const requireBuiltinApproval = !mcpConfig.auto_approve_builtin;

  if (mcpConfig.builtin_datetime) {
    const name = 'get_current_time';
    tools.push({
      type: 'function',
      function: {
        name,
        description:
          'Get the current local date, time, day of week, and timezone offset of the user device.',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    });
    lookup.set(name, {
      kind: 'builtin',
      builtinId: 'get_current_time',
      name,
      sourceLabel: 'builtin',
      requireApproval: false,
    });
  }

  if (mcpConfig.builtin_web_search) {
    const name = 'web_search';
    hasBuiltinWebSearch = true;
    tools.push({
      type: 'function',
      function: {
        name,
        description:
          'Search the web for up-to-date facts, documentation, news, or recent releases.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Concise search query keywords.',
            },
          },
          required: ['query'],
        },
      },
    });
    lookup.set(name, {
      kind: 'builtin',
      builtinId: 'web_search',
      name,
      sourceLabel: 'builtin',
      requireApproval: requireBuiltinApproval,
    });
  }

  const effectiveKbs =
    selectedKbIds.length > 0
      ? kbList.filter((kb) => selectedKbIds.includes(kb.id))
      : kbList;

  if (mcpConfig.builtin_rag_search && effectiveKbs.length > 0) {
    const name = 'rag_search';
    hasBuiltinRagSearch = true;
    const kbSummary = effectiveKbs.map((k) => `${k.name} (id=${k.id})`).join(', ');
    tools.push({
      type: 'function',
      function: {
        name,
        description: `Search the user's local knowledge bases (RAG). Available KBs: ${kbSummary}.`,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Semantic or keyword search query for the knowledge base.',
            },
            kb_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional subset of knowledge base IDs to search.',
            },
          },
          required: ['query'],
        },
      },
    });
    lookup.set(name, {
      kind: 'builtin',
      builtinId: 'rag_search',
      name,
      sourceLabel: 'builtin',
      requireApproval: requireBuiltinApproval,
    });
  }

  const normalizedWorkspace = (workspacePath ?? '').trim();
  const isPlanMode = codeAgentMode === 'plan';
  const hasWorkspace = normalizedWorkspace.length > 0 || workspaceRepos.length > 0;
  const canWriteWorkspace =
    (forceCodeTools || mcpConfig.builtin_code_tools !== false) && hasWorkspace && !isPlanMode;

  if (includeImageGen && mcpConfig.builtin_image_gen !== false && imageToolAvailable) {
    const name = 'generate_image';
    hasBuiltinImageGen = true;
    const baseDescription =
      'Generate an image using the local Gufo image generation sidecar engine and display it directly in the chat message. Write a detailed English prompt describing subject, composition, lighting, and style.';
    const description = canWriteWorkspace
      ? `${baseDescription} Optionally pass save_path to also save the generated PNG directly into the bound workspace repository.`
      : baseDescription;
    const properties: Record<string, unknown> = {
      prompt: {
        type: 'string',
        description: 'Detailed English text-to-image prompt.',
      },
      negative_prompt: {
        type: 'string',
        description: 'Optional things to avoid in the generated image.',
      },
      size: {
        type: 'string',
        description:
          'Optional output image dimensions as WxH (multiples of 32, e.g. 1024x1024, 512x512, 1344x768, 768x1344, 1152x896, 896x1152, 1536x1024, 1024x1536; default 1024x1024).',
      },
      steps: {
        type: 'integer',
        description: 'Optional inference steps (ignored on Turbo models, which always use 8).',
      },
    };
    if (canWriteWorkspace) {
      properties.save_path = {
        type: 'string',
        description:
          'Optional relative PNG file path inside the bound workspace to save the generated image.',
      };
      properties.repo = {
        type: 'string',
        description:
          'Optional target repository name or id when the project has multiple repositories; defaults to the active repository.',
      };
    }
    tools.push({
      type: 'function',
      function: {
        name,
        description,
        parameters: {
          type: 'object',
          properties,
          required: ['prompt'],
        },
      },
    });
    lookup.set(name, {
      kind: 'builtin',
      builtinId: 'generate_image',
      name,
      sourceLabel: 'builtin',
      requireApproval: requireBuiltinApproval,
      saveRequiresApproval: canWriteWorkspace
        ? sessionAutoApprove?.write
          ? false
          : mcpConfig.auto_approve_code_write !== true
        : undefined,
    });
  }

  if ((forceCodeTools || mcpConfig.builtin_code_tools !== false) && hasWorkspace) {
    hasBuiltinCodeTools = true;
    const requireCodeRead = forceCodeTools ? false : mcpConfig.auto_approve_code_read === false;
    const requireCodeWrite = sessionAutoApprove?.write
      ? false
      : mcpConfig.auto_approve_code_write !== true;
    const requireCodeExec = sessionAutoApprove?.exec
      ? false
      : mcpConfig.auto_approve_code_exec !== true;

    const repoParamProp = {
      repo: {
        type: 'string',
        description:
          'Optional target repository name or id when the project has multiple repositories; defaults to the active repository.',
      },
    };

    const registerCodeTool = (
      builtinId: BuiltinToolId,
      description: string,
      parameters: Record<string, unknown>,
      risk: ToolRiskLevel,
      requireApproval: boolean,
      injectRepoParam = true,
    ) => {
      const finalParams =
        injectRepoParam && parameters.type === 'object'
          ? {
              ...parameters,
              properties: {
                ...((parameters.properties as Record<string, unknown> | undefined) ?? {}),
                ...repoParamProp,
              },
            }
          : parameters;
      tools.push({ type: 'function', function: { name: builtinId, description, parameters: finalParams } });
      lookup.set(builtinId, {
        kind: 'builtin',
        builtinId,
        name: builtinId,
        sourceLabel: 'workspace',
        requireApproval,
        risk,
      });
    };

    registerCodeTool(
      'code_list_repos',
      'List all Git repositories managed or linked under the current project, including active flag, storage mode, remote URL, and current branch.',
      {
        type: 'object',
        properties: {},
      },
      'read',
      requireCodeRead,
      false,
    );

    registerCodeTool(
      'code_list_files',
      'List files and directories inside the bound project workspace (automatically ignores node_modules, .git, target, dist, etc.).',
      {
        type: 'object',
        properties: {
          subdir: { type: 'string', description: 'Optional relative subdirectory path.' },
          max_depth: { type: 'integer', description: 'Optional max recursion depth (default 6).' },
          query: { type: 'string', description: 'Optional case-insensitive filename substring filter.' },
        },
      },
      'read',
      requireCodeRead,
    );

    registerCodeTool(
      'code_read_file',
      'Read a UTF-8 text file inside the bound workspace with 1-based line numbers. Use start_line and end_line for large files.',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path within the workspace.' },
          start_line: { type: 'integer', description: 'Optional 1-based start line.' },
          end_line: { type: 'integer', description: 'Optional 1-based inclusive end line.' },
        },
        required: ['path'],
      },
      'read',
      requireCodeRead,
    );

    registerCodeTool(
      'code_show_image',
      'Embed an image file from the bound workspace (PNG, JPEG, WebP, GIF, or BMP) directly into your chat reply so the user can view it inline. Use this whenever the user asks to see a screenshot, render, or image file.',
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative image file path within the workspace (e.g. "shots/a.jpg").' },
          caption: { type: 'string', description: 'Optional short caption describing the image.' },
        },
        required: ['path'],
      },
      'read',
      requireCodeRead,
    );

    registerCodeTool(
      'code_search',
      'Search for a text substring across UTF-8 source files in the bound workspace.',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text substring to search for.' },
          subdir: { type: 'string', description: 'Optional relative subdirectory to restrict search.' },
          file_ext: { type: 'string', description: 'Optional file extension filter (e.g. "ts", "rs").' },
          case_sensitive: { type: 'boolean', description: 'Whether matching is case-sensitive.' },
        },
        required: ['query'],
      },
      'read',
      requireCodeRead,
    );

    registerCodeTool(
      'code_semantic_search',
      'Semantically search the indexed codebase (FTS5 + embeddings + rerank when enabled) to find relevant functions, modules, or architectural concepts.',
      {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Natural language or symbol query describing what code you need.' },
          top_k: { type: 'integer', description: 'Optional maximum number of code chunks to return (1–30).' },
        },
        required: ['query'],
      },
      'read',
      requireCodeRead,
    );

    registerCodeTool(
      'code_git_info',
      'Inspect git branch, working tree status, and optional unified diff for the bound workspace.',
      {
        type: 'object',
        properties: {
          include_diff: { type: 'boolean', description: 'Set true to include git diff output.' },
          diff_path: { type: 'string', description: 'Optional relative file path for git diff.' },
        },
      },
      'read',
      requireCodeRead,
    );

    if (!isPlanMode) {
      registerCodeTool(
        'code_edit_file',
        'Make a targeted search-and-replace edit in an existing workspace file. Provide enough surrounding context in old_text so it matches uniquely.',
        {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path of the file to edit.' },
            old_text: { type: 'string', description: 'Exact existing text to replace.' },
            new_text: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
          },
          required: ['path', 'old_text', 'new_text'],
        },
        'write',
        requireCodeWrite,
      );

      registerCodeTool(
        'code_write_file',
        'Create a new file or overwrite an existing text file inside the bound workspace (parent directories are created automatically).',
        {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path of the file to write.' },
            content: { type: 'string', description: 'Full UTF-8 file contents.' },
          },
          required: ['path', 'content'],
        },
        'write',
        requireCodeWrite,
      );

      registerCodeTool(
        'code_run_command',
        'Execute a shell command in the bound workspace root directory (PowerShell on Windows, sh on Unix) to run tests, builds, linters, or git commands.',
        {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command string to execute.' },
            timeout_secs: { type: 'integer', description: 'Optional timeout in seconds (1–300, default 30; use 120–300 for slow builds/tests).' },
          },
          required: ['command'],
        },
        'exec',
        requireCodeExec,
      );

      registerCodeTool(
        'code_run_diagnostics',
        'Run a compiler, type-checker, or linter (auto-detected or specified) in the bound workspace and return structured diagnostics (file, line, column, severity, code, message).',
        {
          type: 'object',
          properties: {
            checker: {
              type: 'string',
              description: 'Optional checker id (e.g. "tsc", "eslint", "cargo", "clippy", "ruff", "go"). Auto-detects the primary checker when omitted.',
            },
            command: {
              type: 'string',
              description: 'Optional custom checker command to override the detected default.',
            },
            timeout_secs: {
              type: 'integer',
              description: 'Optional timeout in seconds (1–300, default 90).',
            },
          },
        },
        'exec',
        requireCodeExec,
      );
    }
  }

  for (const mt of mcpTools) {
    if (!mt.qualified_name || lookup.has(mt.qualified_name)) continue;
    const schema =
      mt.input_schema && typeof mt.input_schema === 'object'
        ? mt.input_schema
        : { type: 'object', properties: {} };
    tools.push({
      type: 'function',
      function: {
        name: mt.qualified_name,
        description: mt.description || `MCP tool ${mt.tool_name} from ${mt.server_name}`,
        parameters: schema,
      },
    });
    lookup.set(mt.qualified_name, {
      kind: 'mcp',
      serverId: mt.server_id,
      serverName: mt.server_name,
      toolName: mt.tool_name,
      name: mt.qualified_name,
      sourceLabel: `MCP:${mt.server_name || mt.server_id}`,
      requireApproval: mt.require_approval,
    });
  }

  return {
    tools,
    lookup,
    hasBuiltinWebSearch,
    hasBuiltinRagSearch,
    hasBuiltinImageGen,
    hasBuiltinCodeTools,
  };
}

export interface NormalizedGenerateImageArgs {
  prompt: string;
  negativePrompt: string;
  size: string;
  steps: number;
  savePath?: string;
}

export function normalizeGenerateImageArgs(
  args: Record<string, unknown>,
  isTurbo: boolean,
): { value?: NormalizedGenerateImageArgs; error?: string } {
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return { error: 'Image prompt must be a non-empty string.' };
  }
  const negativePrompt =
    typeof args.negative_prompt === 'string' ? args.negative_prompt.trim() : '';
  const rawSize = typeof args.size === 'string' ? args.size.trim() : '';
  const size = rawSize && !validateImageSize(rawSize) ? rawSize : '1024x1024';
  const rawSteps = Number(args.steps);
  const steps = isTurbo
    ? 8
    : Number.isFinite(rawSteps) && rawSteps > 0
    ? Math.min(60, Math.max(4, Math.trunc(rawSteps)))
    : 28;
  const savePath = typeof args.save_path === 'string' ? args.save_path.trim() : '';
  return {
    value: {
      prompt,
      negativePrompt,
      size,
      steps,
      ...(savePath ? { savePath } : {}),
    },
  };
}

export function safeParseToolArgs(raw: string): {
  args: Record<string, unknown>;
  error?: string;
} {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { args: {} };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return {
      args: {},
      error: 'Tool arguments must be a JSON object.',
    };
  } catch (err: unknown) {
    return {
      args: {},
      error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function formatToolResultForModel(raw: string, maxChars = 16000): string {
  if (raw.length <= maxChars) {
    return raw;
  }
  const headLen = Math.floor(maxChars * 0.72);
  const tailLen = Math.floor(maxChars * 0.22);
  const omitted = raw.length - headLen - tailLen;
  return `${raw.slice(0, headLen)}\n\n... [truncated ${omitted} chars] ...\n\n${raw.slice(-tailLen)}`;
}

export function formatCurrentDateTimeToolResult(now = new Date()): string {
  const tzOffsetMin = -now.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(tzOffsetMin);
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0');
  const mm = String(absMin % 60).padStart(2, '0');
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
  return JSON.stringify(
    {
      local_time: now.toLocaleString(),
      iso_utc: now.toISOString(),
      weekday,
      timezone,
      utc_offset: `${sign}${hh}:${mm}`,
    },
    null,
    2,
  );
}
