import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import type {
  KnowledgeBaseDetail,
  KnowledgeBaseSummary,
  RagConfig,
  StarterKbInstallResult,
  StarterKbPresetInfo,
} from '../../types';
import { RagView } from '../RagView';
import { ToastProvider } from '../ToastProvider';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const BASE_RAG_CONFIG: RagConfig = {
  chunk_size: 800,
  chunk_overlap: 120,
  top_k: 5,
  min_score: 0.05,
  embedding_enabled: false,
  embedding_endpoint: 'http://127.0.0.1:12224/v1',
  embedding_model: '',
  embedding_api_key: '',
  hybrid_alpha: 0.6,
  rerank_enabled: false,
  rerank_endpoint: 'http://127.0.0.1:12226/v1',
  rerank_model: 'Qwen3-Reranker-0.6B',
  rerank_api_key: '',
  rerank_candidate_k: 20,
  rerank_min_score: 0.1,
  system_prompt_template: '請依據參考資料回答：\n{{context}}',
};

const SAMPLE_PRESETS: StarterKbPresetInfo[] = [
  {
    id: 'preset_gufo_studio_guide',
    name: 'Gufo Studio 操作手冊與排錯指南',
    description: '7 座引擎與預設埠號、模型設定與常見排錯。',
    category: '系統操作',
    doc_count: 4,
    total_chars: 4200,
    folder_rel_path: 'knowledge-bases/gufo-studio-guide',
    doc_names: ['01-engines-and-models.md', '02-projects-incognito-and-import.md'],
    installed: false,
  },
  {
    id: 'preset_api_and_agent_guide',
    name: 'API 閘道與 Agent 整合速查',
    description: 'HTTPS 代理路徑分流與 MCP 安全模型。',
    category: '開發整合',
    doc_count: 3,
    total_chars: 3100,
    folder_rel_path: 'knowledge-bases/api-and-agent-guide',
    doc_names: ['01-https-proxy-and-endpoints.md'],
    installed: false,
  },
];

const SAMPLE_INSTALLED_SUMMARY: KnowledgeBaseSummary = {
  id: 'preset_gufo_studio_guide',
  name: 'Gufo Studio 操作手冊與排錯指南',
  description: '7 座引擎與預設埠號、模型設定與常見排錯。',
  created_at: 1000,
  updated_at: 2000,
  doc_count: 4,
  chunk_count: 18,
  embedded_chunk_count: 0,
  embedding_model_tag: null,
  watch_folder: null,
  watch_enabled: false,
};

const SAMPLE_DETAIL: KnowledgeBaseDetail = {
  summary: SAMPLE_INSTALLED_SUMMARY,
  documents: [
    {
      id: 'doc_1',
      name: '01-engines-and-models.md',
      source_path: 'preset://gufo-studio-guide/01-engines-and-models.md',
      file_type: 'md',
      char_count: 1200,
      chunk_count: 4,
      embedded_chunk_count: 0,
      added_at: 1000,
    },
  ],
};

function renderRagView(kbList: KnowledgeBaseSummary[], onKbsChanged = vi.fn(async () => {})) {
  return render(
    <ToastProvider>
      <RagView
        kbList={kbList}
        ragConfig={BASE_RAG_CONFIG}
        onKbsChanged={onKbsChanged}
        onSaveConfig={vi.fn(async () => {})}
      />
    </ToastProvider>,
  );
}

describe('RagView starter knowledge base presets', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useStudioStore.setState({ locale: 'zh-TW' });
  });

  it('opens preset modal from empty state and installs selected starter knowledge bases', async () => {
    const installResult: StarterKbInstallResult = {
      installed_kbs: [SAMPLE_INSTALLED_SUMMARY],
      total_docs: 7,
      total_chunks: 32,
      embedded_chunks: 0,
      embedding_warning: null,
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'rag_list_starter_presets') return SAMPLE_PRESETS;
      if (cmd === 'rag_install_starter_presets') return installResult;
      if (cmd === 'rag_get_kb') return SAMPLE_DETAIL;
      return null;
    });

    const onKbsChanged = vi.fn(async () => {});
    renderRagView([], onKbsChanged);

    const openBtn = screen.getByRole('button', { name: '載入內建基礎知識庫' });
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('rag_list_starter_presets');
      expect(screen.getByText('Gufo Studio 操作手冊與排錯指南')).toBeInTheDocument();
    });

    const installBtn = screen.getByRole('button', { name: '一鍵匯入所選 (2)' });
    expect(installBtn).not.toBeDisabled();
    fireEvent.click(installBtn);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('rag_install_starter_presets', {
        presetIds: ['preset_gufo_studio_guide', 'preset_api_and_agent_guide'],
      });
      expect(onKbsChanged).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/已匯入 1 個基礎知識庫/)).toBeInTheDocument();
    });
  });

  it('shows installed badge and leaves already installed presets unchecked by default', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'rag_get_kb') return SAMPLE_DETAIL;
      if (cmd === 'rag_list_starter_presets') {
        return [
          { ...SAMPLE_PRESETS[0], installed: true },
          { ...SAMPLE_PRESETS[1], installed: false },
        ];
      }
      return null;
    });

    renderRagView([SAMPLE_INSTALLED_SUMMARY]);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('rag_get_kb', {
        kbId: SAMPLE_INSTALLED_SUMMARY.id,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '內建範本' }));

    await waitFor(() => {
      expect(screen.getByText('已匯入')).toBeInTheDocument();
    });

    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]).not.toBeChecked();
    expect(checkboxes[1]).toBeChecked();
    expect(screen.getByRole('button', { name: '一鍵匯入所選 (1)' })).not.toBeDisabled();
  });
});
