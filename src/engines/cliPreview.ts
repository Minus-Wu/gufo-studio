import { INITIAL_CONFIG } from '../store/useStudioStore';
import type { GufoServerConfig, SidecarRole } from '../types';
import { parseKeyValueLines } from '../utils/audioHelpers';
import { parseImageLoraDefaults, parseImageLoraSpecs } from '../utils/imageModels';
import { formatGufoCommand } from '../utils/modelHelpers';
import { splitCliArgsPreview } from '../utils/modelProfiles';
import { ENGINE_HTTP_HOST } from '../utils/networkAccess';
import { ENGINES } from './registry';

/** 重複的參數：`['--lora', 'a', '--lora', 'b']`。 */
const repeat = (flag: string, values: string[]) => values.flatMap((value) => [flag, value]);
/** 有內容才帶入的參數。 */
const optional = (flag: string, value: string) => (value.trim() ? [flag, value.trim()] : []);
const pairs = (flag: string, lines: string) =>
  repeat(
    flag,
    parseKeyValueLines(lines).map(({ name, value }) => `${name}=${value}`),
  );

/** 各引擎專屬的參數，與後端 `cli_args.rs` 相同。 */
const ROLE_ARGS: Record<SidecarRole, (config: GufoServerConfig) => string[]> = {
  image: ({ image_server: img }) => {
    const steps = Math.min(100, Math.trunc(img.steps_default ?? 0));
    return [
      ...(steps >= 2 ? ['--steps-default', String(steps)] : []),
      ...repeat('--lora', parseImageLoraSpecs(img.loras)),
      ...repeat('--lora-default', parseImageLoraDefaults(img.lora_defaults)),
    ];
  },
  rerank: () => [],
  embedding: ({ embedding_server: emb }) => [
    ...optional('--default-prompt-name', emb.default_prompt_name),
    ...(emb.npu ? ['--npu'] : []),
  ],
  asr: ({ asr_server: asr }) => [
    ...optional('--mmproj', asr.mmproj_path),
    ...(asr.context > 0 ? ['--context', String(asr.context)] : []),
    ...(asr.npu ? ['--npu'] : []),
  ],
  tts: ({ tts_server: tts }) => [
    ...optional('--mmproj', tts.mmproj_path),
    ...(tts.context > 0 ? ['--context', String(tts.context)] : []),
    ...pairs('--voice', tts.voices),
    ...pairs('--voice-lang', tts.voice_langs),
    ...pairs('--voice-text', tts.voice_texts),
    ...(tts.npu ? ['--npu'] : []),
  ],
  music: ({ music_server: music }) => [
    ...optional('--vae-model', music.vae_path),
    '--root',
    music.job_root.trim() || INITIAL_CONFIG.music_server.job_root,
    ...(music.job_ttl_secs > 0 ? ['--ttl', String(music.job_ttl_secs)] : []),
  ],
};

/** 主引擎以外各引擎的啟動指令；未填的欄位以預設值顯示。 */
export function buildEngineCliPreview(config: GufoServerConfig, role: SidecarRole): string {
  const { configField, serveCommand } = ENGINES[role];
  const server = config[configField];
  const defaults = INITIAL_CONFIG[configField];
  return formatGufoCommand(config, [
    'serve',
    serveCommand,
    '--host',
    ENGINE_HTTP_HOST,
    '--port',
    String(server.port || defaults.port),
    '--max-request-bytes',
    String(server.max_request_bytes || defaults.max_request_bytes),
    '--model',
    server.model_path || defaults.model_path,
    '--served-model-name',
    server.served_model_name || defaults.served_model_name,
    ...ROLE_ARGS[role](config),
    ...splitCliArgsPreview(server.extra_args),
  ]);
}
