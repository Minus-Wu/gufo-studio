import { ArrowUpDown, Binary, Image as ImageIcon, Mic, Music } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ConfigSubTab } from '../store/useStudioStore';
import type { EngineRole, GufoServerConfig, SidecarRole } from '../types';
import type { TranslationKey } from '../utils/i18n';

/** 引擎設定頁；語音辨識與語音合成共用一頁，所以頁面與引擎分開列出。 */
export type EnginePageTab = Extract<ConfigSubTab, `${string}_engine`>;

type EngineConfigField = {
  [K in keyof GufoServerConfig]: GufoServerConfig[K] extends { port: number; auto_start: boolean }
    ? K
    : never;
}[keyof GufoServerConfig];

interface EngineDefinition {
  nameKey: TranslationKey;
  logSourceKey: TranslationKey;
  /** 日誌中代表這座引擎的標籤；第一個與後端 `EngineRole` 的標籤相同。 */
  logTags: readonly [string, ...string[]];
  configField: EngineConfigField;
  configTab: EnginePageTab;
}

/** 主引擎以外的引擎；順序與後端的 `EngineRole::ALL` 相同。 */
export const ENGINES: Record<SidecarRole, EngineDefinition> = {
  image: {
    nameKey: 'configNavShort.image',
    logSourceKey: 'logs.sourceImage',
    logTags: ['[生圖]'],
    configField: 'image_server',
    configTab: 'image_engine',
  },
  rerank: {
    nameKey: 'configNavShort.rerank',
    logSourceKey: 'logs.sourceRerank',
    logTags: ['[重排]'],
    configField: 'rerank_server',
    configTab: 'rerank_engine',
  },
  embedding: {
    nameKey: 'configNavShort.embedding',
    logSourceKey: 'logs.sourceEmbedding',
    logTags: ['[嵌入]'],
    configField: 'embedding_server',
    configTab: 'embedding_engine',
  },
  asr: {
    nameKey: 'engine.asr',
    logSourceKey: 'logs.sourceAsr',
    logTags: ['[語音辨識]', '[ASR]'],
    configField: 'asr_server',
    configTab: 'audio_engine',
  },
  tts: {
    nameKey: 'engine.tts',
    logSourceKey: 'logs.sourceTts',
    logTags: ['[語音合成]', '[TTS]'],
    configField: 'tts_server',
    configTab: 'audio_engine',
  },
  music: {
    nameKey: 'configNavShort.music',
    logSourceKey: 'logs.sourceMusic',
    logTags: ['[音樂]', '[YuE2]'],
    configField: 'music_server',
    configTab: 'music_engine',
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
