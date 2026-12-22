import { Binary } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { useEngineSettings } from '../engines/useEngineSettings';
import { EmbeddingServerConfig, RagConfig } from '../types';
import { ApplyToRagButton } from './engine/ApplyToRagButton';
import { EngineSaveBar } from './engine/EngineSaveBar';
import { EngineSettingsCard } from './engine/EngineSettingsCard';
import { CheckField, TextField } from './engine/fields';

interface EmbeddingEngineConfigViewProps extends EnginePageProps {
  ragConfig: RagConfig;
  onApplyToRag: (embCfg: EmbeddingServerConfig) => Promise<void>;
}

export const EmbeddingEngineConfigView: React.FC<EmbeddingEngineConfigViewProps> = ({
  ragConfig,
  onApplyToRag,
  ...page
}) => {
  const { server: emb, isRunning, update } = useEngineSettings('embedding', page);
  const linkedToRag =
    ragConfig.embedding_enabled &&
    ragConfig.embedding_endpoint.includes(`:${emb.port}`) &&
    ragConfig.embedding_model === emb.served_model_name;

  return (
    <>
      <EngineSettingsCard
        role="embedding"
        page={page}
        icon={Binary}
        description={
          <>
            提供 <code>/v1/embeddings</code>，把文字、圖片與音訊轉成向量，用於知識庫的語意檢索。
          </>
        }
        actions={
          <ApplyToRagButton
            linked={linkedToRag}
            onApply={() => onApplyToRag(emb)}
            note="既有知識庫要重建全庫向量才會生效。"
          />
        }
        checks={
          <CheckField
            label="使用 XDNA NPU 處理文字嵌入，減少 GPU 負載"
            checked={emb.npu}
            disabled={isRunning}
            onChange={(npu) => update({ npu })}
          />
        }
      >
        <TextField
          full
          label="預設 Prompt 名稱（選填）"
          value={emb.default_prompt_name}
          placeholder="例如：Retrieval-document"
          disabled={isRunning}
          hint="請求沒有指定 prompt_name 時套用的模型內建 prompt。"
          onChange={(default_prompt_name) => update({ default_prompt_name })}
        />
      </EngineSettingsCard>

      <EngineSaveBar tab="embedding_engine" page={page} />
    </>
  );
};
