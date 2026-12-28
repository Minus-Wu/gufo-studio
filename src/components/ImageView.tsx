import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Brush,
  ChevronDown,
  ChevronUp,
  Dices,
  FileSearch,
  Layers,
  Lock,
  Plus,
  RotateCw,
  Sliders,
  Sparkles,
  Unlock,
  Wand2,
  X,
} from 'lucide-react';
import { ImageModelProfile, MessageImage, ModelFamily, ServerStatus } from '../types';
import {
  applyImageProfileToConfig,
  combineImageDimensions,
  getImageFamilyLabel,
  isImageModelFamily,
  isTurboImageFamily,
  splitImageSize,
  validateImageSize,
} from '../utils/imageModels';
import {
  base64ToPngBlob,
  blobToBase64,
  createJpegThumbnailBase64,
  dataUrlToBlob,
  ensurePngOrJpegBlob,
  GalleryFolder,
  GalleryFolderCounts,
  GalleryReferenceImage,
  GeneratedImageEntry,
  ImageGalleryItem,
  ImageGallerySettings,
  ImageLoraEntry,
  ImageMetadataPayload,
  ImageQueueJob,
  ParsedImageBundle,
} from '../utils/imageEncoding';
import {
  isDescendantImageFolder,
  resolveCreationFolderId,
  UNCLASSIFIED_FOLDER_KEY,
  type ImageFolderSelection,
} from '../utils/imageFolders';
import {
  buildImportedImageMetadata,
  isZipHeaderFromBase64,
  parsePngDimensionsFromBase64,
} from '../utils/imageImport';
import {
  applyNegativeStylePreset,
  applyStylePreset,
  formatPngInfoSummary,
  generateRandomSeed,
  IMAGE_NEGATIVE_STYLE_PRESETS,
  IMAGE_STYLE_PRESETS,
  resolveBatchSeeds,
} from '../utils/imageProHelpers';
import {
  ImagePreview,
  openPairPreview,
  openPreview,
  PreviewGalleryTarget,
  previewKey,
  removeFromPreview,
  updatePreviewItem,
  updatePreviewSessionEntry,
} from '../utils/imagePreview';
import { outputPixels, sizeToPixels } from '../utils/imageMemory';
import { buildRefineRequest, cleanRefinedPrompt, RefineTarget } from '../utils/promptRefine';
import {
  ImageEngineError,
  ImageRecovery,
  pendingImageRecovery,
  sendImageRequest,
  useImageRecovering,
  waitForImageRecovery,
} from '../utils/imageRequest';
import { collectKnownTags, hasTag } from '../utils/imageTags';
import { DimensionSliderField } from './image/DimensionSliderField';
import { ImageFolderModal } from './image/ImageFolderModal';
import { ImageGalleryPanel, invalidateGalleryThumbCache } from './image/ImageGalleryPanel';
import { ImageMoveToFolderModal } from './image/ImageMoveToFolderModal';
import { ImagePreviewModal } from './image/ImagePreviewModal';
import { ImageTagModal } from './image/ImageTagModal';
import { MaskCanvasModal } from './image/MaskCanvasModal';
import { ImageQueuePanel } from './image/ImageQueuePanel';
import { useImageMemoryGuard } from './image/useImageMemoryGuard';
import { PromptHistoryButtons } from './PromptHistoryButtons';
import { MoveToProjectModal } from './workspace/MoveToProjectModal';
import { ProjectMembersModal } from './workspace/ProjectMembersModal';
import { isSharedAcrossProjects, projectKey } from '../utils/projectMembers';
import { useProjectItems } from './workspace/useProjectItems';
import { WorkspaceScope } from './workspace/workspaceTabs';
import { useStudioStore } from '../store/useStudioStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useT } from '../utils/useI18n';
import { useEnvironmentWork } from '../utils/environmentWork';
import { usePromptHistory } from '../utils/usePromptHistory';
import { useStableCallback } from '../utils/useStableCallback';
import { useEngine } from '../engines/useEngine';
import { useChoice, useConfirm, useToast } from './ToastProvider';

interface ImageViewProps extends WorkspaceScope {
  status: ServerStatus;
  configuredModelFamily: ModelFamily;
  configuredImageFamily: ModelFamily;
  onSendToCode?: (image: MessageImage) => void;
}

interface ReferenceImage {
  id: string;
  name: string;
  dataUrl: string;
  blob: Blob;
  maskBlob?: Blob;
  maskPreviewUrl?: string;
}

interface RegisteredLora {
  name: string;
  alias?: string;
  path?: string;
  display_path?: string;
  default_scale?: number;
  active_scale?: number;
}

interface LoraSelectionItem {
  name: string;
  enabled: boolean;
  scale: number;
}

interface GenerationRunParams {
  projectId: string | null;
  folderId?: string | null;
  prompt: string;
  negativePrompt: string;
  size: string;
  steps: number;
  batchN: number;
  background: 'auto' | 'opaque' | 'transparent';
  seedInput: string;
  seedLocked: boolean;
  guidanceScale: number;
  strength: number;
  /**
   * 同一次佇列共用。第一次就以最大的尺寸（`planned`）檢查，通過後（`passed`，皆為像素數）
   * 不再檢查更小的圖片，以免執行到一半停下來等待回答。
   */
  memoryCheck?: { planned: number; passed: number };
}

const MAX_REFERENCE_IMAGES = 10;

interface GalleryQuery {
  projectId: string | null;
  query: string;
  model: string;
  tag: string;
  folderId: ImageFolderSelection;
  includeSubfolders: boolean;
}

const listGallery = ({
  projectId,
  query,
  model,
  tag,
  folderId,
  includeSubfolders,
}: GalleryQuery) =>
  invoke<ImageGalleryItem[]>('image_gallery_list', {
    projectId,
    query: query.trim() || null,
    model: model || null,
    favoritesOnly: false,
    tag: tag.trim() || null,
    seed: null,
    folderId: folderId || null,
    includeSubfolders,
    limit: 120,
    offset: 0,
  });

type FolderModalState =
  | { mode: 'create'; parentId: string | null }
  | { mode: 'edit'; folder: GalleryFolder };

const EMPTY_FOLDER_COUNTS: GalleryFolderCounts = {
  total: 0,
  unclassified: 0,
  byFolder: {},
};

function extractErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const ImageView: React.FC<ImageViewProps> = ({
  projectId = null,
  incognito = false,
  status,
  configuredModelFamily,
  configuredImageFamily,
  onSendToCode,
}) => {
  const { t } = useT();
  const engine = useEngine('image');
  const wakeEngine = useStudioStore((s) => s.wakeEngine);
  const confirm = useConfirm();
  const choose = useChoice();
  const toast = useToast();
  const ensureImageMemory = useImageMemoryGuard();
  const sidecarOnDemandWake = useStudioStore((s) => s.config.sidecar_on_demand_wake ?? true);
  const fullConfig = useStudioStore((s) => s.config);
  const saveConfig = useStudioStore((s) => s.saveConfig);
  const hasProjects = useWorkspaceStore((s) => s.projects.length > 0);
  const contentRevision = useWorkspaceStore((s) => s.contentRevision);
  const configuredImageServer = fullConfig.image_server;
  const savedImageProfiles = configuredImageServer?.profiles ?? [];

  const handleSwitchImageProfile = async (profile: ImageModelProfile) => {
    const { settingsDrafts, discardSettingsDraft } = useStudioStore.getState();
    // 設定檔會取代整個生圖引擎頁，留著舊草稿的話，下次儲存會蓋掉剛切換的內容
    if (settingsDrafts.config.image_server) {
      const ok = await confirm({
        title: t('config.switchProfileTitle', { name: profile.name }),
        message: t('config.switchProfileDiscards', { page: t('configNavShort.image') }),
        confirmText: t('config.discardAndSwitch'),
        cancelText: t('common.cancel'),
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await saveConfig((current) => ({
        image_server: applyImageProfileToConfig(current.image_server, profile),
      }));
      discardSettingsDraft('config', ['image_server']);
      toast.success(`已切換生圖設定檔：${profile.name}`);
    } catch (err) {
      toast.error(`無法儲存設定檔到磁碟：${err}`);
    }
  };

  const sidecarRunning = engine.status.state === 'running';
  const primaryIsImage = isImageModelFamily(status.model_family || configuredModelFamily);
  const primaryImageRunning = status.state === 'running' && primaryIsImage;
  const primaryImageStarting = status.state === 'starting' && primaryIsImage;

  const usingSidecar = sidecarRunning || !primaryImageRunning;
  const activeFamily = usingSidecar
    ? engine.status.model_family || configuredImageFamily
    : status.model_family || configuredModelFamily;
  const activeEndpoint = sidecarRunning ? engine.status.endpoint : status.endpoint;
  const activeModelName = sidecarRunning
    ? engine.status.served_model_name
    : primaryImageRunning
    ? status.served_model_name
    : engine.status.served_model_name;
  const isTurbo = isTurboImageFamily(activeFamily);
  const serverReadyForImage = sidecarRunning || primaryImageRunning;
  const canGenerateOrWake =
    serverReadyForImage ||
    (usingSidecar && !primaryImageStarting && !engine.isStarting && sidecarOnDemandWake);
  const llmReadyForAssist = status.state === 'running' && !primaryIsImage;

  const promptHistory = usePromptHistory('');
  const negativePromptHistory = usePromptHistory('');
  const prompt = promptHistory.value;
  const negativePrompt = negativePromptHistory.value;
  const commitPrompt = promptHistory.commit;
  const commitNegativePrompt = negativePromptHistory.commit;
  const [widthInput, setWidthInput] = useState('1024');
  const [heightInput, setHeightInput] = useState('1024');
  const [customSteps, setCustomSteps] = useState<number | null>(null);
  const configuredDefaultSteps =
    (configuredImageServer?.steps_default ?? 0) >= 2
      ? Math.min(100, Math.max(2, Math.trunc(configuredImageServer.steps_default!)))
      : 40;
  const steps = isTurbo ? 8 : (customSteps ?? configuredDefaultSteps);

  const [batchN, setBatchN] = useState(1);
  const [background, setBackground] = useState<'auto' | 'opaque' | 'transparent'>('auto');
  const [seedInput, setSeedInput] = useState('');
  const [seedLocked, setSeedLocked] = useState(false);
  const [guidanceScale, setGuidanceScale] = useState(1);
  const [strength, setStrength] = useState(1);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [references, setReferences] = useState<ReferenceImage[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [maskTargetRefId, setMaskTargetRefId] = useState<string | null>(null);

  const [registeredLoras, setRegisteredLoras] = useState<RegisteredLora[]>([]);
  const [loraOverrideMode, setLoraOverrideMode] = useState<'default' | 'custom' | 'none'>('default');
  const [loraSelections, setLoraSelections] = useState<LoraSelectionItem[]>([]);

  const [isGenerating, setIsGenerating] = useState(false);
  const isRecovering = useImageRecovering();
  const [refiningTarget, setRefiningTarget] = useState<RefineTarget | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // 圖庫設定、本機磁碟項目與未自動存檔的暫存項目
  const [gallerySettings, setGallerySettings] = useState<ImageGallerySettings>({
    outputDir: '',
    autoSave: true,
  });
  const [diskItems, setDiskItems] = useState<ImageGalleryItem[]>([]);
  const [sessionEntries, setSessionEntries] = useState<GeneratedImageEntry[]>([]);
  const visibleEntries = useProjectItems(sessionEntries, projectId);
  const [knownModels, setKnownModels] = useState<string[]>([]);
  const [knownTags, setKnownTags] = useState<string[]>([]);
  const [gallerySearch, setGallerySearch] = useState('');
  const [selectedModelFilter, setSelectedModelFilter] = useState('');
  const [selectedTag, setSelectedTag] = useState('');
  const [folders, setFolders] = useState<GalleryFolder[]>([]);
  const [folderCounts, setFolderCounts] = useState<GalleryFolderCounts>(EMPTY_FOLDER_COUNTS);
  const [selectedFolder, setSelectedFolder] = useState<ImageFolderSelection>(null);
  const [includeSubfolders, setIncludeSubfolders] = useState(true);
  const [folderModalState, setFolderModalState] = useState<FolderModalState | null>(null);
  const [movingToFolderItems, setMovingToFolderItems] = useState<ImageGalleryItem[] | null>(null);
  const [folderRevision, setFolderRevision] = useState(0);
  const [isLoadingGallery, setIsLoadingGallery] = useState(false);
  const [isImportingGallery, setIsImportingGallery] = useState(false);
  const isImportingGalleryRef = useRef(false);
  const [preview, setPreview] = useState<ImagePreview | null>(null);
  const [movingItem, setMovingItem] = useState<ImageGalleryItem | null>(null);
  const [copyingItem, setCopyingItem] = useState<ImageGalleryItem | null>(null);
  const [managingProjectsItem, setManagingProjectsItem] = useState<ImageGalleryItem | null>(null);
  const [taggingItem, setTaggingItem] = useState<ImageGalleryItem | null>(null);
  const [batchTaggingItems, setBatchTaggingItems] = useState<ImageGalleryItem[] | null>(null);
  const [savingEntry, setSavingEntry] = useState<GeneratedImageEntry | null>(null);
  const [savingEntryIds, setSavingEntryIds] = useState<Set<string>>(() => new Set());
  const savingEntryIdsRef = useRef<Set<string>>(new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [batchMovingItems, setBatchMovingItems] = useState<ImageGalleryItem[] | null>(null);
  const [batchCopyingItems, setBatchCopyingItems] = useState<ImageGalleryItem[] | null>(null);
  const [batchAddingProjectsItems, setBatchAddingProjectsItems] = useState<
    ImageGalleryItem[] | null
  >(null);
  const [isBatchBusy, setIsBatchBusy] = useState(false);

  // 切換專案時不重新掛載，讓進行中的生成與佇列繼續；只把圖庫換成新專案的內容
  const [shownProjectId, setShownProjectId] = useState(projectId);
  if (shownProjectId !== projectId) {
    setShownProjectId(projectId);
    setDiskItems([]);
    setKnownModels([]);
    setKnownTags([]);
    setGallerySearch('');
    setSelectedModelFilter('');
    setSelectedTag('');
    setFolders([]);
    setFolderCounts(EMPTY_FOLDER_COUNTS);
    setSelectedFolder(null);
    setFolderModalState(null);
    setMovingToFolderItems(null);
    setPreview(null);
    setMovingItem(null);
    setCopyingItem(null);
    setManagingProjectsItem(null);
    setTaggingItem(null);
    setBatchTaggingItems(null);
    setSavingEntry(null);
    setSelectionMode(false);
    setSelectedKeys([]);
    setBatchMovingItems(null);
    setBatchCopyingItems(null);
    setBatchAddingProjectsItems(null);
  }

  // 檢視視窗的切換順序與圖庫相同：未存檔的圖片在前
  const previewTargets = useMemo<PreviewGalleryTarget[]>(
    () => [
      ...visibleEntries.map((entry) => ({ kind: 'session' as const, entry })),
      ...diskItems.map((item) => ({ kind: 'disk' as const, item })),
    ],
    [visibleEntries, diskItems],
  );
  // 過濾掉已刪除或被篩選隱藏的項目，並保留點選順序供倆倆比對決定 A / B
  const selectedTargets = useMemo(() => {
    if (selectedKeys.length === 0) return [];
    const byKey = new Map(previewTargets.map((target) => [previewKey(target), target]));
    return selectedKeys
      .map((key) => byKey.get(key))
      .filter((target): target is PreviewGalleryTarget => target !== undefined);
  }, [previewTargets, selectedKeys]);
  const activeSelectedKeys = useMemo(
    () => selectedTargets.map(previewKey),
    [selectedTargets],
  );
  // 切換分頁或進入無痕模式後仍保持掛載，此時不可攔截按鍵
  const isTabShown = useStudioStore((s) => s.activeTab === 'image');
  const isScopeShown = useWorkspaceStore((s) => s.incognito === incognito);

  // 從專案總覽點選的圖片
  const openRequest = useWorkspaceStore((s) => s.openRequest);
  const openImage = useStableCallback((item: ImageGalleryItem) =>
    setPreview(openPreview({ kind: 'disk', item })),
  );
  useEffect(() => {
    if (incognito || openRequest?.tab !== 'image') return;
    useWorkspaceStore.getState().setOpenRequest(null);
    openImage(openRequest.item);
  }, [incognito, openImage, openRequest]);

  // 多 Prompt 生成佇列
  const [queueJobs, setQueueJobs] = useState<ImageQueueJob[]>([]);
  const [isQueueRunning, setIsQueueRunning] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pngInfoInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const queueJobsRef = useRef<ImageQueueJob[]>(queueJobs);
  const queueStopRequestedRef = useRef(false);
  const referencesRef = useRef<ReferenceImage[]>(references);

  /** 立即更新清單，不等畫面重繪。否則立刻失敗的任務仍會被當成待執行，不斷重複執行。 */
  const updateQueueJobs = (update: (prev: ImageQueueJob[]) => ImageQueueJob[]) => {
    queueJobsRef.current = update(queueJobsRef.current);
    setQueueJobs(queueJobsRef.current);
  };

  useEffect(() => {
    referencesRef.current = references;
  }, [references]);

  // 佇列的任務之間 isGenerating 會短暫為 false，所以要一併判斷佇列
  useEnvironmentWork(isGenerating || isQueueRunning || refiningTarget !== null);

  // 離開無痕模式或環境時會卸載，不可讓生成與佇列在背景繼續
  useEffect(
    () => () => {
      queueStopRequestedRef.current = true;
      abortControllerRef.current?.abort();
    },
    [],
  );

  // 取消後重新載入的是同一組 LoRA，期間送出的生成仍要套用使用者的選擇
  const lorasAvailable = serverReadyForImage || isRecovering;
  const effectiveRegisteredLoras = useMemo(
    () => (lorasAvailable ? registeredLoras : []),
    [lorasAvailable, registeredLoras],
  );
  const effectiveLoraSelections = useMemo(
    () => (lorasAvailable ? loraSelections : []),
    [lorasAvailable, loraSelections],
  );

  // 計時器：生成中更新耗時秒數；等待引擎重新載入時尚未開始運算，不計入
  useEffect(() => {
    if (!isGenerating || isRecovering) return;
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [isGenerating, isRecovering]);

  // 載入圖庫設定
  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    invoke<ImageGallerySettings>('image_gallery_get_settings')
      .then((settings) => {
        if (!cancelled) {
          setGallerySettings(settings);
        }
      })
      .catch(() => {
        // 非 Tauri 環境略過
      });
    return () => {
      cancelled = true;
    };
  }, [incognito]);

  const mergeKnownModels = useCallback((items: ImageGalleryItem[]) => {
    setKnownModels((prev) => {
      const set = new Set(prev);
      let changed = false;
      for (const item of items) {
        if (item.modelName && !set.has(item.modelName)) {
          set.add(item.modelName);
          changed = true;
        }
      }
      return changed ? Array.from(set).sort() : prev;
    });
  }, []);

  const mergeKnownTags = useCallback((sources: ReadonlyArray<{ tags?: readonly string[] } | readonly string[]>) => {
    setKnownTags((prev) => collectKnownTags([prev, ...sources]));
  }, []);

  const galleryQuery = useMemo<GalleryQuery>(
    () => ({
      projectId,
      query: gallerySearch,
      model: selectedModelFilter,
      tag: selectedTag,
      folderId: selectedFolder,
      includeSubfolders,
    }),
    [projectId, gallerySearch, selectedModelFilter, selectedTag, selectedFolder, includeSubfolders],
  );
  const galleryQueryRef = useRef(galleryQuery);
  useEffect(() => {
    galleryQueryRef.current = galleryQuery;
  }, [galleryQuery]);

  const bumpFolderRevision = useCallback(() => {
    setFolderRevision((r) => r + 1);
  }, []);

  /** 以目前的專案與篩選條件重新讀取；生成期間可能已切換，不能使用開始生成時的條件。 */
  const refreshGallery = useCallback(async () => {
    const requested = galleryQueryRef.current;
    setIsLoadingGallery(true);
    try {
      const list = await listGallery(requested);
      if (galleryQueryRef.current !== requested) return;
      setDiskItems(list);
      mergeKnownModels(list);
      mergeKnownTags(list);
    } catch {
      // 非 Tauri 環境或圖庫尚未初始化時略過
    } finally {
      setIsLoadingGallery(false);
    }
  }, [mergeKnownModels, mergeKnownTags]);

  // 依專案、搜尋、收藏、模型與標籤篩選載入本機磁碟圖庫（防抖 200ms）
  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      listGallery(galleryQuery)
        .then((list) => {
          if (cancelled) return;
          setDiskItems(list);
          mergeKnownModels(list);
          mergeKnownTags(list);
        })
        .catch(() => {
          // 忽略非 Tauri 環境錯誤
        });
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contentRevision, galleryQuery, incognito, mergeKnownModels, mergeKnownTags]);

  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    invoke<string[]>('image_gallery_list_tags', { projectId })
      .then((list) => {
        if (cancelled || !Array.isArray(list)) return;
        setKnownTags(collectKnownTags([list]));
      })
      .catch(() => {
        // 非 Tauri 環境或尚未支援時略過
      });
    return () => {
      cancelled = true;
    };
  }, [contentRevision, incognito, projectId]);

  useEffect(() => {
    if (incognito) return;
    let cancelled = false;
    invoke<GalleryFolder[]>('image_gallery_folder_list', { projectId })
      .then((list) => {
        if (cancelled || !Array.isArray(list)) return;
        setFolders(list);
      })
      .catch(() => {
        // 非 Tauri 環境或尚未支援時略過
      });
    invoke<GalleryFolderCounts>('image_gallery_folder_counts', { projectId })
      .then((counts) => {
        if (
          cancelled ||
          !counts ||
          typeof counts !== 'object' ||
          typeof counts.total !== 'number' ||
          typeof counts.unclassified !== 'number' ||
          !counts.byFolder ||
          typeof counts.byFolder !== 'object'
        ) {
          return;
        }
        setFolderCounts(counts);
      })
      .catch(() => {
        // 非 Tauri 環境或尚未支援時略過
      });
    return () => {
      cancelled = true;
    };
  }, [contentRevision, folderRevision, incognito, projectId]);

  // 查詢伺服器已註冊的 LoRA 列表
  useEffect(() => {
    if (!serverReadyForImage) return;
    const origin = activeEndpoint.replace(/\/v1\/?$/, '');
    const headers: Record<string, string> = {};
    if (status.api_key) {
      headers['Authorization'] = `Bearer ${status.api_key}`;
    }
    let cancelled = false;
    fetch(`${origin}/sdapi/v1/loras`, { headers })
      .then((res) => (res.ok ? res.json() : []))
      .then((list: unknown) => {
        if (cancelled || !Array.isArray(list)) return;
        const parsed: RegisteredLora[] = list.filter(
          (item): item is RegisteredLora =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as { name?: unknown }).name === 'string',
        );
        setRegisteredLoras(parsed);
        // 引擎重新啟動後會再次取得清單，不可重設使用者已調整的項目
        setLoraSelections((prev) =>
          parsed.map(
            (item) =>
              prev.find((selection) => selection.name === item.name) ?? {
                name: item.name,
                enabled: (item.default_scale ?? 0) > 0,
                scale: item.default_scale && item.default_scale > 0 ? item.default_scale : 0.8,
              },
          ),
        );
      })
      .catch(() => {
        if (!cancelled) {
          setRegisteredLoras([]);
          setLoraSelections([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [serverReadyForImage, activeEndpoint, status.api_key]);

  const { size: effectiveSize, error: sizeError } = combineImageDimensions(widthInput, heightInput);

  const showNotice = useCallback((msg: string) => {
    setNoticeMsg(msg);
    setTimeout(() => setNoticeMsg(null), 4000);
  }, []);

  const addReferenceFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files).filter(
      (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name),
    );
    if (arr.length === 0) return;

    const remaining = MAX_REFERENCE_IMAGES - references.length;
    if (remaining <= 0) {
      setErrorMsg(`最多僅支援上傳 ${MAX_REFERENCE_IMAGES} 張參考圖。`);
      return;
    }

    const slice = arr.slice(0, remaining);
    if (arr.length > remaining) {
      showNotice(`已達上限 ${MAX_REFERENCE_IMAGES} 張，僅加入前 ${remaining} 張參考圖。`);
    }

    try {
      const converted = await Promise.all(
        slice.map(async (file, idx) => {
          const { blob, dataUrl, name } = await ensurePngOrJpegBlob(
            file,
            file.name || `ref-${idx + 1}.png`,
          );
          return {
            id: `ref-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
            name,
            dataUrl,
            blob,
          } as ReferenceImage;
        }),
      );
      setReferences((prev) => [...prev, ...converted]);
      setErrorMsg(null);
    } catch (err: unknown) {
      setErrorMsg(`讀取參考圖失敗：${extractErrorMessage(err)}`);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addReferenceFiles(files);
    }
  };

  const moveReference = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= references.length) return;
    setReferences((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeReference = (id: string) => {
    setReferences((prev) => prev.filter((r) => r.id !== id));
  };

  const clearReferenceMask = (id: string) => {
    setReferences((prev) =>
      prev.map((r) =>
        r.id === id ? { ...r, maskBlob: undefined, maskPreviewUrl: undefined } : r,
      ),
    );
  };

  const applyMetadataToForm = useCallback(
    (meta: {
      prompt: string;
      negativePrompt: string;
      size: string;
      steps: number;
      seed?: number | null;
      guidanceScale: number;
      strength: number;
      background: string;
      loras?: ImageLoraEntry[];
    }) => {
      commitPrompt(meta.prompt || '');
      commitNegativePrompt(meta.negativePrompt || '');
      const dims = splitImageSize(meta.size);
      setWidthInput(dims.width);
      setHeightInput(dims.height);
      if (!isTurbo && meta.steps >= 2) {
        setCustomSteps(meta.steps);
      }
      if (
        meta.background === 'auto' ||
        meta.background === 'opaque' ||
        meta.background === 'transparent'
      ) {
        setBackground(meta.background);
      }
      setSeedInput(meta.seed != null ? String(meta.seed) : '');
      setSeedLocked(meta.seed != null);
      setGuidanceScale(meta.guidanceScale || 1);
      setStrength(meta.strength || 1);

      if (meta.loras && meta.loras.length > 0 && effectiveRegisteredLoras.length > 0) {
        setLoraOverrideMode('custom');
        setLoraSelections((prev) =>
          prev.map((item) => {
            const matched = meta.loras?.find((l) => l.name === item.name);
            return matched
              ? { ...item, enabled: true, scale: matched.scale }
              : { ...item, enabled: false };
          }),
        );
      }
    },
    [isTurbo, effectiveRegisteredLoras.length, commitPrompt, commitNegativePrompt],
  );

  const handleReadPngInfoFile = async (file: File) => {
    try {
      const b64 = await blobToBase64(file);
      const meta = await invoke<ImageMetadataPayload | null>('image_read_png_metadata', {
        base64Data: b64,
      });
      if (!meta) {
        toast.info('此 PNG 不含 Gufo Studio 或 A1111 生成參數 Metadata。');
        return;
      }
      applyMetadataToForm(meta);
      toast.success(`已還原生成參數：${formatPngInfoSummary(meta)}`);
    } catch (err: unknown) {
      toast.error(`讀取 PNG Metadata 失敗：${extractErrorMessage(err)}`);
    }
  };

  const handleCancel = () => {
    queueStopRequestedRef.current = true;
    abortControllerRef.current?.abort();
  };

  const handleRefinePrompt = async (target: RefineTarget) => {
    if (!llmReadyForAssist || refiningTarget !== null || isGenerating) return;
    const isNegative = target === 'negative';
    const input = { target, prompt, negativePrompt, referenceCount: references.length };
    const request = buildRefineRequest(input);
    if (!request) {
      setErrorMsg(
        isNegative
          ? '請先輸入正向或反向提示詞，再點擊「AI 潤飾」。'
          : '請先輸入簡短畫面想法或中文描述，再點擊「AI 潤飾」。',
      );
      return;
    }
    setErrorMsg(null);
    setRefiningTarget(target);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }
      const resp = await fetch(`${status.endpoint}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: status.served_model_name,
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
          temperature: 0.4,
          max_tokens: request.maxTokens,
          reasoning_effort: 'none',
          chat_template_kwargs: { enable_thinking: false },
          stream: false,
          ...(incognito ? { cache_prompt: false } : {}),
        }),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: unknown }; finish_reason?: string | null }>;
      };
      const choice = data?.choices?.[0];
      const cleaned = cleanRefinedPrompt(
        String(choice?.message?.content || ''),
        input,
        choice?.finish_reason,
      );
      if (!cleaned) {
        throw new Error('LLM 未回傳有效的潤飾結果');
      }
      if (isNegative) {
        commitNegativePrompt(cleaned);
        showNotice(`已由 ${status.served_model_name} 潤飾並填入反向提示詞（可按復原還原）。`);
      } else {
        commitPrompt(cleaned);
        showNotice(`已由 ${status.served_model_name} 潤飾並填入正向提示詞（可按復原還原）。`);
      }
    } catch (err: unknown) {
      setErrorMsg(`AI 潤飾失敗：${extractErrorMessage(err)}`);
    } finally {
      setRefiningTarget(null);
    }
  };

  const executeGeneration = useCallback(
    async (runParams: GenerationRunParams) => {
      const trimmedPrompt = runParams.prompt.trim();
      if (!trimmedPrompt) {
        throw new Error('請輸入圖片描述提示詞（Prompt）。');
      }
      const sizeCheck = validateImageSize(runParams.size);
      if (sizeCheck) {
        throw new Error(sizeCheck);
      }
      if (runParams.seedInput.trim()) {
        const parsedSeed = parseInt(runParams.seedInput.trim(), 10);
        if (!Number.isFinite(parsedSeed) || Number.isNaN(parsedSeed) || parsedSeed < 0) {
          throw new Error('Seed 必須為非負整數（留空表示隨機）。');
        }
      }

      setErrorMsg(null);
      setIsGenerating(true);
      setElapsedSec(0);
      if (incognito) useWorkspaceStore.getState().markIncognitoContent();

      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const headers: Record<string, string> = {};
      if (status.api_key) {
        headers['Authorization'] = `Bearer ${status.api_key}`;
      }

      const activeRefs = referencesRef.current;
      const isEditMode = activeRefs.length > 0;
      const modelName =
        activeModelName || (isTurbo ? 'Qwen-Image-2.1-Turbo' : 'Qwen-Image-2.1');
      const effectiveSteps = isTurbo
        ? 8
        : Math.min(100, Math.max(2, Math.trunc(runParams.steps || configuredDefaultSteps)));
      const effectiveN = Math.min(10, Math.max(1, Math.trunc(runParams.batchN || 1)));
      const effectiveGuidance = Math.min(100, Math.max(0, Number(runParams.guidanceScale) || 1));
      const effectiveStrength = Math.min(1, Math.max(0.01, Number(runParams.strength) || 1));

      const { baseSeed, seeds } = resolveBatchSeeds(
        runParams.seedInput,
        runParams.seedLocked,
        effectiveN,
      );

      const lorasList: ImageLoraEntry[] =
        effectiveRegisteredLoras.length === 0 || loraOverrideMode === 'default'
          ? []
          : loraOverrideMode === 'none'
          ? []
          : effectiveLoraSelections
              .filter((item) => item.enabled)
              .map((item) => ({ name: item.name, scale: item.scale }));

      const lorasField =
        effectiveRegisteredLoras.length === 0 || loraOverrideMode === 'default'
          ? undefined
          : lorasList;

      try {
        let targetEndpoint = activeEndpoint;
        await waitForImageRecovery(abortController.signal);
        if (usingSidecar) {
          const { memoryCheck } = runParams;
          const hasStartImage =
            effectiveStrength < 1 || activeRefs.some((ref) => Boolean(ref.maskBlob));
          const startImage = hasStartImage ? activeRefs[0]?.blob : undefined;
          const pixels = Math.max(
            await outputPixels(runParams.size || 'auto', startImage),
            memoryCheck?.planned ?? 0,
          );
          if (pixels > (memoryCheck?.passed ?? 0)) {
            await ensureImageMemory(pixels, abortController.signal);
            if (memoryCheck) memoryCheck.passed = pixels;
          }
        }
        const startedAt = performance.now();
        if (usingSidecar) {
          // 等待期間狀態可能改變，不可使用畫面更新前的值
          const { state, endpoint } = useStudioStore.getState().engines.image;
          targetEndpoint = endpoint;
          if (state !== 'running' && sidecarOnDemandWake) {
            toast.info(t('uma.wakingToast', { name: '生圖引擎' }));
            targetEndpoint = (await wakeEngine('image')).endpoint;
          }
        }
        const requestRole = usingSidecar ? 'image' : 'primary';
        if (usingSidecar) {
          invoke('touch_sidecar_activity', { role: 'image' }).catch(() => {});
        }
        let response: Response;
        if (isEditMode) {
          const formData = new FormData();
          formData.append('model', modelName);
          formData.append('prompt', trimmedPrompt);
          for (const refImg of activeRefs) {
            formData.append('image[]', refImg.blob, refImg.name);
          }
          const maskedRef = activeRefs.find((r) => Boolean(r.maskBlob));
          if (maskedRef?.maskBlob) {
            formData.append('mask', maskedRef.maskBlob, 'mask.png');
          }
          if (runParams.size) {
            formData.append('size', runParams.size);
          }
          formData.append('steps', String(effectiveSteps));
          if (effectiveN > 1) {
            formData.append('n', String(effectiveN));
          }
          if (runParams.background !== 'auto') {
            formData.append('background', runParams.background);
          }
          formData.append('seed', String(baseSeed));
          if (runParams.negativePrompt.trim()) {
            formData.append('negative_prompt', runParams.negativePrompt.trim());
          }
          if (effectiveGuidance !== 1) {
            formData.append('guidance_scale', String(effectiveGuidance));
          }
          if (effectiveStrength < 1) {
            formData.append('strength', String(effectiveStrength));
          }
          if (lorasField !== undefined) {
            formData.append('loras', JSON.stringify(lorasField));
          }

          response = await sendImageRequest(requestRole, `${targetEndpoint}/images/edits`, {
            method: 'POST',
            headers,
            body: formData,
            signal: abortController.signal,
          });
        } else {
          const payload: Record<string, unknown> = {
            model: modelName,
            prompt: trimmedPrompt,
            size: runParams.size || 'auto',
            steps: effectiveSteps,
            n: effectiveN,
            background: runParams.background,
            seed: baseSeed,
          };
          if (runParams.negativePrompt.trim()) {
            payload.negative_prompt = runParams.negativePrompt.trim();
          }
          if (effectiveGuidance !== 1) {
            payload.guidance_scale = effectiveGuidance;
          }
          if (effectiveStrength < 1) {
            payload.strength = effectiveStrength;
          }
          if (lorasField !== undefined) {
            payload.loras = lorasField;
          }

          response = await sendImageRequest(requestRole, `${targetEndpoint}/images/generations`, {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: abortController.signal,
          });
        }

        if (!response.ok) {
          const errText = await response.text();
          let detail = errText;
          try {
            const parsed = JSON.parse(errText) as { error?: { message?: string } };
            detail = parsed?.error?.message || errText;
          } catch {
            // 保留純文字錯誤
          }
          throw new Error(`HTTP ${response.status}: ${detail}`);
        }

        const json = (await response.json()) as { data?: Array<{ b64_json?: unknown }> };
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        const rawItems = Array.isArray(json?.data) ? json.data : [];
        if (rawItems.length === 0) {
          throw new Error('伺服器未回傳任何圖片資料。');
        }

        const b64List = rawItems
          .map((item) => (typeof item?.b64_json === 'string' ? item.b64_json : ''))
          .filter((b64) => b64.length > 0);
        if (b64List.length === 0) {
          throw new Error('回傳格式中缺少 b64_json 圖片內容。');
        }

        const sourceRefThumbB64 =
          isEditMode && activeRefs[0]
            ? await createJpegThumbnailBase64(activeRefs[0].dataUrl, 640, 0.85).catch(
                () => undefined,
              )
            : undefined;
        const sourceRefThumbDataUrl = sourceRefThumbB64
          ? `data:image/jpeg;base64,${sourceRefThumbB64}`
          : undefined;

        const serializedRefs: GalleryReferenceImage[] = [];
        if (isEditMode) {
          for (const r of activeRefs) {
            let maskDataUrl: string | null = null;
            if (r.maskBlob) {
              const maskB64 = await blobToBase64(r.maskBlob).catch(() => '');
              if (maskB64) maskDataUrl = `data:image/png;base64,${maskB64}`;
            }
            serializedRefs.push({
              name: r.name,
              dataUrl: r.dataUrl,
              maskDataUrl,
            });
          }
        }

        const now = Date.now();
        const savedDiskItems: ImageGalleryItem[] = [];
        const unsavedEntries: GeneratedImageEntry[] = [];

        for (let idx = 0; idx < b64List.length; idx++) {
          const b64 = b64List[idx];
          const itemSeed = seeds[idx] ?? baseSeed + idx;
          const metadata: ImageMetadataPayload = {
            prompt: trimmedPrompt,
            negativePrompt: runParams.negativePrompt.trim(),
            modelName,
            mode: isEditMode ? 'edit' : 'generate',
            size: runParams.size || 'auto',
            steps: effectiveSteps,
            seed: itemSeed,
            guidanceScale: effectiveGuidance,
            strength: effectiveStrength,
            background: runParams.background,
            loras: lorasList,
            // 各差 1 毫秒；檢視視窗據此判斷哪些圖片是同一次生成的（`isSameBatch`）
            createdAt: now + idx,
          };

          if (gallerySettings.autoSave && !incognito) {
            try {
              const thumbB64 = await createJpegThumbnailBase64(b64, 360, 0.82).catch(
                () => null,
              );
              const saved = await invoke<ImageGalleryItem>('image_gallery_save_item', {
                req: {
                  base64Data: b64,
                  thumbnailBase64: thumbB64,
                  sourceRefThumb: sourceRefThumbDataUrl ?? null,
                  metadata,
                  elapsedMs,
                  projectId: runParams.projectId,
                  folderId: runParams.folderId ?? null,
                  references: serializedRefs,
                },
              });
              savedDiskItems.push(saved);
              continue;
            } catch (persistErr: unknown) {
              toast.error(`自動存檔失敗，改以暫存顯示：${extractErrorMessage(persistErr)}`);
            }
          }

          unsavedEntries.push({
            id: `img-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
            projectId: runParams.projectId,
            dataUrl: `data:image/png;base64,${b64}`,
            base64: b64,
            prompt: metadata.prompt,
            negativePrompt: metadata.negativePrompt,
            size: metadata.size,
            steps: metadata.steps,
            seed: itemSeed,
            guidanceScale: metadata.guidanceScale,
            strength: metadata.strength,
            background: runParams.background,
            mode: isEditMode ? 'edit' : 'generate',
            modelName,
            elapsedMs,
            createdAt: metadata.createdAt ?? now,
            loras: lorasList,
            sourceRefThumb: sourceRefThumbDataUrl,
            references: serializedRefs.length > 0 ? serializedRefs : undefined,
          });
        }

        if (savedDiskItems.length > 0) {
          if (galleryQueryRef.current.projectId === runParams.projectId) {
            mergeKnownModels(savedDiskItems);
          }
          bumpFolderRevision();
          await refreshGallery();
        }
        if (unsavedEntries.length > 0) {
          setSessionEntries((prev) => [...unsavedEntries.reverse(), ...prev]);
        }
      } finally {
        if (usingSidecar) {
          invoke('touch_sidecar_activity', { role: 'image' }).catch(() => {});
        }
        setIsGenerating(false);
        setElapsedSec(0);
        abortControllerRef.current = null;
      }
    },
    [
      status.api_key,
      activeModelName,
      configuredDefaultSteps,
      isTurbo,
      activeEndpoint,
      usingSidecar,
      sidecarOnDemandWake,
      wakeEngine,
      ensureImageMemory,
      t,
      effectiveRegisteredLoras.length,
      loraOverrideMode,
      effectiveLoraSelections,
      gallerySettings.autoSave,
      incognito,
      toast,
      mergeKnownModels,
      bumpFolderRevision,
      refreshGallery,
    ],
  );

  /** 取消或失敗後引擎需要重新載入，一併告知使用者，並回報無法自動完成的情形。 */
  const announceRecovery = (recovering: Promise<ImageRecovery>, message = '') => {
    void recovering.then(({ outcome, error }) => {
      if (outcome === 'not_needed') return;
      if (outcome === 'manual') toast.warning(t('image.restartManually'), 10000);
      if (outcome === 'failed') {
        toast.error(t('image.restartFailed', { error: error ?? '' }));
      }
    });
    if (pendingImageRecovery()) {
      showNotice(`${message}${t('image.engineReloading')}`.trim());
    } else if (message) {
      showNotice(message);
    }
  };

  const announceCancelled = (message: string) => {
    const recovering = pendingImageRecovery();
    if (recovering) announceRecovery(recovering, message);
    else showNotice(message);
  };

  const handleGenerate = async () => {
    if (!canGenerateOrWake || isGenerating || isQueueRunning) return;
    try {
      await executeGeneration({
        projectId,
        folderId: resolveCreationFolderId(selectedFolder, folders),
        prompt,
        negativePrompt,
        size: effectiveSize,
        steps,
        batchN,
        background,
        seedInput,
        seedLocked,
        guidanceScale,
        strength,
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        announceCancelled('已取消圖片生成。');
      } else {
        setErrorMsg(extractErrorMessage(err));
        if (err instanceof ImageEngineError) announceRecovery(err.recovery);
      }
    }
  };

  // 佇列管理與依序執行
  const createQueueJob = (jobPrompt: string): ImageQueueJob => ({
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    projectId,
    folderId: resolveCreationFolderId(selectedFolder, folders),
    prompt: jobPrompt,
    negativePrompt: negativePrompt.trim(),
    size: effectiveSize || '1024x1024',
    steps,
    batchN,
    seedInput,
    seedLocked,
    guidanceScale,
    strength,
    background,
    status: 'pending',
  });

  const handleAddCurrentJob = () => {
    const trimmed = prompt.trim();
    if (!trimmed || sizeError) return;
    updateQueueJobs((prev) => [...prev, createQueueJob(trimmed)]);
    showNotice('已將目前設定加入生成佇列。');
  };

  const handleAddBatchPrompts = (prompts: string[]) => {
    if (prompts.length === 0) return;
    const newJobs = prompts.map((p) => createQueueJob(p));
    updateQueueJobs((prev) => [...prev, ...newJobs]);
    showNotice(`已批次加入 ${newJobs.length} 筆待生成任務。`);
  };

  const handleStartQueue = async () => {
    if (!canGenerateOrWake || isGenerating || isQueueRunning) return;
    queueStopRequestedRef.current = false;
    setIsQueueRunning(true);
    const memoryCheck = {
      planned: Math.max(
        0,
        ...queueJobsRef.current
          .filter((job) => job.status === 'pending')
          .map((job) => sizeToPixels(job.size)),
      ),
      passed: 0,
    };

    try {
      while (!queueStopRequestedRef.current) {
        const nextJob = queueJobsRef.current.find((j) => j.status === 'pending');
        if (!nextJob) break;

        updateQueueJobs((prev) =>
          prev.map((j) => (j.id === nextJob.id ? { ...j, status: 'running', error: undefined } : j)),
        );

        try {
          await executeGeneration({
            projectId: nextJob.projectId,
            folderId: nextJob.folderId ?? null,
            prompt: nextJob.prompt,
            negativePrompt: nextJob.negativePrompt,
            size: nextJob.size,
            steps: nextJob.steps,
            batchN: nextJob.batchN,
            background: nextJob.background,
            seedInput: nextJob.seedInput,
            seedLocked: nextJob.seedLocked,
            guidanceScale: nextJob.guidanceScale,
            strength: nextJob.strength,
            memoryCheck,
          });
          updateQueueJobs((prev) =>
            prev.map((j) => (j.id === nextJob.id ? { ...j, status: 'done' } : j)),
          );
        } catch (err: unknown) {
          const aborted = err instanceof DOMException && err.name === 'AbortError';
          const msg = aborted ? '已手動取消' : extractErrorMessage(err);
          if (err instanceof ImageEngineError) {
            // 常因記憶體不足而失敗，下一個任務要重新檢查
            memoryCheck.passed = 0;
            announceRecovery(err.recovery);
          }
          updateQueueJobs((prev) =>
            prev.map((j) =>
              j.id === nextJob.id
                ? { ...j, status: aborted ? 'pending' : 'error', error: aborted ? undefined : msg }
                : j,
            ),
          );
          if (aborted) {
            announceCancelled('已停止佇列執行。');
            break;
          }
        }
      }
    } finally {
      setIsQueueRunning(false);
    }
  };

  const handleStopQueue = () => {
    queueStopRequestedRef.current = true;
    abortControllerRef.current?.abort();
  };

  const handleChooseOutputDir = async () => {
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇圖片輸出資料夾',
        defaultPath: gallerySettings.outputDir || null,
      });
      if (!selected) return;
      const updated = await invoke<ImageGallerySettings>('image_gallery_save_settings', {
        outputDir: selected,
        autoSave: gallerySettings.autoSave,
      });
      setGallerySettings(updated);
      toast.success(`已更新輸出目錄：${updated.outputDir}`);
    } catch (err: unknown) {
      toast.error(`設定輸出目錄失敗：${extractErrorMessage(err)}`);
    }
  };

  const handleToggleAutoSave = async (enabled: boolean) => {
    try {
      const updated = await invoke<ImageGallerySettings>('image_gallery_save_settings', {
        outputDir: gallerySettings.outputDir,
        autoSave: enabled,
      });
      setGallerySettings(updated);
      showNotice(enabled ? '已開啟生成圖片自動存檔。' : '已切換為手動另存模式（生成結果暫存於畫廊）。');
    } catch (err: unknown) {
      toast.error(`更新自動存檔設定失敗：${extractErrorMessage(err)}`);
    }
  };

  const closeInPreview = (kind: PreviewGalleryTarget['kind'], id: string) =>
    setPreview((prev) => prev && removeFromPreview(prev, kind, id));

  const handleDeleteDiskItem = async (item: ImageGalleryItem) => {
    if (isSharedAcrossProjects(item.projectIds)) {
      const action = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message: t('workspace.sharedDeleteMessage', {
          name: item.fileName,
          count: item.projectIds?.length ?? 2,
        }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!action || action === 'cancel') return;
      if (action === 'unlink') {
        try {
          await invoke('image_gallery_remove_item_from_project', { id: item.id, projectId });
          setDiskItems((prev) => prev.filter((it) => it.id !== item.id));
          closeInPreview('disk', item.id);
          bumpFolderRevision();
          useWorkspaceStore.getState().notifyContentChanged();
          toast.success(t('workspace.unlinkedFromProject'));
        } catch (err: unknown) {
          toast.error(t('workspace.unlinkFailed', { error: extractErrorMessage(err) }));
        }
        return;
      }
      try {
        await invoke('image_gallery_delete_item', { id: item.id, deleteFile: true });
        invalidateGalleryThumbCache(item.id);
        setDiskItems((prev) => prev.filter((it) => it.id !== item.id));
        closeInPreview('disk', item.id);
        bumpFolderRevision();
        useWorkspaceStore.getState().notifyContentChanged();
        toast.success('已刪除圖片與本機檔案。');
      } catch (err: unknown) {
        toast.error(`刪除圖片失敗：${extractErrorMessage(err)}`);
      }
      return;
    }

    if (
      !(await confirm({
        title: '刪除圖片',
        message: `確定要從圖庫移除「${item.fileName}」並刪除本機 PNG 檔案嗎？`,
        confirmText: '刪除檔案',
        danger: true,
      }))
    ) {
      return;
    }
    try {
      await invoke('image_gallery_delete_item', { id: item.id, deleteFile: true });
      invalidateGalleryThumbCache(item.id);
      setDiskItems((prev) => prev.filter((it) => it.id !== item.id));
      closeInPreview('disk', item.id);
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success('已刪除圖片與本機檔案。');
    } catch (err: unknown) {
      toast.error(`刪除圖片失敗：${extractErrorMessage(err)}`);
    }
  };

  const handleMoveItem = async (
    item: ImageGalleryItem,
    targetProjectId: string | null,
    projectName: string,
  ) => {
    try {
      await invoke('image_gallery_move_item', {
        id: item.id,
        projectId: targetProjectId,
        fromProjectKey: projectKey(projectId),
      });
      setDiskItems((prev) => prev.filter((it) => it.id !== item.id));
      closeInPreview('disk', item.id);
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.moved', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.moveFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleSetItemProjects = async (
    item: ImageGalleryItem,
    nextProjectIds: (string | null)[],
  ) => {
    const stillInCurrent = nextProjectIds.some((id) => projectKey(id) === projectKey(projectId));
    try {
      const updated = await invoke<(string | null)[]>('image_gallery_set_item_projects', {
        id: item.id,
        projectIds: nextProjectIds,
      });
      if (stillInCurrent) {
        setDiskItems((prev) =>
          prev.map((it) => (it.id === item.id ? { ...it, projectIds: updated } : it)),
        );
        setPreview((prev) => prev && updatePreviewItem(prev, item.id, { projectIds: updated }));
      } else {
        setDiskItems((prev) => prev.filter((it) => it.id !== item.id));
        closeInPreview('disk', item.id);
        bumpFolderRevision();
      }
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.projectsUpdated', { count: nextProjectIds.length }));
    } catch (err: unknown) {
      toast.error(t('workspace.projectsUpdateFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleCopyItem = async (
    item: ImageGalleryItem,
    targetProjectId: string | null,
    projectName: string,
  ) => {
    try {
      await invoke('image_gallery_copy_item', { id: item.id, projectId: targetProjectId });
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('workspace.copied', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.copyFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleMoveFolder = async (folderId: string, parentId: string | null) => {
    if (parentId && isDescendantImageFolder(folders, parentId, folderId)) {
      toast.error(t('image.moveFolderCycleError'));
      return;
    }
    try {
      await invoke<GalleryFolder>('image_gallery_folder_move', { id: folderId, parentId });
      toast.success(t('image.folderUpdateSuccess'));
      bumpFolderRevision();
      if (selectedFolder !== null && selectedFolder !== UNCLASSIFIED_FOLDER_KEY) {
        await refreshGallery();
      }
    } catch (err: unknown) {
      toast.error(t('image.folderSaveFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleDeleteFolder = async (folder: GalleryFolder) => {
    const ok = await confirm({
      title: t('image.folderDeleteTitle'),
      message: t('image.folderDeleteMessage', { name: folder.name }),
      confirmText: t('image.folderDeleteConfirm'),
      danger: true,
    });
    if (!ok) return;
    try {
      await invoke('image_gallery_folder_delete', { id: folder.id });
      const affectedSelection =
        selectedFolder !== null &&
        selectedFolder !== UNCLASSIFIED_FOLDER_KEY &&
        isDescendantImageFolder(folders, selectedFolder, folder.id);
      if (affectedSelection) {
        setSelectedFolder(null);
      } else {
        await refreshGallery();
      }
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('image.folderDeleteSuccess'));
    } catch (err: unknown) {
      toast.error(t('image.folderDeleteFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleMoveImagesToFolder = async (
    ids: string[],
    targetFolderId: string | null,
    folderLabel?: string,
  ) => {
    if (ids.length === 0 || isBatchBusy) return;
    setIsBatchBusy(true);
    try {
      const moved = await invoke<number>('image_gallery_move_to_folder', {
        projectId,
        ids,
        folderId: targetFolderId,
      });
      const movedCount = typeof moved === 'number' ? moved : ids.length;
      const movedIdSet = new Set(ids);
      setPreview((prev) => {
        let next = prev;
        for (const id of ids) {
          next = next && updatePreviewItem(next, id, { folderId: targetFolderId });
        }
        return next;
      });
      setDiskItems((prev) =>
        prev.map((it) => (movedIdSet.has(it.id) ? { ...it, folderId: targetFolderId } : it)),
      );
      if (ids.length > 1) {
        setSelectedKeys((prev) => prev.filter((key) => !movedIdSet.has(key.replace(/^disk-/, ''))));
      }
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      await refreshGallery();
      const label =
        folderLabel ??
        (targetFolderId
          ? folders.find((f) => f.id === targetFolderId)?.name ?? targetFolderId
          : t('image.unclassifiedImages'));
      toast.success(t('image.moveToFolderSuccess', { count: movedCount, name: label }));
    } catch (err: unknown) {
      toast.error(t('image.moveToFolderFailed', { error: extractErrorMessage(err) }));
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleRequestBatchMoveToFolder = () => {
    if (incognito || isBatchBusy) return;
    const diskTargets = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    if (diskTargets.length > 0) {
      setMovingToFolderItems(diskTargets);
    }
  };

  const handleRemoveSessionItem = (id: string) => {
    setSessionEntries((prev) => prev.filter((e) => e.id !== id));
    closeInPreview('session', id);
  };

  const handleToggleSelectionMode = () => {
    setSelectionMode((prev) => {
      if (prev) {
        setSelectedKeys([]);
        setBatchMovingItems(null);
        setBatchCopyingItems(null);
        setBatchAddingProjectsItems(null);
      }
      return !prev;
    });
  };

  const handleToggleSelectTarget = (target: PreviewGalleryTarget) => {
    const key = previewKey(target);
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  const handleSelectAll = () => {
    setSelectedKeys((prev) => {
      const targetKeys = previewTargets.map(previewKey);
      const targetSet = new Set(targetKeys);
      const kept = prev.filter((key) => targetSet.has(key));
      const keptSet = new Set(kept);
      return [...kept, ...targetKeys.filter((key) => !keptSet.has(key))];
    });
  };

  const handleClearSelection = () => {
    setSelectedKeys([]);
  };

  const handleBatchCompare = (layout: 'sideBySide' | 'overlay') => {
    if (selectedTargets.length !== 2) return;
    setPreview(openPairPreview(selectedTargets[0], selectedTargets[1], layout));
  };

  const handleSaveItemTags = async (item: ImageGalleryItem, nextTags: string[]) => {
    try {
      const savedTags = await invoke<string[]>('image_gallery_update_tags', {
        id: item.id,
        tags: nextTags,
      });
      const resolved = Array.isArray(savedTags) ? savedTags : nextTags;
      setDiskItems((prev) => {
        const updated = prev.map((it) => (it.id === item.id ? { ...it, tags: resolved } : it));
        return selectedTag && !hasTag(resolved, selectedTag)
          ? updated.filter((it) => it.id !== item.id)
          : updated;
      });
      setPreview((prev) => prev && updatePreviewItem(prev, item.id, { tags: resolved }));
      mergeKnownTags([resolved]);
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('image.tagUpdated'));
    } catch (err: unknown) {
      toast.error(t('image.tagUpdateFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleRequestBatchTags = () => {
    if (incognito || isBatchBusy) return;
    const diskTargets = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    if (diskTargets.length > 0) {
      setBatchTaggingItems(diskTargets);
    }
  };

  const handleBatchUpdateTags = async (
    items: ImageGalleryItem[],
    addTags: string[],
    removeTags: string[],
  ) => {
    if (items.length === 0 || (addTags.length === 0 && removeTags.length === 0) || isBatchBusy) {
      return;
    }
    setIsBatchBusy(true);
    try {
      const updatedMap = await invoke<Record<string, string[]>>(
        'image_gallery_batch_update_tags',
        {
          ids: items.map((item) => item.id),
          addTags,
          removeTags,
        },
      );
      if (updatedMap && typeof updatedMap === 'object') {
        setDiskItems((prev) => {
          const updated = prev.map((it) =>
            Object.prototype.hasOwnProperty.call(updatedMap, it.id)
              ? { ...it, tags: updatedMap[it.id] }
              : it,
          );
          return selectedTag
            ? updated.filter((it) => hasTag(it.tags, selectedTag))
            : updated;
        });
        setPreview((prev) => {
          let next = prev;
          for (const [id, nextTags] of Object.entries(updatedMap)) {
            next = next && updatePreviewItem(next, id, { tags: nextTags });
          }
          return next;
        });
        mergeKnownTags([Object.values(updatedMap).flat()]);
      }
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(t('image.tagBatchUpdated', { count: items.length }));
    } catch (err: unknown) {
      toast.error(t('image.tagUpdateFailed', { error: extractErrorMessage(err) }));
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleRequestBatchMove = () => {
    if (incognito || !hasProjects || isBatchBusy) return;
    const diskTargets = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    if (diskTargets.length > 0) {
      setBatchMovingItems(diskTargets);
    }
  };

  const handleBatchMove = async (
    items: ImageGalleryItem[],
    targetProjectId: string | null,
    projectName: string,
  ) => {
    if (items.length === 0 || isBatchBusy) return;
    const sourceProjectId = projectId;
    setIsBatchBusy(true);
    const movedIds: string[] = [];
    let failedCount = 0;

    try {
      for (const item of items) {
        try {
          await invoke('image_gallery_move_item', {
            id: item.id,
            projectId: targetProjectId,
            fromProjectKey: projectKey(sourceProjectId),
          });
          movedIds.push(item.id);
        } catch {
          failedCount += 1;
        }
      }

      if (movedIds.length > 0) {
        const movedIdSet = new Set(movedIds);
        const movedKeySet = new Set(movedIds.map((id) => `disk-${id}`));
        if (galleryQueryRef.current.projectId === sourceProjectId) {
          setDiskItems((prev) => prev.filter((item) => !movedIdSet.has(item.id)));
        }
        setPreview((prev) => {
          let next = prev;
          for (const id of movedIds) {
            next = next && removeFromPreview(next, 'disk', id);
          }
          return next;
        });
        setSelectedKeys((prev) => prev.filter((key) => !movedKeySet.has(key)));
        bumpFolderRevision();
        useWorkspaceStore.getState().notifyContentChanged();
      }

      if (movedIds.length > 0 && failedCount === 0) {
        toast.success(t('image.batchMoved', { count: movedIds.length, name: projectName }));
      } else if (movedIds.length > 0) {
        toast.warning(
          t('image.batchMovePartial', {
            moved: movedIds.length,
            name: projectName,
            failed: failedCount,
          }),
        );
      } else {
        toast.error(t('image.batchMoveFailed', { count: failedCount }));
      }
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleRequestBatchCopy = () => {
    if (incognito || !hasProjects || isBatchBusy) return;
    const diskTargets = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    if (diskTargets.length > 0) {
      setBatchCopyingItems(diskTargets);
    }
  };

  const handleBatchCopy = async (
    items: ImageGalleryItem[],
    targetProjectId: string | null,
    projectName: string,
  ) => {
    if (items.length === 0 || isBatchBusy) return;
    setIsBatchBusy(true);
    let copiedCount = 0;
    let failedCount = 0;

    try {
      for (const item of items) {
        try {
          await invoke('image_gallery_copy_item', { id: item.id, projectId: targetProjectId });
          copiedCount += 1;
        } catch {
          failedCount += 1;
        }
      }

      if (copiedCount > 0) {
        bumpFolderRevision();
        useWorkspaceStore.getState().notifyContentChanged();
      }

      if (copiedCount > 0 && failedCount === 0) {
        toast.success(t('image.batchCopied', { count: copiedCount, name: projectName }));
      } else if (copiedCount > 0) {
        toast.warning(
          t('image.batchCopyPartial', {
            copied: copiedCount,
            name: projectName,
            failed: failedCount,
          }),
        );
      } else {
        toast.error(t('image.batchCopyFailed'));
      }
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleRequestBatchAddProjects = () => {
    if (incognito || !hasProjects || isBatchBusy) return;
    const diskTargets = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    if (diskTargets.length > 0) {
      setBatchAddingProjectsItems(diskTargets);
    }
  };

  const handleBatchAddProjects = async (
    items: ImageGalleryItem[],
    targetProjectIds: (string | null)[],
  ) => {
    if (items.length === 0 || targetProjectIds.length === 0 || isBatchBusy) return;
    setIsBatchBusy(true);
    try {
      await invoke<number>('image_gallery_add_items_to_projects', {
        ids: items.map((item) => item.id),
        projectIds: targetProjectIds,
      });
      await refreshGallery();
      useWorkspaceStore.getState().notifyContentChanged();
      toast.success(
        t('image.batchAddedToProjects', {
          count: items.length,
          projects: targetProjectIds.length,
        }),
      );
    } catch (err: unknown) {
      toast.error(t('image.batchAddProjectsFailed', { error: extractErrorMessage(err) }));
    } finally {
      setIsBatchBusy(false);
    }
  };

  const handleBatchDelete = async () => {
    if (selectedTargets.length === 0 || isBatchBusy) return;
    const diskToDelete = selectedTargets
      .filter((target): target is { kind: 'disk'; item: ImageGalleryItem } => target.kind === 'disk')
      .map((target) => target.item);
    const sessionToDelete = selectedTargets
      .filter(
        (target): target is { kind: 'session'; entry: GeneratedImageEntry } =>
          target.kind === 'session',
      )
      .map((target) => target.entry);
    const totalCount = diskToDelete.length + sessionToDelete.length;
    const sharedDisk = diskToDelete.filter((item) => isSharedAcrossProjects(item.projectIds));

    let unlinkSharedOnly = false;
    if (sharedDisk.length > 0) {
      const action = await choose<'cancel' | 'unlink' | 'delete'>({
        title: t('workspace.sharedDeleteTitle'),
        message: t('workspace.batchSharedDeleteMessage', { shared: sharedDisk.length }),
        choices: [
          { value: 'cancel', label: t('common.cancel') },
          { value: 'unlink', label: t('workspace.unlinkFromProject') },
          { value: 'delete', label: t('workspace.deletePermanently'), danger: true },
        ],
      });
      if (!action || action === 'cancel') return;
      unlinkSharedOnly = action === 'unlink';
    } else {
      const message =
        diskToDelete.length > 0 && sessionToDelete.length > 0
          ? t('image.batchDeleteMixedMessage', {
              total: totalCount,
              disk: diskToDelete.length,
              session: sessionToDelete.length,
            })
          : diskToDelete.length > 0
          ? t('image.batchDeleteDiskMessage', { count: diskToDelete.length })
          : t('image.batchDeleteSessionMessage', { count: sessionToDelete.length });

      if (
        !(await confirm({
          title: t('image.batchDeleteTitle'),
          message,
          confirmText: t('image.batchDeleteConfirm', { count: totalCount }),
          danger: true,
        }))
      ) {
        return;
      }
    }

    const sourceProjectId = projectId;
    setIsBatchBusy(true);
    const deletedDiskIds: string[] = [];
    let failedCount = 0;

    try {
      for (const item of diskToDelete) {
        try {
          if (unlinkSharedOnly && isSharedAcrossProjects(item.projectIds)) {
            await invoke('image_gallery_remove_item_from_project', {
              id: item.id,
              projectId: sourceProjectId,
            });
          } else {
            await invoke('image_gallery_delete_item', { id: item.id, deleteFile: true });
            invalidateGalleryThumbCache(item.id);
          }
          deletedDiskIds.push(item.id);
        } catch {
          failedCount += 1;
        }
      }

      const deletedSessionIds = sessionToDelete.map((entry) => entry.id);
      const removedKeySet = new Set([
        ...deletedDiskIds.map((id) => `disk-${id}`),
        ...deletedSessionIds.map((id) => `session-${id}`),
      ]);

      if (deletedSessionIds.length > 0) {
        const sessionIdSet = new Set(deletedSessionIds);
        setSessionEntries((prev) => prev.filter((entry) => !sessionIdSet.has(entry.id)));
      }
      if (deletedDiskIds.length > 0) {
        const diskIdSet = new Set(deletedDiskIds);
        if (galleryQueryRef.current.projectId === sourceProjectId) {
          setDiskItems((prev) => prev.filter((item) => !diskIdSet.has(item.id)));
        }
        bumpFolderRevision();
        useWorkspaceStore.getState().notifyContentChanged();
      }
      if (removedKeySet.size > 0) {
        setPreview((prev) => {
          let next = prev;
          for (const id of deletedDiskIds) {
            next = next && removeFromPreview(next, 'disk', id);
          }
          for (const id of deletedSessionIds) {
            next = next && removeFromPreview(next, 'session', id);
          }
          return next;
        });
        setSelectedKeys((prev) => prev.filter((key) => !removedKeySet.has(key)));
      }

      const deletedTotal = deletedDiskIds.length + deletedSessionIds.length;
      if (deletedTotal > 0 && failedCount === 0 && deletedTotal >= previewTargets.length) {
        setSelectionMode(false);
      }

      if (deletedTotal > 0 && failedCount === 0) {
        toast.success(t('image.batchDeleted', { count: deletedTotal }));
      } else if (deletedTotal > 0) {
        toast.warning(
          t('image.batchDeletePartial', { deleted: deletedTotal, failed: failedCount }),
        );
      } else {
        toast.error(t('image.batchDeleteFailed', { count: failedCount }));
      }
    } finally {
      setIsBatchBusy(false);
    }
  };

  /** 手動將無痕或暫存圖片保存到非無痕本機圖庫。 */
  const saveEntryToGallery = async (
    entry: GeneratedImageEntry,
    targetProjectId: string | null,
    projectName: string,
  ) => {
    if (entry.savedToGallery || savingEntryIdsRef.current.has(entry.id)) return;
    savingEntryIdsRef.current.add(entry.id);
    setSavingEntryIds(new Set(savingEntryIdsRef.current));
    try {
      const thumbB64 = await createJpegThumbnailBase64(entry.base64, 360, 0.82).catch(() => null);
      const metadata: ImageMetadataPayload = {
        prompt: entry.prompt,
        negativePrompt: entry.negativePrompt,
        modelName: entry.modelName,
        mode: entry.mode,
        size: entry.size,
        steps: entry.steps,
        seed: entry.seed,
        guidanceScale: entry.guidanceScale,
        strength: entry.strength,
        background: entry.background,
        loras: entry.loras ?? [],
        createdAt: entry.createdAt,
      };
      const targetFolderId =
        targetProjectId === projectId ? resolveCreationFolderId(selectedFolder, folders) : null;
      const saved = await invoke<ImageGalleryItem>('image_gallery_save_item', {
        req: {
          base64Data: entry.base64,
          thumbnailBase64: thumbB64,
          sourceRefThumb: entry.sourceRefThumb ?? null,
          metadata,
          elapsedMs: entry.elapsedMs,
          projectId: targetProjectId,
          folderId: targetFolderId,
          references: entry.references ?? [],
        },
      });
      bumpFolderRevision();
      useWorkspaceStore.getState().notifyContentChanged();
      if (incognito) {
        setSessionEntries((prev) =>
          prev.map((item) => (item.id === entry.id ? { ...item, savedToGallery: true } : item)),
        );
        setPreview((prev) =>
          prev && updatePreviewSessionEntry(prev, entry.id, { savedToGallery: true }),
        );
      } else {
        setSessionEntries((prev) => prev.filter((item) => item.id !== entry.id));
        if (targetProjectId === projectId) {
          mergeKnownModels([saved]);
          setPreview((prev) => {
            if (!prev) return prev;
            const replace = (tgt: PreviewGalleryTarget): PreviewGalleryTarget =>
              tgt.kind === 'session' && tgt.entry.id === entry.id
                ? { kind: 'disk', item: saved }
                : tgt;
            const [first, second] = prev.shown;
            return { ...prev, shown: second ? [replace(first), replace(second)] : [replace(first)] };
          });
        } else {
          closeInPreview('session', entry.id);
        }
        await refreshGallery();
      }
      toast.success(t('workspace.savedTo', { name: projectName }));
    } catch (err: unknown) {
      toast.error(t('workspace.saveToLibraryFailed', { error: extractErrorMessage(err) }));
    } finally {
      savingEntryIdsRef.current.delete(entry.id);
      setSavingEntryIds(new Set(savingEntryIdsRef.current));
    }
  };

  const handleRequestSaveEntry = (entry: GeneratedImageEntry) => {
    if (entry.savedToGallery || savingEntryIdsRef.current.has(entry.id)) return;
    if (hasProjects) {
      setSavingEntry(entry);
    } else {
      void saveEntryToGallery(entry, null, t('workspace.general'));
    }
  };

  /** 從外部匯入 PNG 檔案到開始匯入當下的專案圖庫（若有 Metadata 則一併還原）。 */
  const handleImportPngFiles = async (files: FileList | File[]) => {
    if (incognito || isImportingGalleryRef.current) return;
    const list = Array.from(files);
    if (list.length === 0) return;

    const targetProjectId = projectId;
    const targetFolderId = resolveCreationFolderId(selectedFolder, folders);
    isImportingGalleryRef.current = true;
    setIsImportingGallery(true);

    const importedItems: ImageGalleryItem[] = [];
    let withMetaCount = 0;
    let skippedNonPng = 0;
    let failedCount = 0;

    try {
      for (const file of list) {
        try {
          const b64 = await blobToBase64(file);
          if (isZipHeaderFromBase64(b64)) {
            const bundle = await invoke<ParsedImageBundle>('image_gallery_read_bundle', {
              base64Data: b64,
            });
            const thumbB64 = await createJpegThumbnailBase64(bundle.base64Data, 360, 0.82).catch(
              () => null,
            );
            const firstRef = bundle.references[0];
            const refThumbB64 = firstRef
              ? await createJpegThumbnailBase64(firstRef.dataUrl, 640, 0.85).catch(() => undefined)
              : undefined;
            const saved = await invoke<ImageGalleryItem>('image_gallery_save_item', {
              req: {
                base64Data: bundle.base64Data,
                thumbnailBase64: thumbB64,
                sourceRefThumb: refThumbB64 ? `data:image/jpeg;base64,${refThumbB64}` : null,
                metadata: bundle.metadata,
                elapsedMs: bundle.elapsedMs,
                projectId: targetProjectId,
                folderId: targetFolderId,
                references: bundle.references,
                tags: bundle.tags ?? [],
              },
            });
            importedItems.push(saved);
            withMetaCount += 1;
            continue;
          }
          const dims = parsePngDimensionsFromBase64(b64);
          if (!dims) {
            skippedNonPng += 1;
            continue;
          }
          const parsed = await invoke<ImageMetadataPayload | null>('image_read_png_metadata', {
            base64Data: b64,
          }).catch(() => null);
          const { metadata, hasMetadata } = buildImportedImageMetadata(parsed, {
            width: dims.width,
            height: dims.height,
            lastModified: file.lastModified || undefined,
          });
          const thumbB64 = await createJpegThumbnailBase64(b64, 360, 0.82).catch(() => null);
          const saved = await invoke<ImageGalleryItem>('image_gallery_save_item', {
            req: {
              base64Data: b64,
              thumbnailBase64: thumbB64,
              sourceRefThumb: null,
              metadata,
              elapsedMs: 0,
              projectId: targetProjectId,
              folderId: targetFolderId,
            },
          });
          importedItems.push(saved);
          if (hasMetadata) withMetaCount += 1;
        } catch {
          failedCount += 1;
        }
      }

      if (importedItems.length > 0) {
        if (galleryQueryRef.current.projectId === targetProjectId) {
          mergeKnownModels(importedItems);
          await refreshGallery();
        }
        bumpFolderRevision();
        useWorkspaceStore.getState().notifyContentChanged();
        if (withMetaCount === importedItems.length) {
          toast.success(t('image.importSuccessAllMeta', { count: importedItems.length }));
        } else if (withMetaCount === 0) {
          toast.success(t('image.importSuccessNoMeta', { count: importedItems.length }));
        } else {
          toast.success(
            t('image.importSuccessPartialMeta', {
              count: importedItems.length,
              withMeta: withMetaCount,
            }),
          );
        }
        if (skippedNonPng + failedCount > 0) {
          toast.warning(
            t('image.importSkippedWarning', {
              imported: importedItems.length,
              skipped: skippedNonPng + failedCount,
            }),
          );
        }
      } else if (failedCount > 0) {
        toast.error(
          t('image.importSkippedWarning', {
            imported: 0,
            skipped: skippedNonPng + failedCount,
          }),
        );
      } else if (skippedNonPng > 0) {
        toast.error(t('image.importOnlyPng'));
      }
    } finally {
      isImportingGalleryRef.current = false;
      setIsImportingGallery(false);
    }
  };

  const handleSaveTargetPng = async (
    target: PreviewGalleryTarget,
    options: { stripMetadata?: boolean } = {},
  ) => {
    const stripMetadata = options.stripMetadata ?? true;
    if (target.kind === 'disk') {
      try {
        const savedPath = await invoke<string | null>('image_gallery_export_png', {
          id: target.item.id,
          defaultFilename: target.item.fileName || `gufo-image-${target.item.id}.png`,
          base64Data: null,
          metadata: null,
          stripMetadata,
        });
        if (savedPath) {
          toast.success(
            stripMetadata ? `已匯出純圖片 PNG：${savedPath}` : `已匯出含參數的 PNG：${savedPath}`,
          );
        }
      } catch (err: unknown) {
        toast.error(`匯出 PNG 失敗：${extractErrorMessage(err)}`);
      }
      return;
    }

    const entry = target.entry;
    const stamp = new Date(entry.createdAt).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `gufo-image-${stamp}.png`;
    try {
      const savedPath = await invoke<string | null>('image_gallery_export_png', {
        id: null,
        defaultFilename: filename,
        base64Data: entry.base64,
        metadata: stripMetadata
          ? null
          : ({
              prompt: entry.prompt,
              negativePrompt: entry.negativePrompt,
              modelName: entry.modelName,
              mode: entry.mode,
              size: entry.size,
              steps: entry.steps,
              seed: entry.seed ?? null,
              guidanceScale: entry.guidanceScale,
              strength: entry.strength,
              background: entry.background,
              loras: entry.loras ?? [],
              createdAt: entry.createdAt,
            } satisfies ImageMetadataPayload),
        stripMetadata,
      });
      if (savedPath) {
        toast.success(
          stripMetadata ? `已匯出純圖片 PNG：${savedPath}` : `已匯出含參數的 PNG：${savedPath}`,
        );
      }
    } catch {
      const link = document.createElement('a');
      link.href = entry.dataUrl;
      link.download = filename;
      link.click();
    }
  };

  const handleUseTargetAsReference = async (target: PreviewGalleryTarget) => {
    if (references.length >= MAX_REFERENCE_IMAGES) {
      setErrorMsg(`參考圖已達上限 ${MAX_REFERENCE_IMAGES} 張，請先移除部分參考圖。`);
      return;
    }
    try {
      let dataUrl: string;
      let refName: string;
      if (target.kind === 'disk') {
        dataUrl = await invoke<string>('image_gallery_read_full', { id: target.item.id });
        refName = target.item.fileName || `generated-${references.length + 1}.png`;
      } else {
        dataUrl = target.entry.dataUrl;
        refName = `generated-${references.length + 1}.png`;
      }
      const blob = base64ToPngBlob(dataUrl);
      setReferences((prev) => [
        ...prev,
        {
          id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: refName,
          dataUrl,
          blob,
        },
      ]);
      showNotice(`已加入為第 #${references.length + 1} 張參考圖，輸入修改指令即可編輯圖片。`);
    } catch (err: unknown) {
      setErrorMsg(`加入參考圖失敗：${extractErrorMessage(err)}`);
    }
  };

  const handleSendTargetToCode = async (target: PreviewGalleryTarget) => {
    if (!onSendToCode) return;
    try {
      let dataUrl: string;
      let name: string;
      if (target.kind === 'disk') {
        dataUrl = await invoke<string>('image_gallery_read_full', { id: target.item.id });
        name = target.item.fileName || 'gallery-image.png';
      } else {
        dataUrl = target.entry.dataUrl;
        name = 'generated-image.png';
      }
      setPreview(null);
      onSendToCode({ url: dataUrl, name });
      toast.success(t('image.sentToCodeChat', { name }));
    } catch (err: unknown) {
      toast.error(t('image.sendToCodeFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleExportTargetBundle = async (target: PreviewGalleryTarget) => {
    try {
      let savedPath: string | null;
      if (target.kind === 'disk') {
        const baseName = (target.item.fileName || `gufo-image-${target.item.id}.png`).replace(
          /\.png$/i,
          '',
        );
        savedPath = await invoke<string | null>('image_gallery_export_bundle', {
          id: target.item.id,
          defaultFilename: `${baseName}.gufopkg`,
          base64Data: null,
          metadata: null,
          elapsedMs: null,
          references: null,
        });
      } else {
        const entry = target.entry;
        const stamp = new Date(entry.createdAt).toISOString().replace(/[:.]/g, '-').slice(0, 19);
        savedPath = await invoke<string | null>('image_gallery_export_bundle', {
          id: null,
          defaultFilename: `gufo-image-${stamp}.gufopkg`,
          base64Data: entry.base64,
          metadata: {
            prompt: entry.prompt,
            negativePrompt: entry.negativePrompt,
            modelName: entry.modelName,
            mode: entry.mode,
            size: entry.size,
            steps: entry.steps,
            seed: entry.seed ?? null,
            guidanceScale: entry.guidanceScale,
            strength: entry.strength,
            background: entry.background,
            loras: entry.loras ?? [],
            createdAt: entry.createdAt,
          } satisfies ImageMetadataPayload,
          elapsedMs: entry.elapsedMs,
          references: entry.references ?? [],
        });
      }
      if (savedPath) {
        toast.success(t('image.exportBundleDone', { path: savedPath }));
      }
    } catch (err: unknown) {
      toast.error(t('image.exportBundleFailed', { error: extractErrorMessage(err) }));
    }
  };

  const handleApplyTargetParams = async (target: PreviewGalleryTarget) => {
    if (target.kind === 'disk') {
      applyMetadataToForm(target.item);
    } else {
      applyMetadataToForm(target.entry);
    }

    let rawRefs: GalleryReferenceImage[] = [];
    if (target.kind === 'disk' && (target.item.referenceCount ?? 0) > 0) {
      try {
        rawRefs = await invoke<GalleryReferenceImage[]>('image_gallery_read_references', {
          id: target.item.id,
        });
      } catch (err: unknown) {
        toast.error(`讀取參考圖失敗：${extractErrorMessage(err)}`);
      }
    } else if (target.kind === 'session' && (target.entry.references?.length ?? 0) > 0) {
      rawRefs = target.entry.references!;
    }

    if (rawRefs.length > 0) {
      const restored: ReferenceImage[] = rawRefs.map((r, idx) => ({
        id: `ref-restored-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        name: r.name || `reference-${idx + 1}.png`,
        dataUrl: r.dataUrl,
        blob: dataUrlToBlob(r.dataUrl),
        // 遮罩原檔為不透明黑白 PNG，直接作為預覽疊層會蓋住原圖，僅還原 maskBlob
        maskBlob: r.maskDataUrl ? dataUrlToBlob(r.maskDataUrl) : undefined,
      }));
      setReferences(restored);
      showNotice(t('image.appliedWithRefs', { count: restored.length }));
    } else {
      showNotice('已套用此圖片的 Prompt、Seed 與生成參數。');
    }
  };

  const handleClearGallery = async () => {
    if (
      await confirm({
        title: '清空畫廊清單',
        message: incognito
          ? t('image.incognitoClear')
          : [
              hasProjects && t('image.clearScope'),
              '確定要清空畫廊索引與暫存圖片嗎？（本機輸出資料夾中的實體圖檔將保留，若需刪除單張檔案請點擊卡片垃圾桶圖示。）',
            ]
              .filter(Boolean)
              .join('\n'),
        confirmText: '清空畫廊',
        danger: true,
      })
    ) {
      if (!incognito) {
        try {
          await invoke<number>('image_gallery_clear', { projectId, deleteFiles: false });
        } catch {
          // 非 Tauri 環境略過
        }
        invalidateGalleryThumbCache();
      }
      const clearedIds = new Set(visibleEntries.map((entry) => entry.id));
      setDiskItems([]);
      setKnownTags([]);
      setSelectedTag('');
      setSessionEntries((prev) => prev.filter((entry) => !clearedIds.has(entry.id)));
      setPreview(null);
      setTaggingItem(null);
      setBatchTaggingItems(null);
      setSelectionMode(false);
      setSelectedKeys([]);
      setBatchMovingItems(null);
      setMovingToFolderItems(null);
      if (!incognito) bumpFolderRevision();
    }
  };

  const activeMaskRef = useMemo(
    () => (maskTargetRefId ? references.find((r) => r.id === maskTargetRefId) ?? null : null),
    [maskTargetRefId, references],
  );

  return (
    <div className="image-studio-container" onPaste={handlePaste}>
      <div className="image-studio-grid">
        {/* 左側：生圖與編輯參數面板（主體可捲動 + 底部固定生成列） */}
        <aside className="image-controls-panel">
          <div className="image-controls-body">
          <div className="image-panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Wand2 size={17} color="var(--text-sky)" style={{ flexShrink: 0 }} />
              <span
                style={{
                  fontWeight: 700,
                  fontSize: 14,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
                title={activeModelName || getImageFamilyLabel(activeFamily)}
              >
                {activeModelName || getImageFamilyLabel(activeFamily)}
              </span>
              {!primaryImageRunning && !sidecarRunning && savedImageProfiles.length > 0 && (
                <select
                  className="form-input"
                  aria-label="快速切換生圖模型設定檔"
                  style={{
                    fontSize: 12,
                    padding: '3px 6px',
                    minWidth: 0,
                    maxWidth: 200,
                  }}
                  value={configuredImageServer.active_profile_id || ''}
                  disabled={engine.isStarting || engine.status.state === 'starting'}
                  onChange={(e) => {
                    const picked = savedImageProfiles.find((p) => p.id === e.target.value);
                    if (!picked) return;
                    void handleSwitchImageProfile(picked);
                  }}
                >
                  <option value="">切換設定檔 ({savedImageProfiles.length})...</option>
                  {savedImageProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => pngInfoInputRef.current?.click()}
                disabled={isGenerating}
                title="選擇 PNG 檔案並讀取嵌入的生成參數 (PNG Info)"
              >
                <FileSearch size={12} />
                PNG
              </button>
              <span className={`image-mode-pill ${references.length > 0 ? 'edit' : 'gen'}`}>
                {references.length > 0 ? `編輯 (${references.length})` : '文生圖'}
              </span>
            </div>
            <input
              ref={pngInfoInputRef}
              type="file"
              accept="image/png,.png"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void handleReadPngInfoFile(file);
                  e.target.value = '';
                }
              }}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>正向提示詞</span>
              <div className="image-prompt-actions">
                <PromptHistoryButtons
                  canUndo={promptHistory.canUndo}
                  canRedo={promptHistory.canRedo}
                  disabled={isGenerating || refiningTarget === 'positive'}
                  onUndo={promptHistory.undo}
                  onRedo={promptHistory.redo}
                  undoLabel={t('promptHistory.undoPositive')}
                  redoLabel={t('promptHistory.redoPositive')}
                />
                <select
                  className="image-style-select"
                  aria-label="正向風格"
                  value=""
                  disabled={isGenerating}
                  title="選擇正向風格詞彙套用至提示詞"
                  onChange={(e) => {
                    const picked = IMAGE_STYLE_PRESETS.find((p) => p.id === e.target.value);
                    if (!picked) return;
                    const next = applyStylePreset(prompt, negativePrompt, picked);
                    commitPrompt(next.prompt);
                    commitNegativePrompt(next.negativePrompt);
                  }}
                >
                  <option value="">風格 ({IMAGE_STYLE_PRESETS.length})</option>
                  {IMAGE_STYLE_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                {llmReadyForAssist && (
                  <button
                    type="button"
                    className="btn-secondary-sm image-refine-btn"
                    aria-label="AI 潤飾正向提示詞"
                    disabled={refiningTarget !== null || isGenerating || !prompt.trim()}
                    onClick={() => void handleRefinePrompt('positive')}
                    title={`使用運行中的 ${status.served_model_name} 潤飾正向提示詞`}
                  >
                    <Sparkles size={11} />
                    <span>{refiningTarget === 'positive' ? '潤飾中…' : 'AI 潤飾'}</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              className="form-input image-prompt-textarea"
              rows={3}
              aria-label="正向提示詞"
              placeholder={
                references.length > 0
                  ? '描述如何編輯參考圖，例如：Place the object from the first image in the room from the second image'
                  : '描述想生成的畫面，例如：A red ceramic teapot on a wooden table, warm morning light'
              }
              value={prompt}
              disabled={isGenerating}
              onChange={(e) => promptHistory.update(e.target.value)}
              onKeyDown={(e) =>
                promptHistory.handleKeyDown(e, isGenerating || refiningTarget === 'positive')
              }
              onBlur={promptHistory.seal}
            />
          </div>

          <div className="form-group">
            <div className="form-label">
              <span>反向提示詞</span>
              <div className="image-prompt-actions">
                <PromptHistoryButtons
                  canUndo={negativePromptHistory.canUndo}
                  canRedo={negativePromptHistory.canRedo}
                  disabled={isGenerating || refiningTarget === 'negative'}
                  onUndo={negativePromptHistory.undo}
                  onRedo={negativePromptHistory.redo}
                  undoLabel={t('promptHistory.undoNegative')}
                  redoLabel={t('promptHistory.redoNegative')}
                />
                <select
                  className="image-style-select"
                  aria-label="反向風格"
                  value=""
                  disabled={isGenerating}
                  title="選擇反向風格詞彙套用至反向提示詞"
                  onChange={(e) => {
                    const picked = IMAGE_NEGATIVE_STYLE_PRESETS.find((p) => p.id === e.target.value);
                    if (!picked) return;
                    commitNegativePrompt(applyNegativeStylePreset(negativePrompt, picked));
                  }}
                >
                  <option value="">反向風格 ({IMAGE_NEGATIVE_STYLE_PRESETS.length})</option>
                  {IMAGE_NEGATIVE_STYLE_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                {llmReadyForAssist && (
                  <button
                    type="button"
                    className="btn-secondary-sm image-refine-btn"
                    aria-label="AI 潤飾反向提示詞"
                    disabled={
                      refiningTarget !== null ||
                      isGenerating ||
                      (!negativePrompt.trim() && !prompt.trim())
                    }
                    onClick={() => void handleRefinePrompt('negative')}
                    title={`使用運行中的 ${status.served_model_name} 潤飾或產生反向提示詞`}
                  >
                    <Sparkles size={11} />
                    <span>{refiningTarget === 'negative' ? '潤飾中…' : 'AI 潤飾'}</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              className="form-input image-neg-textarea"
              rows={2}
              aria-label="反向提示詞"
              placeholder="避開的元素，例如：blurry, low quality, watermark"
              value={negativePrompt}
              disabled={isGenerating}
              onChange={(e) => negativePromptHistory.update(e.target.value)}
              onKeyDown={(e) =>
                negativePromptHistory.handleKeyDown(e, isGenerating || refiningTarget === 'negative')
              }
              onBlur={negativePromptHistory.seal}
            />
            <div className="image-neg-cfg-row">
              <label htmlFor="image-cfg-input" className="image-neg-cfg-label">
                CFG (guidance_scale)
              </label>
              <input
                id="image-cfg-input"
                type="number"
                className="form-input image-cfg-input"
                aria-label="CFG (guidance_scale)"
                min={0}
                max={100}
                step={0.5}
                value={guidanceScale}
                disabled={isGenerating}
                onChange={(e) => {
                  const parsed = parseFloat(e.target.value);
                  setGuidanceScale(Number.isFinite(parsed) && parsed >= 0 ? parsed : 1);
                }}
              />
            </div>
            {guidanceScale > 1 ? (
              <div className="image-neg-cfg-hint is-active">
                已啟用真 CFG（反向提示詞生效；每步需計算兩次，耗時約為預設的 2 倍）。
              </div>
            ) : negativePrompt.trim().length > 0 ? (
              <div className="image-neg-cfg-hint is-warning">
                <span>目前 CFG = {guidanceScale}，反向提示詞不會生效（需 &gt; 1）。</span>
                <button
                  type="button"
                  className="chat-rag-link"
                  disabled={isGenerating}
                  onClick={() => setGuidanceScale(2)}
                >
                  設為 2.0
                </button>
              </div>
            ) : (
              <div className="image-neg-cfg-hint">
                反向提示詞需 CFG &gt; 1 才生效（預設 1 不啟用，生成較快）。
              </div>
            )}
          </div>

          {/* 參考圖拖放、遮罩塗抹與排序區 */}
          <div className="form-group">
            <div className="form-label">
              <span>參考圖片 (最多 {MAX_REFERENCE_IMAGES} 張)</span>
              {references.length > 0 && (
                <button
                  type="button"
                  className="chat-rag-link"
                  onClick={() => setReferences([])}
                  disabled={isGenerating}
                >
                  全部清除
                </button>
              )}
            </div>

            <div
              className={`image-ref-dropzone ${isDragOver ? 'drag-over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragOver(false);
                if (e.dataTransfer.files?.length) {
                  void addReferenceFiles(e.dataTransfer.files);
                }
              }}
            >
              {references.length === 0 ? (
                <button
                  type="button"
                  className="image-ref-empty-btn"
                  disabled={isGenerating}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Plus size={16} />
                  <span>拖放、貼上或點擊加入參考圖（進入 /v1/images/edits 多圖編輯模式）</span>
                </button>
              ) : (
                <div className="image-ref-list">
                  {references.map((refImg, idx) => (
                    <div key={refImg.id} className="image-ref-card">
                      <span className="image-ref-order">#{idx + 1}</span>
                      <img src={refImg.dataUrl} alt={refImg.name} />
                      {refImg.maskPreviewUrl && (
                        <img
                          src={refImg.maskPreviewUrl}
                          alt="Mask overlay"
                          className="image-ref-mask-overlay"
                          title="已套用區域重繪遮罩"
                        />
                      )}
                      {refImg.maskBlob && (
                        <button
                          type="button"
                          className="image-ref-mask-badge"
                          disabled={isGenerating}
                          title="點擊清除此遮罩"
                          onClick={() => clearReferenceMask(refImg.id)}
                        >
                          遮罩 ×
                        </button>
                      )}
                      <div className="image-ref-actions">
                        <button
                          type="button"
                          title="繪製 Inpainting 遮罩"
                          disabled={isGenerating}
                          onClick={() => setMaskTargetRefId(refImg.id)}
                        >
                          <Brush size={11} />
                        </button>
                        <button
                          type="button"
                          title="往前移"
                          disabled={isGenerating || idx === 0}
                          onClick={() => moveReference(idx, -1)}
                        >
                          <ArrowLeft size={11} />
                        </button>
                        <button
                          type="button"
                          title="往後移"
                          disabled={isGenerating || idx === references.length - 1}
                          onClick={() => moveReference(idx, 1)}
                        >
                          <ArrowRight size={11} />
                        </button>
                        <button
                          type="button"
                          title="移除"
                          disabled={isGenerating}
                          onClick={() => removeReference(refImg.id)}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    </div>
                  ))}
                  {references.length < MAX_REFERENCE_IMAGES && (
                    <button
                      type="button"
                      className="image-ref-add-card"
                      disabled={isGenerating}
                      onClick={() => fileInputRef.current?.click()}
                      title="新增參考圖"
                    >
                      <Plus size={18} />
                      <span>新增</span>
                    </button>
                  )}
                </div>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void addReferenceFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
            </div>
          </div>

          {/* 尺寸與核心參數 */}
          <div className="form-group">
            <div className="form-label">
              <span>輸出尺寸</span>
              <div className="image-size-header-actions">
                <button
                  type="button"
                  className="btn-secondary-sm image-size-swap-btn"
                  aria-label="互換寬高"
                  title="互換寬度與高度"
                  disabled={isGenerating || (!widthInput && !heightInput)}
                  onClick={() => {
                    const prevW = widthInput;
                    setWidthInput(heightInput);
                    setHeightInput(prevW);
                  }}
                >
                  <ArrowLeftRight size={12} />
                </button>
                {widthInput.trim() || heightInput.trim() ? (
                  <button
                    type="button"
                    className="chat-rag-link"
                    disabled={isGenerating}
                    onClick={() => {
                      setWidthInput('');
                      setHeightInput('');
                    }}
                  >
                    改為 auto
                  </button>
                ) : (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>auto</span>
                )}
              </div>
            </div>
            <div className="image-dim-stack">
              <DimensionSliderField
                axisLabel="寬"
                inputAriaLabel="輸出寬度"
                sliderAriaLabel="輸出寬度滑桿"
                value={widthInput}
                disabled={isGenerating}
                onInputChange={setWidthInput}
                onSliderChange={(snapped) => {
                  setWidthInput(String(snapped));
                  if (!heightInput.trim()) setHeightInput('1024');
                }}
              />
              <DimensionSliderField
                axisLabel="高"
                inputAriaLabel="輸出高度"
                sliderAriaLabel="輸出高度滑桿"
                value={heightInput}
                disabled={isGenerating}
                onInputChange={setHeightInput}
                onSliderChange={(snapped) => {
                  setHeightInput(String(snapped));
                  if (!widthInput.trim()) setWidthInput('1024');
                }}
              />
            </div>
            {sizeError && <div style={{ fontSize: 11.5, color: 'var(--text-rose)' }}>{sizeError}</div>}
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <div className="form-label">
                <span>步數</span>
              </div>
              {isTurbo ? (
                <input
                  type="text"
                  className="form-input"
                  value="8（固定）"
                  disabled
                  title="Qwen-Image-2.1-Turbo 僅支援 8 步，傳入其他值將回傳 HTTP 400"
                />
              ) : (
                <input
                  type="number"
                  className="form-input"
                  min={2}
                  max={100}
                  value={steps}
                  disabled={isGenerating}
                  onChange={(e) =>
                    setCustomSteps(Math.min(100, Math.max(2, parseInt(e.target.value || '40', 10))))
                  }
                />
              )}
            </div>

            <div className="form-group">
              <div className="form-label">
                <span>張數</span>
              </div>
              <input
                type="number"
                className="form-input"
                min={1}
                max={10}
                value={batchN}
                disabled={isGenerating}
                onChange={(e) =>
                  setBatchN(Math.min(10, Math.max(1, parseInt(e.target.value || '1', 10))))
                }
              />
            </div>
          </div>

          <div className="image-params-row">
            <div className="form-group">
              <div className="form-label">
                <span>背景</span>
              </div>
              <select
                className="form-input"
                value={background}
                disabled={isGenerating}
                onChange={(e) => setBackground(e.target.value as 'auto' | 'opaque' | 'transparent')}
              >
                <option value="auto">auto (自動)</option>
                <option value="opaque">opaque (不透明白底)</option>
                <option value="transparent">transparent (原生透明)</option>
              </select>
            </div>

            <div className="form-group">
              <div className="form-label">
                <span>種子</span>
              </div>
              <div className="image-seed-row">
                <input
                  type="text"
                  className="form-input"
                  placeholder="隨機"
                  value={seedInput}
                  disabled={isGenerating}
                  onChange={(e) => setSeedInput(e.target.value.replace(/[^\d]/g, ''))}
                />
                <button
                  type="button"
                  className="image-seed-icon-btn"
                  disabled={isGenerating}
                  title="隨機產生 Seed"
                  onClick={() => setSeedInput(String(generateRandomSeed()))}
                >
                  <Dices size={14} />
                </button>
                <button
                  type="button"
                  className={`image-seed-icon-btn ${seedLocked ? 'locked' : ''}`}
                  disabled={isGenerating}
                  title={seedLocked ? '已鎖定此 Seed（點擊解除）' : '鎖定目前 Seed'}
                  onClick={() => {
                    if (!seedLocked && !seedInput.trim()) {
                      setSeedInput(String(generateRandomSeed()));
                    }
                    setSeedLocked((prev) => !prev);
                  }}
                >
                  {seedLocked ? <Lock size={14} /> : <Unlock size={14} />}
                </button>
              </div>
            </div>
          </div>

          {/* 動態 LoRA 選擇器（僅於已註冊 LoRA 時顯示） */}
          {effectiveRegisteredLoras.length > 0 && (
            <div className="image-lora-box">
              <div className="form-label" style={{ marginBottom: 6 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Layers size={13} color="var(--text-sky)" />
                  <span>LoRA 適配器 ({effectiveRegisteredLoras.length})</span>
                </span>
                <select
                  className="chat-effort-select"
                  style={{ fontSize: 11.5, color: 'var(--text-sky)' }}
                  value={loraOverrideMode}
                  disabled={isGenerating}
                  onChange={(e) =>
                    setLoraOverrideMode(e.target.value as 'default' | 'custom' | 'none')
                  }
                >
                  <option value="default">沿用伺服器預設</option>
                  <option value="custom">自訂本輪 LoRA</option>
                  <option value="none">停用全部 LoRA</option>
                </select>
              </div>
              {loraOverrideMode === 'custom' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {effectiveLoraSelections.map((item) => (
                    <div key={item.name} className="image-lora-row">
                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          disabled={isGenerating}
                          onChange={(e) =>
                            setLoraSelections((prev) =>
                              prev.map((l) =>
                                l.name === item.name ? { ...l, enabled: e.target.checked } : l,
                              ),
                            )
                          }
                        />
                        <code>{item.name}</code>
                      </label>
                      <input
                        type="number"
                        className="form-input"
                        style={{ width: 72, padding: '3px 6px', fontSize: 12 }}
                        step={0.1}
                        min={-10}
                        max={10}
                        value={item.scale}
                        disabled={isGenerating || !item.enabled}
                        onChange={(e) =>
                          setLoraSelections((prev) =>
                            prev.map((l) =>
                              l.name === item.name
                                ? { ...l, scale: parseFloat(e.target.value) || 0 }
                                : l,
                            ),
                          )
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 進階參數折疊區 */}
          <div>
            <button
              type="button"
              className="model-advanced-toggle"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Sliders size={13} color="var(--text-secondary)" />
                <span>進階參數 (重繪強度 / Strength)</span>
              </span>
              {showAdvanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {showAdvanced && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="form-group">
                  <div className="form-label">
                    <span>重繪強度 (strength)</span>
                  </div>
                  <input
                    type="number"
                    className="form-input"
                    aria-label="重繪強度 (strength)"
                    min={0.01}
                    max={1}
                    step={0.05}
                    value={strength}
                    disabled={isGenerating}
                    onChange={(e) =>
                      setStrength(Math.min(1, Math.max(0.01, parseFloat(e.target.value) || 1)))
                    }
                  />
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    僅於圖生圖／編輯模式生效（1.0 為完全重繪，數值越低越保留原圖）。
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 多 Prompt 生成佇列 */}
          <ImageQueuePanel
            jobs={queueJobs}
            isQueueRunning={isQueueRunning}
            serverReady={canGenerateOrWake}
            canAddCurrent={Boolean(prompt.trim()) && !sizeError}
            onAddCurrentJob={handleAddCurrentJob}
            onAddBatchPrompts={handleAddBatchPrompts}
            onRemoveJob={(id) => updateQueueJobs((prev) => prev.filter((j) => j.id !== id))}
            onStartQueue={() => void handleStartQueue()}
            onStopQueue={handleStopQueue}
            onClearFinished={() =>
              updateQueueJobs((prev) => prev.filter((j) => j.status === 'pending' || j.status === 'running'))
            }
          />
          </div>

          <div className="image-controls-footer">
            {errorMsg && <div className="image-error-box">{errorMsg}</div>}
            {noticeMsg && <div className="image-notice-box">{noticeMsg}</div>}

            <div style={{ display: 'flex', gap: 8 }}>
              {isGenerating ? (
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ flex: 1 }}
                  onClick={handleCancel}
                >
                  <RotateCw size={14} />
                  <span>取消生成（已耗時 {elapsedSec}s）</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  disabled={!canGenerateOrWake || !prompt.trim() || !!sizeError || isQueueRunning}
                  onClick={() => void handleGenerate()}
                >
                  <Sparkles size={15} />
                  <span>
                    {references.length > 0 ? '開始編輯圖片' : '開始生成圖片'}
                    {isTurbo ? ' (8 步)' : ` (${steps} 步)`}
                  </span>
                </button>
              )}
            </div>
          </div>
        </aside>

        {/* 右側：本機圖庫 */}
        <ImageGalleryPanel
          incognito={incognito}
          diskItems={diskItems}
          sessionEntries={visibleEntries}
          gallerySettings={gallerySettings}
          availableModels={knownModels}
          availableTags={knownTags}
          searchQuery={gallerySearch}
          selectedModel={selectedModelFilter}
          selectedTag={selectedTag}
          folders={folders}
          folderCounts={folderCounts}
          selectedFolder={selectedFolder}
          includeSubfolders={includeSubfolders}
          onSelectFolder={setSelectedFolder}
          onIncludeSubfoldersChange={setIncludeSubfolders}
          onCreateFolder={(parentId) => setFolderModalState({ mode: 'create', parentId })}
          onEditFolder={(folder) => setFolderModalState({ mode: 'edit', folder })}
          onDeleteFolder={(folder) => void handleDeleteFolder(folder)}
          onMoveFolder={(folderId, parentId) => void handleMoveFolder(folderId, parentId)}
          onMoveItemToFolder={(item) => setMovingToFolderItems([item])}
          onMoveImageIdsToFolder={(ids, folderId) => void handleMoveImagesToFolder(ids, folderId)}
          onBatchMoveToFolder={handleRequestBatchMoveToFolder}
          isLoadingGallery={isLoadingGallery}
          isImportingGallery={isImportingGallery}
          isGenerating={isGenerating}
          isWaitingForEngine={isRecovering}
          modelLabel={activeModelName || getImageFamilyLabel(activeFamily)}
          referencesCount={references.length}
          elapsedSec={elapsedSec}
          effectiveSize={effectiveSize}
          isTurbo={isTurbo}
          steps={steps}
          guidanceScale={guidanceScale}
          onSearchQueryChange={setGallerySearch}
          onSelectedModelChange={setSelectedModelFilter}
          onSelectedTagChange={setSelectedTag}
          onChooseOutputDir={() => void handleChooseOutputDir()}
          onToggleAutoSave={(enabled) => void handleToggleAutoSave(enabled)}
          onEditItemTags={incognito ? undefined : setTaggingItem}
          onManageItemProjects={hasProjects && !incognito ? setManagingProjectsItem : undefined}
          onDeleteDiskItem={(item) => void handleDeleteDiskItem(item)}
          onRemoveSessionItem={handleRemoveSessionItem}
          onOpenPreview={(target) => setPreview(openPreview(target))}
          onClearGallery={() => void handleClearGallery()}
          onSaveTargetPng={(target) => void handleSaveTargetPng(target)}
          onSaveEntryToGallery={handleRequestSaveEntry}
          savingEntryIds={savingEntryIds}
          onImportPngFiles={incognito ? undefined : (files) => void handleImportPngFiles(files)}
          onUseTargetAsReference={(target) => void handleUseTargetAsReference(target)}
          onApplyTargetParams={(target) => void handleApplyTargetParams(target)}
          onSendTargetToCode={
            onSendToCode ? (target) => void handleSendTargetToCode(target) : undefined
          }
          selectionMode={selectionMode}
          selectedKeys={activeSelectedKeys}
          hasProjects={hasProjects}
          isBatchBusy={isBatchBusy}
          onToggleSelectionMode={handleToggleSelectionMode}
          onToggleSelectTarget={handleToggleSelectTarget}
          onSelectAll={handleSelectAll}
          onClearSelection={handleClearSelection}
          onBatchCompare={handleBatchCompare}
          onBatchMove={handleRequestBatchMove}
          onBatchCopy={handleRequestBatchCopy}
          onBatchAddProjects={handleRequestBatchAddProjects}
          onBatchEditTags={incognito ? undefined : handleRequestBatchTags}
          onBatchDelete={() => void handleBatchDelete()}
        />
      </div>

      {/* Inpainting 區域遮罩畫布 Modal */}
      {activeMaskRef && (
        <MaskCanvasModal
          imageUrl={activeMaskRef.dataUrl}
          imageName={activeMaskRef.name}
          onApply={(maskBlob, overlayPreviewUrl) => {
            setReferences((prev) =>
              prev.map((r) =>
                r.id === activeMaskRef.id
                  ? { ...r, maskBlob, maskPreviewUrl: overlayPreviewUrl }
                  : r,
              ),
            );
            setMaskTargetRefId(null);
            showNotice(`已為參考圖「${activeMaskRef.name}」套用區域遮罩，生成時將以 mask 送出。`);
          }}
          onClose={() => setMaskTargetRefId(null)}
        />
      )}

      {/* 圖片檢視：前後切換、縮放，以及並排或重疊比較 */}
      {preview && (
        <ImagePreviewModal
          preview={preview}
          targets={previewTargets}
          keyboardEnabled={
            isTabShown &&
            isScopeShown &&
            !movingItem &&
            !copyingItem &&
            !managingProjectsItem &&
            !savingEntry &&
            !batchMovingItems &&
            !batchCopyingItems &&
            !batchAddingProjectsItems &&
            !taggingItem &&
            !batchTaggingItems &&
            !folderModalState &&
            !movingToFolderItems
          }
          onChange={setPreview}
          onClose={() => setPreview(null)}
          onSavePng={(target, options) => void handleSaveTargetPng(target, options)}
          onExportBundle={(target) => void handleExportTargetBundle(target)}
          onSaveToGallery={handleRequestSaveEntry}
          savingEntryIds={savingEntryIds}
          onUseAsReference={(target) => void handleUseTargetAsReference(target)}
          onApplyParams={(target) => void handleApplyTargetParams(target)}
          onSendToCode={
            onSendToCode ? (target) => void handleSendTargetToCode(target) : undefined
          }
          onEditTags={incognito ? undefined : setTaggingItem}
          onMoveToFolder={incognito ? undefined : (item) => setMovingToFolderItems([item])}
          onMoveToProject={hasProjects ? setMovingItem : undefined}
          onCopyToProject={hasProjects && !incognito ? setCopyingItem : undefined}
          onManageProjects={hasProjects && !incognito ? setManagingProjectsItem : undefined}
        />
      )}

      {movingItem && (
        <MoveToProjectModal
          itemName={movingItem.fileName}
          currentProjectId={projectId}
          onMove={(id, name) => void handleMoveItem(movingItem, id, name)}
          onClose={() => setMovingItem(null)}
        />
      )}

      {copyingItem && (
        <MoveToProjectModal
          mode="copy"
          itemName={copyingItem.fileName}
          currentProjectId={projectId}
          onMove={(id, name) => void handleCopyItem(copyingItem, id, name)}
          onClose={() => setCopyingItem(null)}
        />
      )}

      {managingProjectsItem && (
        <ProjectMembersModal
          itemName={managingProjectsItem.fileName}
          currentProjectId={projectId}
          initialProjectIds={managingProjectsItem.projectIds}
          onConfirm={(ids) => void handleSetItemProjects(managingProjectsItem, ids)}
          onClose={() => setManagingProjectsItem(null)}
        />
      )}

      {savingEntry && (
        <MoveToProjectModal
          itemName={savingEntry.prompt}
          currentProjectId={projectId}
          includeCurrent
          title={t('workspace.saveToLibraryTitle')}
          onMove={(id, name) => void saveEntryToGallery(savingEntry, id, name)}
          onClose={() => setSavingEntry(null)}
        />
      )}

      {batchMovingItems && (
        <MoveToProjectModal
          itemName={t('image.batchMoveItemName', { count: batchMovingItems.length })}
          currentProjectId={projectId}
          onMove={(id, name) => void handleBatchMove(batchMovingItems, id, name)}
          onClose={() => setBatchMovingItems(null)}
        />
      )}

      {batchCopyingItems && (
        <MoveToProjectModal
          mode="copy"
          itemName={t('image.batchCopyItemName', { count: batchCopyingItems.length })}
          currentProjectId={projectId}
          onMove={(id, name) => void handleBatchCopy(batchCopyingItems, id, name)}
          onClose={() => setBatchCopyingItems(null)}
        />
      )}

      {batchAddingProjectsItems && (
        <ProjectMembersModal
          mode="batchAdd"
          itemName={t('image.batchAddProjectsItemName', {
            count: batchAddingProjectsItems.length,
          })}
          currentProjectId={projectId}
          onConfirm={(ids) => void handleBatchAddProjects(batchAddingProjectsItems, ids)}
          onClose={() => setBatchAddingProjectsItems(null)}
        />
      )}

      {taggingItem && (
        <ImageTagModal
          mode="single"
          itemName={taggingItem.prompt || taggingItem.fileName}
          initialTags={taggingItem.tags ?? []}
          availableTags={knownTags}
          onSave={(tags) => handleSaveItemTags(taggingItem, tags)}
          onClose={() => setTaggingItem(null)}
        />
      )}

      {batchTaggingItems && (
        <ImageTagModal
          mode="batch"
          itemCount={batchTaggingItems.length}
          existingTags={collectKnownTags(batchTaggingItems)}
          availableTags={knownTags}
          onApply={(addTags, removeTags) =>
            handleBatchUpdateTags(batchTaggingItems, addTags, removeTags)
          }
          onClose={() => setBatchTaggingItems(null)}
        />
      )}

      {folderModalState && (
        <ImageFolderModal
          projectId={projectId}
          folders={folders}
          editingFolder={folderModalState.mode === 'edit' ? folderModalState.folder : null}
          defaultParentId={folderModalState.mode === 'create' ? folderModalState.parentId : null}
          onClose={() => setFolderModalState(null)}
          onSaved={() => {
            bumpFolderRevision();
            useWorkspaceStore.getState().notifyContentChanged();
          }}
        />
      )}

      {movingToFolderItems && (
        <ImageMoveToFolderModal
          projectId={projectId}
          itemCount={movingToFolderItems.length}
          itemName={
            movingToFolderItems.length === 1
              ? movingToFolderItems[0].prompt || movingToFolderItems[0].fileName
              : undefined
          }
          initialFolderId={
            movingToFolderItems.length === 1 ? movingToFolderItems[0].folderId ?? null : null
          }
          folders={folders}
          onFoldersChanged={() => bumpFolderRevision()}
          onConfirm={(targetFolderId, label) =>
            handleMoveImagesToFolder(
              movingToFolderItems.map((item) => item.id),
              targetFolderId,
              label,
            )
          }
          onClose={() => setMovingToFolderItems(null)}
        />
      )}
    </div>
  );
};
