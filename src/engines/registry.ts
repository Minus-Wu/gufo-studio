import { ArrowUpDown, Binary, Image as ImageIcon, Mic, Music } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ConfigSubTab, MainTab } from '../store/useStudioStore';
import type { EngineRole, GufoBinaryInfo, GufoServerConfig, SidecarRole } from '../types';
import type { TranslationKey } from '../utils/i18n';

/** 引擎設定頁；語音辨識與語音合成共用一頁，所以頁面與引擎分開列出。 */
export type EnginePageTab = Extract<ConfigSubTab, `${string}_engine`>;

/** 引擎或模型需要的 gufo 擴充，以及 `GufoBinaryInfo` 中代表已具備的欄位。 */
export interface RequiredExtension {
  name: string;
  flag: Extract<keyof GufoBinaryInfo, `supports_${string}`>;
}

/** 官方模型，以及尚未安裝時改用的本機資料夾；要與後端 `sidecars.rs` 相同。 */
export interface OfficialModel {
  id: string;
  /** 模型根目錄中的資料夾名稱。 */
  folder: string;
  /** 資料夾要有這個檔案，後端才會使用。 */
  marker: string;
}

interface EngineDefinition<R extends SidecarRole = SidecarRole> {
  nameKey: TranslationKey;
  logSourceKey: TranslationKey;
  /** 日誌中代表這座引擎的標籤；第一個與後端 `EngineRole` 的標籤相同。 */
  logTags: readonly [string, ...string[]];
  configField: `${R}_server`;
  configTab: EnginePageTab;
  /** `gufo serve` 的子指令。 */
  serveCommand: string;
  officialModel: OfficialModel;
  /** 引擎需要的擴充，任一項可用就能啟動。 */
  extensions: readonly RequiredExtension[];
  /** 開始支援的 gufo 版本。 */
  since?: string;
  /** 使用這座引擎的工作台。 */
  workspaceTab?: MainTab;
}

/** 主引擎以外的引擎；順序與後端的 `EngineRole::ALL` 相同。 */
export const ENGINES: { [R in SidecarRole]: EngineDefinition<R> } = {
  image: {
    nameKey: 'configNavShort.image',
    logSourceKey: 'logs.sourceImage',
    logTags: ['[生圖]'],
    configField: 'image_server',
    configTab: 'image_engine',
    serveCommand: 'image',
    officialModel: {
      id: 'qwen-image-2.1-turbo',
      folder: 'Qwen-Image-2.1-Turbo',
      marker: 'model_index.json',
    },
    extensions: [
      { name: 'qwen_image_21', flag: 'supports_qwen_image' },
      { name: 'flux_klein', flag: 'supports_flux_klein' },
      { name: 'krea2', flag: 'supports_krea2' },
    ],
    since: '0.40.0',
    workspaceTab: 'image',
  },
  rerank: {
    nameKey: 'configNavShort.rerank',
    logSourceKey: 'logs.sourceRerank',
    logTags: ['[重排]'],
    configField: 'rerank_server',
    configTab: 'rerank_engine',
    serveCommand: 'rerank',
    officialModel: {
      id: 'qwen3-reranker-0.6b',
      folder: 'Qwen3-Reranker-0.6B',
      marker: 'config.json',
    },
    extensions: [{ name: 'qwen3_reranker', flag: 'supports_qwen3_reranker' }],
    since: '0.39.0',
  },
  embedding: {
    nameKey: 'configNavShort.embedding',
    logSourceKey: 'logs.sourceEmbedding',
    logTags: ['[嵌入]'],
    configField: 'embedding_server',
    configTab: 'embedding_engine',
    serveCommand: 'embedding',
    officialModel: { id: 'embeddinggemma-2', folder: 'EmbeddingGemma-2', marker: 'config.json' },
    extensions: [{ name: 'embedding_gemma2', flag: 'supports_embedding_gemma2' }],
    since: '0.40.0',
  },
  asr: {
    nameKey: 'engine.asr',
    logSourceKey: 'logs.sourceAsr',
    logTags: ['[語音辨識]', '[ASR]'],
    configField: 'asr_server',
    configTab: 'audio_engine',
    serveCommand: 'asr',
    officialModel: { id: 'qwen3-asr', folder: 'Qwen3-ASR-1.7B', marker: 'config.json' },
    extensions: [{ name: 'qwen3_asr', flag: 'supports_qwen3_asr' }],
    workspaceTab: 'audio',
  },
  tts: {
    nameKey: 'engine.tts',
    logSourceKey: 'logs.sourceTts',
    logTags: ['[語音合成]', '[TTS]'],
    configField: 'tts_server',
    configTab: 'audio_engine',
    serveCommand: 'tts',
    officialModel: { id: 'qwen3-tts', folder: 'Qwen3-TTS-12Hz-1.7B-Base', marker: 'config.json' },
    extensions: [{ name: 'qwen3_tts', flag: 'supports_qwen3_tts' }],
    workspaceTab: 'audio',
  },
  music: {
    nameKey: 'configNavShort.music',
    logSourceKey: 'logs.sourceMusic',
    logTags: ['[音樂]', '[YuE2]'],
    configField: 'music_server',
    configTab: 'music_engine',
    serveCommand: 'audio-generation',
    officialModel: { id: 'yue2-3b', folder: 'YuE2-3B', marker: 'config.json' },
    extensions: [{ name: 'yue2', flag: 'supports_yue2' }],
    workspaceTab: 'music',
  },
};

