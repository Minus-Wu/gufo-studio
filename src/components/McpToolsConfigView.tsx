import React, { useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  Unplug,
  Wrench,
  X,
} from 'lucide-react';
import {
  McpServerConfig,
  McpToolCallResult,
  McpToolInfo,
  McpTransport,
} from '../types';
import { useStudioStore } from '../store/useStudioStore';
import { useSettingsDraft } from '../utils/useSettingsDraft';
import { useT } from '../utils/useI18n';
import { SettingsActionBar } from './SettingsActionBar';
import { useConfirm, useToast } from './ToastProvider';

interface ServerDraft {
  id: string;
  name: string;
  transport: McpTransport;
  command: string;
  argsText: string;
  envText: string;
  url: string;
  headersText: string;
  require_approval: boolean;
  enabled: boolean;
}

const EMPTY_DRAFT: ServerDraft = {
  id: '',
  name: '',
  transport: 'http',
  command: '',
  argsText: '',
  envText: '{}',
  url: '',
  headersText: '{}',
  require_approval: true,
  enabled: true,
};

function parseKeyValueJson(raw: string, label: string): Record<string, string> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed: unknown = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (k.trim()) {
      out[k.trim()] = String(v ?? '');
    }
  }
  return out;
}

function makeServerId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  const rand = Math.random().toString(36).slice(2, 6);
  return slug ? `${slug}-${rand}` : `mcp-${rand}`;
}

