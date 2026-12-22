import { Mic, Volume2 } from 'lucide-react';
import type { EnginePageProps } from '../engines/enginePage';
import { useEngineSettings } from '../engines/useEngineSettings';
import { pickFile } from '../utils/pickPath';
import { useT } from '../utils/useI18n';
import { EngineSaveBar } from './engine/EngineSaveBar';
import { EngineSettingsCard } from './engine/EngineSettingsCard';
import { CheckField, NumberField, PathField, TextField } from './engine/fields';

/** 部分 GGUF 模型需要另外指定的音訊投影器。 */
const MmprojField: React.FC<{
  value: string;
  disabled: boolean;
  onChange: (path: string) => void;
}> = ({ value, disabled, onChange }) => {
  const { t } = useT();
  const browse = async () => {
    const selected = await pickFile({
      title: t('engineField.mmprojTitle'),
      filterName: t('engineField.ggufFilter'),
      extensions: ['gguf'],
      current: value,
    });
    if (selected) onChange(selected);
  };
  return (
    <PathField
      full
      label={t('engineField.mmproj')}
      value={value}
      placeholder={t('engineField.mmprojPlaceholder')}
      disabled={disabled}
      hint={t('engineField.mmprojHint')}
      browseLabel={t('modelPath.browseFile')}
      onChange={onChange}
      onBrowse={() => void browse()}
    />
  );
};

export const AudioEngineConfigView: React.FC<EnginePageProps> = (page) => {
  const { t } = useT();
  const { server: asr, isRunning: asrRunning, update: updateAsr } = useEngineSettings('asr', page);
  const { server: tts, isRunning: ttsRunning, update: updateTts } = useEngineSettings('tts', page);

  return (
    <>
      <EngineSettingsCard
        role="asr"
        page={page}
        icon={Mic}
        description={t('engineDesc.asr')}
        checks={
          <CheckField
            label={t('engineField.asrNpu')}
            checked={asr.npu}
            disabled={asrRunning}
            onChange={(npu) => updateAsr({ npu })}
          />
        }
      >
        <NumberField
          full
          label={t('engineField.asrContext')}
          value={asr.context}
          min={0}
          max={32768}
          fallback={1024}
          disabled={asrRunning}
          hint={t('engineField.none')}
          onChange={(context) => updateAsr({ context })}
        />
        <MmprojField
          value={asr.mmproj_path}
          disabled={asrRunning}
          onChange={(mmproj_path) => updateAsr({ mmproj_path })}
        />
      </EngineSettingsCard>

      <EngineSettingsCard
        role="tts"
        page={page}
        icon={Volume2}
        description={t('engineDesc.tts')}
        checks={
          <CheckField
            label={t('engineField.ttsNpu')}
            checked={tts.npu}
            disabled={ttsRunning}
            onChange={(npu) => updateTts({ npu })}
          />
        }
      >
        <NumberField
          label={t('engineField.ttsContext')}
          value={tts.context}
          min={0}
          max={32768}
          fallback={4096}
          disabled={ttsRunning}
          hint={t('engineField.none')}
          onChange={(context) => updateTts({ context })}
        />
        <TextField
          label={t('engineField.defaultVoice')}
          value={tts.default_voice}
          placeholder={t('engineField.defaultVoicePlaceholder')}
          hint={t('engineField.defaultVoiceHint')}
          onChange={(default_voice) => updateTts({ default_voice })}
        />
        <TextField
          full
          rows={2}
          label={t('engineField.voices')}
          value={tts.voices}
          placeholder="narrator=voices/narrator.wav"
          disabled={ttsRunning}
          onChange={(voices) => updateTts({ voices })}
        />
        <TextField
          rows={2}
          label={t('engineField.voiceLangs')}
          value={tts.voice_langs}
          placeholder="narrator=zh"
          disabled={ttsRunning}
          onChange={(voice_langs) => updateTts({ voice_langs })}
        />
        <TextField
          rows={2}
          label={t('engineField.voiceTexts')}
          value={tts.voice_texts}
          placeholder={t('engineField.voiceTextsPlaceholder')}
          disabled={ttsRunning}
          onChange={(voice_texts) => updateTts({ voice_texts })}
        />
        <MmprojField
          value={tts.mmproj_path}
          disabled={ttsRunning}
          onChange={(mmproj_path) => updateTts({ mmproj_path })}
        />
      </EngineSettingsCard>

      <EngineSaveBar tab="audio_engine" page={page} />
    </>
  );
};
