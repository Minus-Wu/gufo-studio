import { Binary } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { useEngineSettings } from '../engines/useEngineSettings';
import { EmbeddingServerConfig, RagConfig } from '../types';
import { useT } from '../utils/useI18n';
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
  const { t } = useT();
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
        description={t('engineDesc.embedding')}
        actions={
          <ApplyToRagButton
            linked={linkedToRag}
            onApply={() => onApplyToRag(emb)}
            note={t('applyToRag.rebuildNote')}
          />
        }
        checks={
          <CheckField
            label={t('engineField.embeddingNpu')}
            checked={emb.npu}
            disabled={isRunning}
            onChange={(npu) => update({ npu })}
          />
        }
      >
        <TextField
          full
          label={t('engineField.promptName')}
          value={emb.default_prompt_name}
          placeholder={t('engineField.promptNamePlaceholder')}
          disabled={isRunning}
          hint={t('engineField.promptNameHint')}
          onChange={(default_prompt_name) => update({ default_prompt_name })}
        />
      </EngineSettingsCard>

      <EngineSaveBar tab="embedding_engine" page={page} />
    </>
  );
};
