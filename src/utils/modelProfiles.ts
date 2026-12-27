import { GufoServerConfig, ModelFamily, ModelProfile } from '../types';
import {
  isImageModelFamily,
  parseImageLoraDefaults,
  parseImageLoraSpecs,
} from './imageModels';
import { formatGufoCommand, hasBuiltinMtp, isManagedModelId } from './modelHelpers';
import { ENGINE_HTTP_HOST } from './networkAccess';

export const FAMILY_CARDS: {
  id: ModelFamily;
  title: string;
  subtitle: string;
  badge: string;
}[] = [
  {
    id: 'qwen3.8-flash-next',
    title: 'Qwen3.8-Flash-Next',
    subtitle: '高效率混合推論與 MTP 投機加速主力模型',
    badge: 'MTP 投機 · 256K / 400K YaRN · Vision',
  },
  {
    id: 'inkling-2-mini',
    title: 'Inkling-2-Mini',
    subtitle: 'Thinking Machines 26B MoE · Gufo v0.37.0+ 原生支援',
    badge: '官方原生 · 1M 上下文 · Vision',
  },
  {
    id: 'qwen4-35b-a3b',
    title: 'Qwen4-35B-A3B',
    subtitle: 'Qwen4 35B MoE (3B 活躍) · Gufo v0.40.0+ 原生支援',
    badge: 'MTP / DFlash2 · 最高 1M 原生 · Vision',
  },
  {
    id: 'deepseek-v4-flash',
    title: 'DeepSeek-V4 / V4.1 Flash',
    subtitle: 'DeepSeek V4 / V4.1 Flash MoE · Gufo v0.40.0+ 原生支援',
    badge: 'DSpark 投機 · 官方模型 ID deepseek41 / deepseek41-q2 · MIT',
  },
  {
    id: 'qwen3.8-27b',
    title: 'Qwen3.8-27B',
    subtitle: 'Qwen3.8 27B 稠密主力模型 · Gufo v0.40.0+ 原生支援',
    badge: 'DFlash2 投機 · Vision · Q4 / Q8',
  },
  {
    id: 'nemochonk-nano-95b-a7b',
    title: 'NemoChonk-Nano-95B-A7B',
    subtitle: '95B MoE (7B 活躍) · Gufo v0.44.0+ 原生支援 · 支援 SSD 專家串流',
    badge: 'MTP 投機 · 最高 1M 原生 · Vision',
  },
  {
    id: 'qwythos-9b',
    title: 'Qwythos-9B',
    subtitle: '未審查的 9B 小模型，占用約 12–15 GiB · 以 Gufo v0.45.0 實測',
    badge: 'MTP 投機 · 最高 256K 原生 · Vision',
  },
  {
    id: 'qwen-image-2.1',
    title: 'Qwen-Image-2.1',
    subtitle: '40 步高畫質文生圖與多圖編輯 · Gufo v0.40.0+ 原生支援',
    badge: '7B DiT · 40 步 · LoRA · 非商業授權',
  },
  {
    id: 'qwen-image-2.1-turbo',
    title: 'Qwen-Image-2.1-Turbo',
    subtitle: '8 步極速文生圖與多圖編輯 (約 18.6s) · Gufo v0.40.0+ 原生支援',
    badge: '7B DiT · 8 步極速 · LoRA · 非商業授權',
  },
  {
    id: 'custom',
    title: '通用 / 自訂模型',
    subtitle: '自由搭配 Qwen3.8-27B 或其他 GGUF 模型參數',
    badge: '自由設定 · MTP / DSpark / YaRN',
  },
];

/** 對話引擎（LLM）可選模型家族清單（排除已獨立拆分為「生圖引擎」的 Qwen-Image 系列） */
export const LLM_FAMILY_CARDS = FAMILY_CARDS.filter((card) => !isImageModelFamily(card.id));

export const QWEN_CONTEXT_OPTIONS = [
  { value: 32768, label: '32,768 (32K)' },
  { value: 65536, label: '65,536 (64K)' },
  { value: 131072, label: '131,072 (128K 推薦)' },
  { value: 262144, label: '262,144 (256K 原生上限)' },
  { value: 409600, label: '409,600 (400K 自動 YaRN)' },
];

export const INKLING_CONTEXT_OPTIONS = [
  { value: 0, label: '0 (模型原生上限 1M，按需映射)' },
  { value: 32768, label: '32,768 (32K)' },
  { value: 65536, label: '65,536 (64K)' },
  { value: 131072, label: '131,072 (128K 推薦)' },
  { value: 262144, label: '262,144 (256K)' },
  { value: 524288, label: '524,288 (512K)' },
  { value: 1048576, label: '1,048,576 (1M 原生上限)' },
];

