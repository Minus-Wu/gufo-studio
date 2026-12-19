import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { DEFAULT_MCP_CONFIG } from '../../utils/toolCalling';
import { McpToolsConfigView } from '../McpToolsConfigView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

describe('McpToolsConfigView', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({
      locale: 'zh-TW',
      mcpConfig: {
        ...DEFAULT_MCP_CONFIG,
        servers: [
          {
            id: 'srv1',
            name: 'Local Echo',
            enabled: true,
            transport: 'http',
            command: '',
            args: [],
            env: {},
            url: 'http://127.0.0.1:8080/mcp',
            headers: {},
            require_approval: true,
          },
        ],
      },
      mcpStatuses: [
        {
          id: 'srv1',
          name: 'Local Echo',
          enabled: true,
          transport: 'http',
          connected: false,
          tools_count: 0,
          last_error: null,
        },
      ],
      mcpTools: [],
    });
  });

  it('saves built-in tool policy via mcp_save_config', async () => {
    invokeMock.mockImplementation(async (cmd: string, payload?: { config?: unknown }) => {
      if (cmd === 'mcp_save_config') return payload?.config;
      if (cmd === 'mcp_get_config') return useStudioStore.getState().mcpConfig;
      if (cmd === 'mcp_list_servers_status') return useStudioStore.getState().mcpStatuses;
      if (cmd === 'mcp_list_all_tools') return useStudioStore.getState().mcpTools;
      return null;
    });

    render(
      <ToastProvider>
        <McpToolsConfigView />
      </ToastProvider>,
    );

    const webCheckbox = screen.getByRole('checkbox', { name: /^web_search/i });
    fireEvent.click(webCheckbox);
    const imgCheckbox = screen.getByRole('checkbox', { name: /^generate_image/i });
    expect(imgCheckbox).toBeChecked();
    fireEvent.click(imgCheckbox);
    fireEvent.click(screen.getByRole('button', { name: '儲存工具策略' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        'mcp_save_config',
        expect.objectContaining({
          config: expect.objectContaining({
            builtin_web_search: false,
            builtin_image_gen: false,
          }),
        }),
      ),
    );
  });

  it('connects an MCP server and renders discovered tools', async () => {
    const discoveredTool = {
      server_id: 'srv1',
      server_name: 'Local Echo',
      tool_name: 'echo',
      qualified_name: 'mcp__srv1__echo',
      description: 'Echoes text',
      input_schema: { type: 'object', properties: { text: { type: 'string' } } },
      require_approval: true,
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'mcp_connect_server') {
        return {
          id: 'srv1',
          name: 'Local Echo',
          enabled: true,
          transport: 'http',
          connected: true,
          tools_count: 1,
          last_error: null,
        };
      }
      if (cmd === 'mcp_get_config') return useStudioStore.getState().mcpConfig;
      if (cmd === 'mcp_list_servers_status') {
        return [
          {
            id: 'srv1',
            name: 'Local Echo',
            enabled: true,
            transport: 'http',
            connected: true,
            tools_count: 1,
            last_error: null,
          },
        ];
      }
      if (cmd === 'mcp_list_all_tools') return [discoveredTool];
      return null;
    });

    render(
      <ToastProvider>
        <McpToolsConfigView />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '連線' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('mcp_connect_server', { serverId: 'srv1' }),
    );
    await waitFor(() => expect(screen.getByText('echo')).toBeInTheDocument());
    expect(screen.getByText('Echoes text')).toBeInTheDocument();
  });

  it('renders localized English UI when locale is en', () => {
    useStudioStore.setState({ locale: 'en' });
    render(
      <ToastProvider>
        <McpToolsConfigView />
      </ToastProvider>,
    );

    expect(screen.getByText('Built-in Agent Tools & Policy')).toBeInTheDocument();
    expect(screen.getByText('MCP Server Connections')).toBeInTheDocument();
  });
});