interface EnginePage {
  titleKey: TranslationKey;
  /** 頂欄狀態按鈕的文字。 */
  shortTitleKey: TranslationKey;
  icon: LucideIcon;
  /** 命令面板的搜尋關鍵字。 */
  keywords: string;
}

/** 頂欄、設定側欄與命令面板都依這裡的順序排列。 */
export const ENGINE_PAGES: Record<EnginePageTab, EnginePage> = {
  image_engine: {
    titleKey: 'configNavShort.image',
    shortTitleKey: 'header.engineImage',
    icon: ImageIcon,
    keywords: 'image engine 生圖 lora 12225',
  },
  rerank_engine: {
    titleKey: 'configNavShort.rerank',
    shortTitleKey: 'header.engineRerank',
    icon: ArrowUpDown,
    keywords: 'rerank reranker 重排 精排 12226',
  },
  embedding_engine: {
    titleKey: 'configNavShort.embedding',
    shortTitleKey: 'header.engineEmbedding',
    icon: Binary,
    keywords: 'embedding vector 嵌入 向量 12224',
  },
  audio_engine: {
    titleKey: 'configNavShort.audio',
    shortTitleKey: 'header.engineAudio',
    icon: Mic,
    keywords: 'audio asr tts 語音 辨識 合成 12227 12228',
  },
  music_engine: {
    titleKey: 'configNavShort.music',
    shortTitleKey: 'header.engineMusic',
    icon: Music,
    keywords: 'music yue2 song 音樂 12229',
  },
};

export const SIDECAR_ROLES = Object.keys(ENGINES) as SidecarRole[];
export const ENGINE_ROLES: readonly EngineRole[] = ['primary', ...SIDECAR_ROLES];
export const ENGINE_PAGE_TABS = Object.keys(ENGINE_PAGES) as EnginePageTab[];

export function rolesOnPage(tab: EnginePageTab): SidecarRole[] {
  return SIDECAR_ROLES.filter((role) => ENGINES[role].configTab === tab);
}

export function engineNameKey(role: EngineRole): TranslationKey {
  return role === 'primary' ? 'configNavShort.model' : ENGINES[role].nameKey;
}

export function enginePort(config: GufoServerConfig, role: EngineRole): number {
  return role === 'primary' ? config.port : config[ENGINES[role].configField].port;
}
