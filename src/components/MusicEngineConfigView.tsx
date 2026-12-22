import { Music } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { ENGINES } from '../engines/registry';
import { useEngineSettings } from '../engines/useEngineSettings';
import { pickFolder } from '../utils/pickPath';
import { useT } from '../utils/useI18n';
import { EngineSaveBar } from './engine/EngineSaveBar';
import { EngineSettingsCard } from './engine/EngineSettingsCard';
import { Field, NumberField, PathField } from './engine/fields';

const { officialModel } = ENGINES.music;
/** 兩個版本共用同一份權重，差別只在音訊解碼器。 */
const VARIANTS = [
  { id: officialModel.id, labelKey: 'engineField.musicVariantDefault' },
  { id: 'yue2-3b-legacy', labelKey: 'engineField.musicVariantLegacy' },
] as const;

export const MusicEngineConfigView: React.FC<EnginePageProps> = (page) => {
  const { t } = useT();
  const { server: music, isRunning, update } = useEngineSettings('music', page);
  const variant = VARIANTS.find(({ id }) => id === music.model_path);

  const browseVae = async () => {
    const selected = await pickFolder({ title: t('engineField.vaeTitle'), current: music.vae_path });
    if (selected) update({ vae_path: selected });
  };
  const browseJobRoot = async () => {
    const selected = await pickFolder({
      title: t('engineField.jobRootTitle'),
      current: music.job_root,
      absolute: true,
    });
    if (selected) update({ job_root: selected });
  };

  return (
    <>
      <EngineSettingsCard
        role="music"
        page={page}
        icon={Music}
        description={t('engineDesc.music')}
        supportNote={t('engineNote.yue2')}
        beforeModel={
          <Field label={t('engineField.musicVariant')}>
            {(id) => (
              <select
                id={id}
                className="form-input"
                disabled={isRunning}
                value={variant?.id ?? ''}
                onChange={(e) =>
                  update({ model_path: e.target.value, served_model_name: e.target.value })
                }
              >
                {!variant && (
                  <option value="" disabled>
                    {t('engineField.musicVariantCustom')}
                  </option>
                )}
                {VARIANTS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {t(v.labelKey)}
                  </option>
                ))}
              </select>
            )}
          </Field>
        }
        official={{ ...officialModel, id: variant?.id ?? officialModel.id }}
      >
        <PathField
          full
          label={t('engineField.vae')}
          value={music.vae_path}
          placeholder={t('engineField.vaePlaceholder')}
          disabled={isRunning}
          browseLabel={t('modelPath.browseFolder')}
          onChange={(vae_path) => update({ vae_path })}
          onBrowse={() => void browseVae()}
        />
        <PathField
          full
          label={t('engineField.jobRoot')}
          value={music.job_root}
          placeholder="gufo-media-jobs"
          disabled={isRunning}
          hint={t('engineField.jobRootHint')}
          browseLabel={t('modelPath.browseFolder')}
          onChange={(job_root) => update({ job_root })}
          onBrowse={() => void browseJobRoot()}
        />
        <NumberField
          full
          label={t('engineField.jobTtl')}
          value={music.job_ttl_secs}
          min={1}
          max={31_536_000}
          fallback={3600}
          disabled={isRunning}
          hint={t('engineField.jobTtlHint')}
          onChange={(job_ttl_secs) => update({ job_ttl_secs })}
        />
      </EngineSettingsCard>

      <EngineSaveBar tab="music_engine" page={page} />
    </>
  );
};