export const QWEN4_CONTEXT_OPTIONS = [
  { value: 0, label: '0 (模型原生上限 1M，按需映射)' },
  { value: 32768, label: '32,768 (32K)' },
  { value: 65536, label: '65,536 (64K 推薦)' },
  { value: 131072, label: '131,072 (128K)' },
  { value: 262144, label: '262,144 (256K)' },
  { value: 524288, label: '524,288 (512K)' },
  { value: 1048576, label: '1,048,576 (1M 原生上限)' },
];

export const QWYTHOS_CONTEXT_OPTIONS = [
  { value: 8192, label: '8,192 (8K，最省記憶體)' },
  { value: 16384, label: '16,384 (16K)' },
  { value: 32768, label: '32,768 (32K 推薦)' },
  { value: 65536, label: '65,536 (64K)' },
  { value: 131072, label: '131,072 (128K)' },
  { value: 262144, label: '262,144 (256K 原生上限)' },
];

export const ALL_CONTEXT_OPTIONS = [
  { value: 0, label: '0 (模型原生上限)' },
  { value: 32768, label: '32,768 (32K)' },
  { value: 65536, label: '65,536 (64K)' },
  { value: 131072, label: '131,072 (128K)' },
  { value: 262144, label: '262,144 (256K)' },
  { value: 409600, label: '409,600 (400K)' },
  { value: 524288, label: '524,288 (512K)' },
  { value: 1048576, label: '1,048,576 (1M)' },
];

export function splitCliArgsPreview(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inDouble) {
      if (c === '\\' && raw[i + 1] === '"') {
        current += '"';
        i++;
      } else if (c === '"') {
        inDouble = false;
      } else {
        current += c;
      }
    } else if (inSingle) {
      if (c === "'") {
        inSingle = false;
      } else {
        current += c;
      }
    } else if (/\s/.test(c)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
    } else if (c === '"') {
      inDouble = true;
      hasToken = true;
    } else if (c === "'") {
      inSingle = true;
      hasToken = true;
    } else {
      current += c;
      hasToken = true;
    }
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

