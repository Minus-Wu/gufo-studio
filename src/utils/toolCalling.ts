import { KnowledgeBaseSummary, McpConfig, McpToolInfo } from '../types';

export const DEFAULT_MCP_CONFIG: McpConfig = {
  builtin_web_search: true,
  builtin_rag_search: true,
  builtin_datetime: true,
  auto_approve_builtin: true,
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

export type RegisteredToolEntry =
  | {
      kind: 'builtin';
      builtinId: 'web_search' | 'rag_search' | 'get_current_time';
      name: string;
      sourceLabel: string;
      requireApproval: boolean;
    }
  | {
      kind: 'mcp';
      serverId: string;
      serverName: string;
      toolName: string;
      name: string;
      sourceLabel: string;
      requireApproval: boolean;
    };

export interface BuiltToolsRegistry {
  tools: OpenAiToolDefinition[];
  lookup: Map<string, RegisteredToolEntry>;
  hasBuiltinWebSearch: boolean;
  hasBuiltinRagSearch: boolean;
}

export function buildOpenAiToolsList(params: {
  mcpConfig: McpConfig;
  kbList: KnowledgeBaseSummary[];
  selectedKbIds: string[];
  mcpTools: McpToolInfo[];
}): BuiltToolsRegistry {
  const { mcpConfig, kbList, selectedKbIds, mcpTools } = params;
  const tools: OpenAiToolDefinition[] = [];
  const lookup = new Map<string, RegisteredToolEntry>();
  let hasBuiltinWebSearch = false;
  let hasBuiltinRagSearch = false;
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

  return { tools, lookup, hasBuiltinWebSearch, hasBuiltinRagSearch };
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
