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
      title: '選擇音訊投影器 (mmproj GGUF)',
      filterName: 'GGUF 模型檔 (*.gguf)',
      extensions: ['gguf'],
      current: value,
    });
    if (selected) onChange(selected);
  };
  return (
    <PathField
      full
      label="音訊投影器 mmproj（選填）"
      value={value}
      placeholder="留空由模型自行對應"
      disabled={disabled}
      hint="只有少數 GGUF 模型需要指定。"
      browseLabel={t('modelPath.browseFile')}
      onChange={onChange}
      onBrowse={() => void browse()}
    />
  );
};

export const AudioEngineConfigView: React.FC<EnginePageProps> = (page) => {
  const { server: asr, isRunning: asrRunning, update: updateAsr } = useEngineSettings('asr', page);
  const { server: tts, isRunning: ttsRunning, update: updateTts } = useEngineSettings('tts', page);

  return (
    <>
      <EngineSettingsCard
        role="asr"
        page={page}
        icon={Mic}
        description={
          <>
            提供 <code>/v1/audio/transcriptions</code>，把語音轉成文字，用於語音輸入與音檔轉錄。
          </>
        }
        checks={
          <CheckField
            label="使用 XDNA NPU 辨識，減少 GPU 負載"
            checked={asr.npu}
            disabled={asrRunning}
            onChange={(npu) => updateAsr({ npu })}
          />
        }
      >
        <NumberField
          full
          label="音訊區塊 Context"
          value={asr.context}
          min={0}
          max={32768}
          fallback={1024}
          disabled={asrRunning}
          hint="0 表示使用模型預設。"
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
        description={
          <>
            提供 <code>/v1/audio/speech</code>，把文字轉成語音，並可用參考音檔複製聲線。
          </>
        }
        checks={
          <CheckField
            label="使用 XDNA NPU 與 CPU 合成，減少 GPU 負載"
            checked={tts.npu}
            disabled={ttsRunning}
            onChange={(npu) => updateTts({ npu })}
          />
        }
      >
        <NumberField
          label="生成 Context"
          value={tts.context}
          min={0}
          max={32768}
          fallback={4096}
          disabled={ttsRunning}
          hint="0 表示使用模型預設。"
          onChange={(context) => updateTts({ context })}
        />
        <TextField
          label="工作台預設聲線（選填）"
          value={tts.default_voice}
          placeholder="例如：narrator"
          hint="留空由引擎選擇。"
          onChange={(default_voice) => updateTts({ default_voice })}
        />
        <TextField
          full
          rows={2}
          label="參考聲線 (名稱=音檔路徑，每行一筆)"
          value={tts.voices}
          placeholder="narrator=voices/narrator.wav"
          disabled={ttsRunning}
          onChange={(voices) => updateTts({ voices })}
        />
        <TextField
          rows={2}
          label="聲線語言 (名稱=語言)"
          value={tts.voice_langs}
          placeholder="narrator=zh"
          disabled={ttsRunning}
          onChange={(voice_langs) => updateTts({ voice_langs })}
        />
        <TextField
          rows={2}
          label="參考逐字稿 (名稱=文字或檔案路徑)"
          value={tts.voice_texts}
          placeholder="留空會讀取同名的 .txt 檔案"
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