export function buildCliPreview(cfg: GufoServerConfig): string {
  if (isImageModelFamily(cfg.model_family)) {
    const imgArgs: string[] = [
      'serve',
      'image',
      '--host',
      ENGINE_HTTP_HOST,
      '--port',
      String(cfg.port),
      '--max-request-bytes',
      String(cfg.max_request_bytes),
      '--model',
      cfg.model_path ||
        (cfg.model_family === 'qwen-image-2.1-turbo' ? 'qwen-image-2.1-turbo' : 'qwen-image-2.1'),
      '--served-model-name',
      cfg.served_model_name ||
        (cfg.model_family === 'qwen-image-2.1-turbo' ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1'),
    ];
    for (const spec of parseImageLoraSpecs(cfg.image_loras)) {
      imgArgs.push('--lora', spec);
    }
    for (const spec of parseImageLoraDefaults(cfg.image_lora_defaults)) {
      imgArgs.push('--lora-default', spec);
    }
    if (cfg.extra_args?.trim()) {
      imgArgs.push(...splitCliArgsPreview(cfg.extra_args));
    }
    return formatGufoCommand(cfg, imgArgs);
  }

  const args: string[] = [
    'serve',
    '--host',
    ENGINE_HTTP_HOST,
    '--port',
    String(cfg.port),
    '--sessions',
    String(cfg.sessions),
    '--max-request-bytes',
    String(cfg.max_request_bytes),
    'llm',
    '--model',
    cfg.model_path || '<model.gguf>',
    '--served-model-name',
    cfg.served_model_name || 'model',
  ];

  if (cfg.context > 0) {
    args.push('--context', String(cfg.context));
  }

  const yarnMode = cfg.yarn_mode || 'auto';
  const enableYarn =
    yarnMode === 'on' ||
    (yarnMode !== 'off' &&
      cfg.model_family !== 'inkling-2-mini' &&
      cfg.model_family !== 'qwen4-35b-a3b' &&
      cfg.model_family !== 'deepseek-v4-flash' &&
      cfg.model_family !== 'qwen3.8-27b' &&
      cfg.model_family !== 'nemochonk-nano-95b-a7b' &&
      cfg.model_family !== 'qwythos-9b' &&
      cfg.context > 262144);
  if (enableYarn) {
    args.push('--enable-yarn');
  }

  const thinkMode = (cfg.think || 'off').trim().toLowerCase();
  args.push('--max-output-bytes', String(cfg.max_output_bytes), '--think', cfg.think);

  const effort = (cfg.reasoning_effort || 'auto').trim().toLowerCase();
  if (effort && effort !== 'auto' && thinkMode !== 'off') {
    args.push('--reasoning-effort', effort);
  }
  if (typeof cfg.reasoning_budget === 'number' && cfg.reasoning_budget >= 0) {
    args.push('--reasoning-budget', String(cfg.reasoning_budget));
  }
  const preserve = (cfg.preserve_thinking || 'auto').trim().toLowerCase();
  if (preserve === 'on' || preserve === 'off') {
    args.push('--preserve-thinking', preserve);
  }
  if (cfg.temperature >= 0) {
    args.push('--temperature', String(cfg.temperature));
  }
  if (cfg.max_tokens > 0) {
    args.push('--max-tokens', String(cfg.max_tokens));
  }
  if (cfg.speculative === 'mtp' && cfg.mtp_path.trim()) {
    args.push('--speculative', 'mtp', '--mtp-model', cfg.mtp_path.trim());
  } else if (
    cfg.speculative === 'mtp' &&
    (hasBuiltinMtp(cfg.model_family) || isManagedModelId(cfg.model_path))
  ) {
    args.push('--speculative', 'mtp');
  } else if (cfg.speculative === 'dspark' && cfg.dspark_path.trim()) {
    args.push('--speculative', 'dspark', '--dspark-model', cfg.dspark_path.trim());
  } else if (cfg.speculative === 'dspark' && isManagedModelId(cfg.model_path)) {
    args.push('--speculative', 'dspark');
  } else if (cfg.speculative === 'dflash2' && cfg.dflash_path?.trim()) {
    args.push('--speculative', 'dflash2', '--dflash-model', cfg.dflash_path.trim());
  } else if (cfg.speculative === 'dflash2' && isManagedModelId(cfg.model_path)) {
    args.push('--speculative', 'dflash2');
  } else {
    args.push('--speculative', 'off');
  }
  if (cfg.cache_disk) {
    args.push('--cache-disk', cfg.cache_disk_dir.trim() || 'gufo-cache');
    if (cfg.cache_disk_bytes > 0) {
      args.push('--cache-disk-bytes', String(cfg.cache_disk_bytes));
    }
  }
  if (cfg.vision_path.trim()) {
    args.push('--mmproj', cfg.vision_path.trim());
  }
  if (cfg.extra_args?.trim()) {
    args.push(...splitCliArgsPreview(cfg.extra_args));
  }
  return formatGufoCommand(cfg, args);
}

export function toProfileSnapshot(id: string, name: string, cfg: GufoServerConfig): ModelProfile {
  return {
    id,
    name,
    model_family: cfg.model_family || 'qwen3.8-flash-next',
    model_path: cfg.model_path,
    mtp_path: cfg.mtp_path,
    dspark_path: cfg.dspark_path,
    dflash_path: cfg.dflash_path || '',
    vision_path: cfg.vision_path,
    served_model_name: cfg.served_model_name,
    context: cfg.context,
    sessions: cfg.sessions,
    think: cfg.think,
    reasoning_effort: cfg.reasoning_effort || 'auto',
    reasoning_budget: cfg.reasoning_budget ?? -1,
    preserve_thinking: cfg.preserve_thinking || 'auto',
    temperature: cfg.temperature,
    max_tokens: cfg.max_tokens,
    speculative: cfg.speculative,
    yarn_mode: cfg.yarn_mode,
    image_loras: cfg.image_loras || '',
    image_lora_defaults: cfg.image_lora_defaults || '',
    extra_args: cfg.extra_args,
  };
}

export function upsertFamilySnapshot(cfg: GufoServerConfig): GufoServerConfig {
  const family = cfg.model_family || 'qwen3.8-flash-next';
  const snapId = `__family_${family}`;
  const snap = toProfileSnapshot(snapId, family, cfg);
  const existing = cfg.model_profiles || [];
  const hasSnap = existing.some((p) => p.id === snapId);
  const nextProfiles = hasSnap
    ? existing.map((p) => (p.id === snapId ? snap : p))
    : [...existing, snap];
  return { ...cfg, model_profiles: nextProfiles };
}

export function applyProfileToConfig(
  cfg: GufoServerConfig,
  profile: ModelProfile
): GufoServerConfig {
  const withSnap = upsertFamilySnapshot(cfg);
  return {
    ...withSnap,
    active_profile_id: profile.id,
    model_family: profile.model_family || 'custom',
    model_path: profile.model_path,
    mtp_path: profile.mtp_path,
    dspark_path: profile.dspark_path,
    dflash_path: profile.dflash_path || '',
    vision_path: profile.vision_path,
    served_model_name: profile.served_model_name,
    context: profile.context,
    sessions: profile.sessions,
    think: profile.think,
    reasoning_effort: profile.reasoning_effort || 'auto',
    reasoning_budget: profile.reasoning_budget ?? -1,
    preserve_thinking: profile.preserve_thinking || 'auto',
    temperature: profile.temperature,
    max_tokens: profile.max_tokens,
    speculative: profile.speculative,
    yarn_mode: profile.yarn_mode,
    image_loras: profile.image_loras || '',
    image_lora_defaults: profile.image_lora_defaults || '',
    extra_args: profile.extra_args,
  };
}