export const McpToolsConfigView: React.FC = () => {
  const { t } = useT();
  const toast = useToast();
  const confirm = useConfirm();

  const mcpConfig = useStudioStore((s) => s.mcpConfig);
  const mcpStatuses = useStudioStore((s) => s.mcpStatuses);
  const mcpTools = useStudioStore((s) => s.mcpTools);
  const saveMcpConfig = useStudioStore((s) => s.saveMcpConfig);
  const refreshMcpState = useStudioStore((s) => s.refreshMcpState);

  const { form, setForm } = useSettingsDraft('mcp');

  const [savingPolicy, setSavingPolicy] = useState(false);
  const [savedPolicyOk, setSavedPolicyOk] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ServerDraft>(EMPTY_DRAFT);

  const [busyServerId, setBusyServerId] = useState<string | null>(null);
  const [expandedServerId, setExpandedServerId] = useState<string | null>(null);

  const [testTarget, setTestTarget] = useState<{
    serverId: string;
    toolName: string;
  } | null>(null);
  const [testArgsText, setTestArgsText] = useState('{}');
  const [testRunning, setTestRunning] = useState(false);
  const [testOutput, setTestOutput] = useState<McpToolCallResult | null>(null);

  const statusMap = useMemo(() => {
    const map = new Map<string, (typeof mcpStatuses)[number]>();
    for (const st of mcpStatuses) {
      map.set(st.id, st);
    }
    return map;
  }, [mcpStatuses]);

  const toolsByServer = useMemo(() => {
    const map = new Map<string, McpToolInfo[]>();
    for (const tool of mcpTools) {
      const list = map.get(tool.server_id) ?? [];
      list.push(tool);
      map.set(tool.server_id, list);
    }
    return map;
  }, [mcpTools]);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPolicy(true);
    try {
      await saveMcpConfig(form);
      setSavedPolicyOk(true);
      setTimeout(() => setSavedPolicyOk(false), 2500);
      toast.success(t('mcp.savedToast'));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPolicy(false);
    }
  };

  const openNewForm = (preset?: 'filesystem' | 'http') => {
    setEditingId(null);
    if (preset === 'filesystem') {
      setDraft({
        id: '',
        name: 'Filesystem',
        transport: 'stdio',
        command: 'npx',
        argsText: '-y @modelcontextprotocol/server-filesystem .',
        envText: '{}',
        url: '',
        headersText: '{}',
        require_approval: true,
        enabled: true,
      });
    } else if (preset === 'http') {
      setDraft({
        id: '',
        name: 'Local HTTP MCP',
        transport: 'http',
        command: '',
        argsText: '',
        envText: '{}',
        url: 'http://127.0.0.1:8080/mcp',
        headersText: '{}',
        require_approval: true,
        enabled: true,
      });
    } else {
      setDraft(EMPTY_DRAFT);
    }
    setShowForm(true);
  };

  const openEditForm = (srv: McpServerConfig) => {
    setEditingId(srv.id);
    setDraft({
      id: srv.id,
      name: srv.name,
      transport: srv.transport,
      command: srv.command,
      argsText: srv.args.join(' '),
      envText: JSON.stringify(srv.env || {}, null, 2),
      url: srv.url,
      headersText: JSON.stringify(srv.headers || {}, null, 2),
      require_approval: srv.require_approval,
      enabled: srv.enabled,
    });
    setShowForm(true);
  };

  const handleSubmitServer = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = draft.name.trim();
    if (!trimmedName) return;
    if (draft.transport === 'stdio' && !draft.command.trim()) {
      toast.error(t('mcp.errMissingCommand'));
      return;
    }
    if (draft.transport === 'http' && !draft.url.trim()) {
      toast.error(t('mcp.errMissingUrl'));
      return;
    }

    let envObj: Record<string, string>;
    let headersObj: Record<string, string>;
    try {
      envObj = parseKeyValueJson(draft.envText, 'env');
      headersObj = parseKeyValueJson(draft.headersText, 'headers');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
      return;
    }

    const args = draft.argsText
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const serverEntry: McpServerConfig = {
      id: editingId || draft.id.trim() || makeServerId(trimmedName),
      name: trimmedName,
      enabled: draft.enabled,
      transport: draft.transport,
      command: draft.command.trim(),
      args,
      env: envObj,
      url: draft.url.trim(),
      headers: headersObj,
      require_approval: draft.require_approval,
    };

    const nextServers = editingId
      ? mcpConfig.servers.map((s) => (s.id === editingId ? serverEntry : s))
      : [...mcpConfig.servers, serverEntry];

    try {
      await saveMcpConfig({ ...mcpConfig, servers: nextServers });
      setShowForm(false);
      setEditingId(null);
      toast.success(t('mcp.serverSavedToast'));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteServer = async (srv: McpServerConfig) => {
    const ok = await confirm({
      title: t('mcp.deleteTitle'),
      message: t('mcp.deleteConfirm', { name: srv.name }),
      confirmText: t('common.confirm'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      const nextServers = mcpConfig.servers.filter((s) => s.id !== srv.id);
      await saveMcpConfig({ ...mcpConfig, servers: nextServers });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleConnect = async (srv: McpServerConfig, connected: boolean) => {
    setBusyServerId(srv.id);
    try {
      if (connected) {
        await invoke('mcp_disconnect_server', { serverId: srv.id });
        toast.info(t('mcp.disconnectedToast', { name: srv.name }));
      } else {
        const res = await invoke<{ tools_count: number }>('mcp_connect_server', {
          serverId: srv.id,
        });
        toast.success(
          t('mcp.connectedToast', { name: srv.name, count: res.tools_count }),
        );
        setExpandedServerId(srv.id);
      }
      await refreshMcpState();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
      await refreshMcpState();
    } finally {
      setBusyServerId(null);
    }
  };

  const handleRefreshTools = async (srv: McpServerConfig) => {
    setBusyServerId(srv.id);
    try {
      const tools = await invoke<McpToolInfo[]>('mcp_refresh_tools', {
        serverId: srv.id,
      });
      await refreshMcpState();
      toast.success(t('mcp.refreshedToast', { count: tools.length }));
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyServerId(null);
    }
  };

  const handleToggleApproval = async (srv: McpServerConfig) => {
    const nextServers = mcpConfig.servers.map((s) =>
      s.id === srv.id ? { ...s, require_approval: !s.require_approval } : s,
    );
    try {
      await saveMcpConfig({ ...mcpConfig, servers: nextServers });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRunTestCall = async () => {
    if (!testTarget || testRunning) return;
    let parsedArgs: Record<string, unknown>;
    try {
      const val: unknown = JSON.parse(testArgsText.trim() || '{}');
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        throw new Error('Arguments must be a JSON object.');
      }
      parsedArgs = val as Record<string, unknown>;
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
      return;
    }

    setTestRunning(true);
    setTestOutput(null);
    try {
      const res = await invoke<McpToolCallResult>('mcp_call_tool', {
        serverId: testTarget.serverId,
        toolName: testTarget.toolName,
        arguments: parsedArgs,
      });
      setTestOutput(res);
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setTestRunning(false);
    }
  };

  return (
    <>
      {/* 卡片一：內建 Agent 工具與安全策略 */}
      <form id="mcp-policy-form" className="config-card" onSubmit={handleSavePolicy}>
        <div className="card-title">
          <Wrench size={18} color="var(--text-cyan)" />
          <span>{t('mcp.builtinTitle')}</span>
        </div>
        <div className="card-subtitle">{t('mcp.builtinDesc')}</div>

        <div className="mcp-toggle-grid">
          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.builtin_web_search}
              onChange={(e) =>
                setForm((p) => ({ ...p, builtin_web_search: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">web_search</div>
              <div className="mcp-check-desc">{t('mcp.builtinWebDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.builtin_rag_search}
              onChange={(e) =>
                setForm((p) => ({ ...p, builtin_rag_search: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">rag_search</div>
              <div className="mcp-check-desc">{t('mcp.builtinRagDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.builtin_datetime}
              onChange={(e) =>
                setForm((p) => ({ ...p, builtin_datetime: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">get_current_time</div>
              <div className="mcp-check-desc">{t('mcp.builtinTimeDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.builtin_image_gen ?? true}
              onChange={(e) =>
                setForm((p) => ({ ...p, builtin_image_gen: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">generate_image</div>
              <div className="mcp-check-desc">{t('mcp.builtinImageDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.builtin_code_tools ?? true}
              onChange={(e) =>
                setForm((p) => ({ ...p, builtin_code_tools: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">code_workspace</div>
              <div className="mcp-check-desc">{t('mcp.builtinCodeDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.auto_approve_builtin}
              onChange={(e) =>
                setForm((p) => ({ ...p, auto_approve_builtin: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">{t('mcp.autoApproveBuiltin')}</div>
              <div className="mcp-check-desc">{t('mcp.autoApproveBuiltinDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.auto_approve_code_read ?? true}
              onChange={(e) =>
                setForm((p) => ({ ...p, auto_approve_code_read: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">{t('mcp.autoApproveCodeRead')}</div>
              <div className="mcp-check-desc">{t('mcp.autoApproveCodeReadDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.auto_approve_code_write ?? false}
              onChange={(e) =>
                setForm((p) => ({ ...p, auto_approve_code_write: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">{t('mcp.autoApproveCodeWrite')}</div>
              <div className="mcp-check-desc">{t('mcp.autoApproveCodeWriteDesc')}</div>
            </div>
          </label>

          <label className="mcp-check-row">
            <input
              type="checkbox"
              checked={form.auto_approve_code_exec ?? false}
              onChange={(e) =>
                setForm((p) => ({ ...p, auto_approve_code_exec: e.target.checked }))
              }
            />
            <div>
              <div className="mcp-check-title">{t('mcp.autoApproveCodeExec')}</div>
              <div className="mcp-check-desc">{t('mcp.autoApproveCodeExecDesc')}</div>
            </div>
          </label>
        </div>

        <div className="mcp-policy-footer">
          <label className="mcp-rounds-field">
            <span>{t('mcp.maxRounds')}</span>
            <input
              type="number"
              className="form-input"
              min={1}
              max={200}
              value={form.max_tool_rounds}
              onChange={(e) =>
                setForm((p) => ({
                  ...p,
                  max_tool_rounds: Math.min(200, Math.max(1, Number(e.target.value) || 1)),
                }))
              }
            />
          </label>
        </div>
      </form>

      {/* 卡片二：外部 MCP Server 管理與工具測試台 */}
      <div className="config-card">
        <div
          className="card-title"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Plug size={18} color="var(--text-green)" />
            <span>{t('mcp.serversTitle')}</span>
            <span className="metrics-summary-pill">
              {t('mcp.toolsLoadedCount', { count: mcpTools.length })}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={() => openNewForm('filesystem')}
            >
              {t('mcp.presetFs')}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={() => openNewForm('http')}
            >
              {t('mcp.presetHttp')}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={() => openNewForm()}
            >
              <Plus size={13} />
              <span>{t('mcp.addServer')}</span>
            </button>
          </div>
        </div>
        <div className="card-subtitle">{t('mcp.serversDesc')}</div>

        {showForm && (
          <form className="mcp-server-form" onSubmit={handleSubmitServer}>
            <div className="mcp-form-grid">
              <div className="form-group">
                <label className="form-label">{t('mcp.serverName')}</label>
                <input
                  type="text"
                  className="form-input"
                  value={draft.name}
                  placeholder="e.g. Filesystem / GitHub MCP"
                  onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label">{t('mcp.transport')}</label>
                <select
                  className="form-input"
                  value={draft.transport}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, transport: e.target.value as McpTransport }))
                  }
                >
                  <option value="http">HTTP (Streamable HTTP)</option>
                  <option value="stdio">Stdio (Local Process)</option>
                </select>
              </div>
            </div>

            {draft.transport === 'stdio' ? (
              <>
                <div className="mcp-form-grid">
                  <div className="form-group">
                    <label className="form-label">{t('mcp.command')}</label>
                    <input
                      type="text"
                      className="form-input"
                      value={draft.command}
                      placeholder="npx / node / python / uvx"
                      onChange={(e) => setDraft((p) => ({ ...p, command: e.target.value }))}
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">{t('mcp.args')}</label>
                    <input
                      type="text"
                      className="form-input"
                      value={draft.argsText}
                      placeholder="-y @modelcontextprotocol/server-filesystem ."
                      onChange={(e) => setDraft((p) => ({ ...p, argsText: e.target.value }))}
                    />
                  </div>
                </div>
                <div className="form-group">
                  <label className="form-label">{t('mcp.envJson')}</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    value={draft.envText}
                    onChange={(e) => setDraft((p) => ({ ...p, envText: e.target.value }))}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="form-group">
                  <label className="form-label">{t('mcp.url')}</label>
                  <input
                    type="text"
                    className="form-input"
                    value={draft.url}
                    placeholder="http://127.0.0.1:8080/mcp"
                    onChange={(e) => setDraft((p) => ({ ...p, url: e.target.value }))}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">{t('mcp.headersJson')}</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    value={draft.headersText}
                    onChange={(e) => setDraft((p) => ({ ...p, headersText: e.target.value }))}
                  />
                </div>
              </>
            )}

            <label className="mcp-check-inline">
              <input
                type="checkbox"
                checked={draft.require_approval}
                onChange={(e) =>
                  setDraft((p) => ({ ...p, require_approval: e.target.checked }))
                }
              />
              <span>{t('mcp.requireApproval')}</span>
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowForm(false)}
              >
                {t('common.cancel')}
              </button>
              <button type="submit" className="btn btn-emerald">
                {t('mcp.saveServer')}
              </button>
            </div>
          </form>
        )}

        {mcpConfig.servers.length === 0 ? (
          <div className="rag-empty-hint">{t('mcp.emptyServers')}</div>
        ) : (
          <div className="mcp-server-list">
            {mcpConfig.servers.map((srv) => {
              const st = statusMap.get(srv.id);
              const connected = Boolean(st?.connected);
              const tools = toolsByServer.get(srv.id) ?? [];
              const isBusy = busyServerId === srv.id;
              const isExpanded = expandedServerId === srv.id;

              return (
                <div key={srv.id} className="mcp-server-card">
                  <div className="mcp-server-row">
                    <div className="mcp-server-info">
                      <span className={`status-dot ${connected ? 'running' : 'stopped'}`} />
                      <strong>{srv.name}</strong>
                      <span className="rag-type-badge">{srv.transport.toUpperCase()}</span>
                      <span className="mcp-server-target">
                        {srv.transport === 'http'
                          ? srv.url
                          : `${srv.command} ${srv.args.join(' ')}`.trim()}
                      </span>
                      {connected && (
                        <span className="rag-embed-pill">
                          {t('mcp.toolsLoadedCount', { count: tools.length })}
                        </span>
                      )}
                    </div>

                    <div className="mcp-server-actions">
                      <button
                        type="button"
                        className={`btn-secondary-sm ${srv.require_approval ? 'active' : ''}`}
                        onClick={() => void handleToggleApproval(srv)}
                        title={t('mcp.requireApproval')}
                      >
                        <ShieldCheck size={12} />
                        <span>
                          {srv.require_approval ? t('mcp.approvalOn') : t('mcp.approvalOff')}
                        </span>
                      </button>

                      <button
                        type="button"
                        className={`btn ${connected ? 'btn-danger' : 'btn-emerald'}`}
                        style={{ fontSize: 12, padding: '4px 10px' }}
                        disabled={isBusy}
                        onClick={() => void handleToggleConnect(srv, connected)}
                      >
                        {isBusy ? (
                          <Loader2 size={12} className="spin-icon" />
                        ) : connected ? (
                          <Unplug size={12} />
                        ) : (
                          <Plug size={12} />
                        )}
                        <span>{connected ? t('mcp.disconnect') : t('mcp.connect')}</span>
                      </button>

                      {connected && (
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          disabled={isBusy}
                          onClick={() => void handleRefreshTools(srv)}
                          title={t('common.refresh')}
                        >
                          <RefreshCw size={12} />
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn-secondary-sm"
                        onClick={() => openEditForm(srv)}
                      >
                        {t('mcp.edit')}
                      </button>

                      <button
                        type="button"
                        className="btn-secondary-sm danger"
                        onClick={() => void handleDeleteServer(srv)}
                      >
                        <Trash2 size={12} />
                      </button>

                      {connected && (
                        <button
                          type="button"
                          className="btn-secondary-sm"
                          onClick={() =>
                            setExpandedServerId((prev) => (prev === srv.id ? null : srv.id))
                          }
                        >
                          {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </button>
                      )}
                    </div>
                  </div>

                  {st?.last_error && (
                    <div className="mcp-server-error">{st.last_error}</div>
                  )}

                  {connected && isExpanded && (
                    <div className="mcp-tools-list">
                      {tools.length === 0 ? (
                        <div className="rag-empty-hint">{t('mcp.noTools')}</div>
                      ) : (
                        tools.map((tool) => {
                          const isTesting =
                            testTarget?.serverId === srv.id &&
                            testTarget?.toolName === tool.tool_name;
                          return (
                            <div key={tool.qualified_name} className="mcp-tool-item">
                              <div className="mcp-tool-item-top">
                                <div>
                                  <code className="mcp-tool-name">{tool.tool_name}</code>
                                  <span className="mcp-tool-qual">({tool.qualified_name})</span>
                                  {tool.description && (
                                    <div className="mcp-tool-desc">{tool.description}</div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="btn-secondary-sm"
                                  onClick={() => {
                                    if (isTesting) {
                                      setTestTarget(null);
                                      setTestOutput(null);
                                    } else {
                                      setTestTarget({
                                        serverId: srv.id,
                                        toolName: tool.tool_name,
                                      });
                                      setTestArgsText('{}');
                                      setTestOutput(null);
                                    }
                                  }}
                                >
                                  {isTesting ? <X size={12} /> : <Play size={12} />}
                                  <span>{isTesting ? t('common.close') : t('mcp.testTool')}</span>
                                </button>
                              </div>

                              {isTesting && (
                                <div className="mcp-test-box">
                                  <textarea
                                    className="form-input"
                                    rows={3}
                                    value={testArgsText}
                                    onChange={(e) => setTestArgsText(e.target.value)}
                                  />
                                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      style={{ fontSize: 12, padding: '4px 10px' }}
                                      disabled={testRunning}
                                      onClick={() => void handleRunTestCall()}
                                    >
                                      {testRunning ? (
                                        <Loader2 size={12} className="spin-icon" />
                                      ) : (
                                        <Play size={12} />
                                      )}
                                      <span>{t('mcp.runTest')}</span>
                                    </button>
                                  </div>
                                  {testOutput && (
                                    <pre className="tool-trace-pre selectable">
                                      {`[${testOutput.is_error ? 'ERROR' : 'OK'} · ${testOutput.elapsed_ms}ms]\n${testOutput.content}`}
                                    </pre>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <SettingsActionBar>
        <button type="submit" form="mcp-policy-form" className="btn btn-primary" disabled={savingPolicy}>
          {savedPolicyOk ? (
            <CheckCircle2 size={14} />
          ) : savingPolicy ? (
            <Loader2 size={14} className="spin-icon" />
          ) : (
            <Save size={14} />
          )}
          <span>{savedPolicyOk ? t('common.instantSaved') : t('mcp.savePolicy')}</span>
        </button>
      </SettingsActionBar>
    </>
  );
};
