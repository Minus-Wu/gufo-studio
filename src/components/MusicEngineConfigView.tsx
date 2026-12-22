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
  { id: officialModel.id, label: 'yue2-3b（建議，適合聆聽）' },
  { id: 'yue2-3b-legacy', label: 'yue2-3b-legacy（舊版解碼器，用於 WildSongBench 評測）' },
];

export const MusicEngineConfigView: React.FC<EnginePageProps> = (page) => {
  const { t } = useT();
  const { server: music, isRunning, update } = useEngineSettings('music', page);
  const variant = VARIANTS.find(({ id }) => id === music.model_path);

  const browseVae = async () => {
    const selected = await pickFolder({ title: '選擇音訊解碼器資料夾', current: music.vae_path });
    if (selected) update({ vae_path: selected });
  };
  const browseJobRoot = async () => {
    const selected = await pickFolder({
      title: '選擇工作目錄',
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
        description={<>以 YuE2 依風格描述與歌詞生成歌曲，用於音樂工作台。</>}
        supportNote={
          <>
            授權提醒：YuE2 的權重採用 <strong>CC BY-NC 4.0</strong>
            。個人創作者可將生成的歌曲營利，企業商用要另外取得 HKUST / M-A-P 授權。
          </>
        }
        beforeModel={
          <Field label="官方模型版本">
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
                    使用自訂的模型資料夾
                  </option>
                )}
                {VARIANTS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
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
          label="音訊解碼器資料夾（選填）"
          value={music.vae_path}
          placeholder="留空會使用模型內的 vae 或相鄰的 YuE2-Vae"
          disabled={isRunning}
          browseLabel={t('modelPath.browseFolder')}
          onChange={(vae_path) => update({ vae_path })}
          onBrowse={() => void browseVae()}
        />
        <PathField
          full
          label="工作目錄"
          value={music.job_root}
          placeholder="gufo-media-jobs"
          disabled={isRunning}
          hint="存放生成中的檔案；不可與其他執行中的音樂引擎共用。"
          browseLabel={t('modelPath.browseFolder')}
          onChange={(job_root) => update({ job_root })}
          onBrowse={() => void browseJobRoot()}
        />
        <NumberField
          full
          label="檔案保留秒數"
          value={music.job_ttl_secs}
          min={1}
          max={31_536_000}
          fallback={3600}
          disabled={isRunning}
          hint="工作目錄中的檔案超過這段時間會被引擎刪除，預設 3600 秒（1 小時）。已存入作品清單的音樂不受影響。"
          onChange={(job_ttl_secs) => update({ job_ttl_secs })}
        />
      </EngineSettingsCard>

      <EngineSaveBar tab="music_engine" page={page} />
    </>
  );
};
