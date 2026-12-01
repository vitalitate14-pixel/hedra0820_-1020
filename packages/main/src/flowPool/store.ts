import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FlowAccountBatchPreset,
  FlowAccountPoolConfig,
  FlowAccountRecord,
  FlowPoolSettings,
  FlowRow,
  FlowTaskTab,
  FlowWorkbenchKind,
} from './types';

export const ALL_WORKBENCH_KINDS: FlowWorkbenchKind[] = [
  'video',
  'image',
  'gpt_image',
  'dola_video',
  'rh_video',
];

export function cloneAccountPoolConfig(src?: Partial<FlowAccountPoolConfig> | null): FlowAccountPoolConfig {
  const rawBatches: FlowAccountBatchPreset[] =
    Array.isArray(src?.accountBatches) && src!.accountBatches!.length > 0
      ? src!.accountBatches!.map((b, idx) => ({
          id: String(b?.id || `batch_${idx + 1}`),
          name: String(b?.name || `第${idx + 1}批账号`),
          groups: Array.isArray(b?.groups) ? b.groups.map(String) : [],
          accountIds: Array.isArray(b?.accountIds)
            ? b.accountIds.map(Number).filter((n) => Number.isFinite(n) && n > 0)
            : [],
        }))
      : [
          {
            id: 'batch_1',
            name: '第一批账号',
            groups: Array.isArray(src?.enabledGroups) ? src!.enabledGroups!.map(String) : [],
            accountIds: Array.isArray(src?.accountIds)
              ? src!.accountIds!.map(Number).filter((n) => Number.isFinite(n) && n > 0)
              : [],
          },
          { id: 'batch_2', name: '第二批账号', groups: [], accountIds: [] },
        ];
  const activeBatchId =
    src?.activeBatchId && rawBatches.some((b) => b.id === src.activeBatchId)
      ? String(src.activeBatchId)
      : rawBatches[0].id;
  const activeBatch = rawBatches.find((b) => b.id === activeBatchId) || rawBatches[0];
  return {
    enabledGroups: Array.isArray(src?.enabledGroups)
      ? src!.enabledGroups!.map(String)
      : [...(activeBatch.groups || [])],
    excludedGroups: Array.isArray(src?.excludedGroups) ? src!.excludedGroups!.map(String) : [],
    accountBatches: rawBatches,
    activeBatchId,
    accountIds: Array.isArray(src?.accountIds)
      ? src!.accountIds!.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [...(activeBatch.accountIds || [])],
    lastLaunchedAccountId: Number(src?.lastLaunchedAccountId) || 0,
  };
}

/**
 * Flow 批量的持久化存储（userData/flow-pool/state.json）。
 * 与 Hedra 原有的账号数据库、分组网址、lowdb 设置完全分开，互不影响。
 */

export const DEFAULT_FLOW_POOL_SETTINGS: FlowPoolSettings = {
  materialDir: '',
  outputDir: '',
  outputBatchMode: 'date_batch',
  currentBatchSubdir: '',
  clearBeforeBatch: true,
  previewRate: 3,
  previewSize: 'large',
  previewSound: true,
  maxPerAccount: 4,
  showSwitcher: false,
  model: 'omni_1_1_flash',
  aspectRatio: '9:16',
  duration: 8,
  mode: 'VIDEO_REFERENCES',
  resolution: '720p',
  interval: 5,
  costPerTask: 12,
  maxPerChunk: 4,
  fallbackChunk: 4,
  batchSize: 4,
  maxConcurrent: 10,
  batchIntervalSec: 30,
  maxRetries: 3,
  enterFlowTimeoutSec: 90,
  autoCloseInvalidAccount: true,
  stuckMinutes: 15,
  alertThreshold: 5,
  exhaustedCooldownHours: 24,
  forceUseAccounts: false,
  newProjectEvery: 0,
  autoFlipOnReject: false,
  autoCreateFirstProject: false,
  autoDismissPopups: false,
  backgroundLaunch: false,
  enabledGroups: [],
  excludedGroups: [],
  accountBatches: [
    { id: 'batch_1', name: '第一批账号', groups: [], accountIds: [] },
    { id: 'batch_2', name: '第二批账号', groups: [], accountIds: [] },
  ],
  activeBatchId: 'batch_1',
  dedupeAccountBatches: false,
  startOrderMode: 'continue',
  generateRounds: 1,
  multiRoundMode: 'by_round',
  lastLaunchedAccountId: 0,
  workbenchKind: 'video',
  imageModel: 'nano_banana_2_1',
  imageThinkingLevel: 'low',
  imageAspectRatio: '9:16',
  imageCount: 1,
  imageDownloadRes: '2K',
  imageFallback1k: false,
  imagePerAccountConcurrency: 2,
  imageSubmitDelaySec: 20,
  imageMaxPerAccount: 0,
  imageRoundBatchSize: 100,
  imageMaxConcurrent: 4,
  imageBatchSize: 4,
  imageBrowserEngine: 'chrome',
  imageUploadCompressMode: 'original',
  gptPerChat: 15,
  gptActionPauseSec: 2,
  gptPreSendDelaySec: 5,
  gptTaskIntervalSec: 5,
  gptMaxMessageChars: 8500,
  gptNudgeTextOnly: true,
  gptUseLibraryFirst: true,
  gptCollageMode: 'smart',
  gptWebSearch: false,
  gptSearchHint: '',
  gptAspectRatio: 'auto',
  gptMaxPerAccount: 0,
  dolaModel: 'Seedance 2.0 Fast',
  dolaDuration: 5,
  dolaAspectRatio: '9:16',
  dolaMaxPerAccount: 0,
  dolaSubmitDelaySec: 3,
  rhModule: 'multi',
  rhDuration: 10,
  rhResolutionMp: 1.5,
  rhAspectRatio: '9:16',
  rhPlus: false,
  rhMaxPerAccount: 0,
  rhDefaultAudioPath: '',
  accountIds: [],
};

export interface FlowPoolPersisted {
  settings: FlowPoolSettings;
  rows: FlowRow[];
  taskTabs?: FlowTaskTab[];
  activeTaskTabId?: string;
  linkedMediaRoots?: string[];
  mediaReviewStatuses?: Record<string, 'pass' | 'usable' | 'reject' | null>;
  accountRecords: Record<number, FlowAccountRecord>;
  /** 默认值版本：升级默认值时把老用户的旧默认一起改掉 */
  defaultsVersion?: number;
}

const DEFAULTS_VERSION = 7;

export function getFlowPoolDir() {
  const dir = join(app.getPath('userData'), 'flow-pool');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function stateFile() {
  return join(getFlowPoolDir(), 'state.json');
}

export function loadFlowPoolState(): FlowPoolPersisted {
  const empty: FlowPoolPersisted = { settings: { ...DEFAULT_FLOW_POOL_SETTINGS }, rows: [], accountRecords: {}, defaultsVersion: DEFAULTS_VERSION };
  try {
    const file = stateFile();
    if (!existsSync(file)) return empty;
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const settings: FlowPoolSettings = { ...DEFAULT_FLOW_POOL_SETTINGS, ...(raw?.settings || {}) };
    if ((raw?.defaultsVersion || 0) < 2) {
      // v2：默认改为「素材模式」、每个浏览器每批最多 4 条
      settings.mode = 'VIDEO_REFERENCES';
      settings.maxPerChunk = 4;
    }
    if ((raw?.defaultsVersion || 0) < 3) {
      // v3：读不到积分时也按 4 条
      settings.fallbackChunk = 4;
    }
    if ((raw?.defaultsVersion || 0) < 4 || (settings.maxRetries || 0) < 3) {
      // v4：生成失败最低重试 3 次
      settings.maxRetries = Math.max(3, Number(settings.maxRetries) || 3);
    }
    if ((raw?.defaultsVersion || 0) < 5) {
      // v5：新建项目间隔默认改为 0（关闭自动新建项目）
      settings.newProjectEvery = 0;
    }
    if ((raw?.defaultsVersion || 0) < 6) {
      // v6：默认不自动弹出 Mini 浏览器悬浮窗，改为手动打开/关闭
      settings.showSwitcher = false;
    }
    if ((raw?.defaultsVersion || 0) < 7) {
      // v7：打开浏览器无法进入 Flow 主界面（验证账号/未注册/卡首页）时支持直接识别关闭 + 超时自动关闭释放名额
      if (raw?.settings?.enterFlowTimeoutSec === undefined) settings.enterFlowTimeoutSec = 90;
      if (raw?.settings?.autoCloseInvalidAccount === undefined) settings.autoCloseInvalidAccount = true;
    }
    settings.enterFlowTimeoutSec =
      settings.enterFlowTimeoutSec == null || isNaN(Number(settings.enterFlowTimeoutSec))
        ? 90
        : Math.max(0, Math.min(3600, Math.floor(Number(settings.enterFlowTimeoutSec))));
    settings.autoCloseInvalidAccount = settings.autoCloseInvalidAccount !== false;
    settings.generateRounds = Math.max(1, Math.min(10, Math.floor(Number(settings.generateRounds) || 1)));
    settings.multiRoundMode = settings.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round';
    const normKind = (k: any): FlowPoolSettings['workbenchKind'] =>
      k === 'image' || k === 'gpt_image' || k === 'dola_video' || k === 'rh_video' ? k : 'video';
    settings.workbenchKind = normKind(settings.workbenchKind);
    settings.imageModel =
      settings.imageModel === 'nano_banana_pro' || settings.imageModel === 'nano_banana_2_lite'
        ? settings.imageModel
        : 'nano_banana_2_1';
    settings.imageThinkingLevel =
      settings.imageThinkingLevel === 'medium' || settings.imageThinkingLevel === 'high'
        ? settings.imageThinkingLevel
        : 'low';
    settings.imageAspectRatio =
      settings.imageAspectRatio === '16:9' ||
      settings.imageAspectRatio === '1:1' ||
      settings.imageAspectRatio === '3:4' ||
      settings.imageAspectRatio === '4:3'
        ? settings.imageAspectRatio
        : '9:16';
    const rawImgCount = Math.floor(Number(settings.imageCount) || 1);
    settings.imageCount = (rawImgCount >= 1 && rawImgCount <= 4 ? rawImgCount : 1) as 1 | 2 | 3 | 4;
    settings.imageDownloadRes =
      settings.imageDownloadRes === '1K' || settings.imageDownloadRes === '4K'
        ? settings.imageDownloadRes
        : '2K';
    settings.imageFallback1k = Boolean(settings.imageFallback1k ?? false);
    settings.imagePerAccountConcurrency = Math.max(1, Math.min(6, Math.floor(Number(settings.imagePerAccountConcurrency) || 2)));
    settings.imageSubmitDelaySec = Math.max(0, Math.min(120, Math.floor(Number(settings.imageSubmitDelaySec ?? 20) || 0)));
    settings.imageMaxPerAccount = Math.max(0, Math.min(500, Math.floor(Number(settings.imageMaxPerAccount ?? 0) || 0)));
    settings.imageBrowserEngine = settings.imageBrowserEngine === 'firefox' ? 'firefox' : 'chrome';
    settings.imageUploadCompressMode =
      settings.imageUploadCompressMode === 'auto_on_slow' || settings.imageUploadCompressMode === 'always_jpg'
        ? settings.imageUploadCompressMode
        : 'original';

    // GPT 生图设置规范化
    settings.gptPerChat = Math.max(1, Math.min(50, Math.floor(Number(settings.gptPerChat ?? 15) || 15)));
    settings.gptActionPauseSec = Math.max(0, Math.min(10, Number(settings.gptActionPauseSec ?? 2) || 0));
    settings.gptPreSendDelaySec = Math.max(0, Math.min(60, Math.floor(Number(settings.gptPreSendDelaySec ?? 5) || 0)));
    settings.gptTaskIntervalSec = Math.max(0, Math.min(120, Math.floor(Number(settings.gptTaskIntervalSec ?? 5) || 0)));
    settings.gptMaxMessageChars = Math.max(0, Math.min(20000, Math.floor(Number(settings.gptMaxMessageChars ?? 8500) || 0)));
    settings.gptNudgeTextOnly = settings.gptNudgeTextOnly !== false;
    settings.gptUseLibraryFirst = settings.gptUseLibraryFirst !== false;
    settings.gptCollageMode = settings.gptCollageMode === 'on' || settings.gptCollageMode === 'off' ? settings.gptCollageMode : 'smart';
    settings.gptWebSearch = Boolean(settings.gptWebSearch ?? false);
    settings.gptSearchHint = typeof settings.gptSearchHint === 'string' ? settings.gptSearchHint : '';
    settings.gptAspectRatio =
      settings.gptAspectRatio === '2:3' ||
      settings.gptAspectRatio === '1:1' ||
      settings.gptAspectRatio === '3:2' ||
      settings.gptAspectRatio === '9:16' ||
      settings.gptAspectRatio === '16:9'
        ? settings.gptAspectRatio
        : 'auto';
    settings.gptMaxPerAccount = Math.max(0, Math.min(500, Math.floor(Number(settings.gptMaxPerAccount ?? 0) || 0)));

    // Dola 生视频设置规范化
    settings.dolaModel = settings.dolaModel === 'Seedance 2.5' ? 'Seedance 2.5' : 'Seedance 2.0 Fast';
    const dolaMaxDur = settings.dolaModel === 'Seedance 2.5' ? 30 : 10;
    settings.dolaDuration = Math.max(4, Math.min(dolaMaxDur, Math.floor(Number(settings.dolaDuration ?? 5) || 5)));
    settings.dolaAspectRatio =
      settings.dolaAspectRatio === '16:9' ||
      settings.dolaAspectRatio === '1:1' ||
      settings.dolaAspectRatio === '4:3' ||
      settings.dolaAspectRatio === '3:4' ||
      settings.dolaAspectRatio === '21:9' ||
      settings.dolaAspectRatio === 'auto'
        ? settings.dolaAspectRatio
        : '9:16';
    settings.dolaMaxPerAccount = Math.max(0, Math.min(200, Math.floor(Number(settings.dolaMaxPerAccount ?? 0) || 0)));
    settings.dolaSubmitDelaySec = Math.max(0, Math.min(60, Math.floor(Number(settings.dolaSubmitDelaySec ?? 3) || 0)));

    // RunningHub 生视频设置规范化
    settings.rhModule = settings.rhModule === 'mv' || settings.rhModule === 'inf' ? settings.rhModule : 'multi';
    settings.rhDuration = Math.max(1, Math.min(30, Math.floor(Number(settings.rhDuration ?? 10) || 10)));
    settings.rhResolutionMp = Math.max(0.6, Math.min(2.0, Number(Number(settings.rhResolutionMp ?? 1.5).toFixed(1)) || 1.5));
    settings.rhAspectRatio =
      settings.rhAspectRatio === '16:9' ||
      settings.rhAspectRatio === '1:1' ||
      settings.rhAspectRatio === '3:4' ||
      settings.rhAspectRatio === '4:3'
        ? settings.rhAspectRatio
        : '9:16';
    settings.rhPlus = Boolean(settings.rhPlus ?? false);
    settings.rhMaxPerAccount = Math.max(0, Math.min(200, Math.floor(Number(settings.rhMaxPerAccount ?? 0) || 0)));
    settings.rhDefaultAudioPath = typeof settings.rhDefaultAudioPath === 'string' ? settings.rhDefaultAudioPath : '';
    // 自动迁移老的 enabledGroups 到「第一批账号」，并默认准备好「第二批账号」
    if (!Array.isArray(raw?.settings?.accountBatches) || raw.settings.accountBatches.length === 0) {
      const initGroups = Array.isArray(settings.enabledGroups) ? [...settings.enabledGroups] : [];
      const initIds = Array.isArray(settings.accountIds) ? [...settings.accountIds] : [];
      settings.accountBatches = [
        { id: 'batch_1', name: '第一批账号', groups: initGroups, accountIds: initIds },
        { id: 'batch_2', name: '第二批账号', groups: [], accountIds: [] },
      ];
      settings.activeBatchId = 'batch_1';
    } else if (!settings.activeBatchId || !settings.accountBatches?.some((b) => b.id === settings.activeBatchId)) {
      settings.activeBatchId = settings.accountBatches![0].id;
    }

    // 按工具模式（video / image / gpt_image / dola_video / rh_video）独立持久化账号池，老配置无损迁移
    const legacyBasePool = cloneAccountPoolConfig({
      enabledGroups: settings.enabledGroups,
      excludedGroups: settings.excludedGroups,
      accountBatches: settings.accountBatches,
      activeBatchId: settings.activeBatchId,
      accountIds: settings.accountIds,
      lastLaunchedAccountId: settings.lastLaunchedAccountId,
    });
    const rawPoolsByKind =
      raw?.settings?.accountPoolsByKind && typeof raw.settings.accountPoolsByKind === 'object'
        ? raw.settings.accountPoolsByKind
        : {};
    const poolsByKind: Partial<Record<FlowWorkbenchKind, FlowAccountPoolConfig>> = {};
    for (const k of ALL_WORKBENCH_KINDS) {
      poolsByKind[k] = rawPoolsByKind[k]
        ? cloneAccountPoolConfig(rawPoolsByKind[k])
        : cloneAccountPoolConfig(legacyBasePool);
    }
    settings.accountPoolsByKind = poolsByKind;
    const activePool = poolsByKind[settings.workbenchKind || 'video'] || legacyBasePool;
    settings.enabledGroups = [...activePool.enabledGroups];
    settings.excludedGroups = [...activePool.excludedGroups];
    settings.accountBatches = cloneAccountPoolConfig(activePool).accountBatches;
    settings.activeBatchId = activePool.activeBatchId;
    settings.accountIds = [...activePool.accountIds];
    settings.lastLaunchedAccountId = activePool.lastLaunchedAccountId || 0;
    const initialRows: FlowRow[] = Array.isArray(raw?.rows) ? raw.rows : [];
    let taskTabs: FlowTaskTab[] = Array.isArray(raw?.taskTabs) && raw.taskTabs.length > 0
      ? raw.taskTabs.map((t: any, idx: number) => ({
          id: String(t?.id || `task_tab_${idx + 1}`),
          name: String(t?.name || `任务 ${idx + 1}`),
          kind: normKind(t?.kind),
          rows: Array.isArray(t?.rows) ? t.rows : [],
          materialDir: typeof t?.materialDir === 'string' ? t.materialDir : settings.materialDir,
          currentBatchSubdir: typeof t?.currentBatchSubdir === 'string' ? t.currentBatchSubdir : '',
          fixedOutputDir: typeof t?.fixedOutputDir === 'string' ? t.fixedOutputDir : undefined,
          mediaRoots: Array.isArray(t?.mediaRoots) ? t.mediaRoots : undefined,
          running: false,
          paused: false,
          activeTargetRowIds: null,
          createdAt: Number(t?.createdAt) || Date.now(),
        }))
      : [
          {
            id: 'task_tab_1',
            name: '任务 1',
            rows: initialRows,
            materialDir: settings.materialDir || '',
            currentBatchSubdir: settings.currentBatchSubdir || '',
            running: false,
            paused: false,
            activeTargetRowIds: null,
            createdAt: Date.now(),
          },
        ];
    let activeTaskTabId = String(raw?.activeTaskTabId || '');
    if (!activeTaskTabId || !taskTabs.some((t) => t.id === activeTaskTabId)) {
      activeTaskTabId = taskTabs[0].id;
    }
    const activeTab = taskTabs.find((t) => t.id === activeTaskTabId) || taskTabs[0];
    settings.materialDir = activeTab.materialDir ?? settings.materialDir ?? '';
    settings.currentBatchSubdir = activeTab.currentBatchSubdir ?? '';
    return {
      settings,
      rows: activeTab.rows,
      taskTabs,
      activeTaskTabId,
      linkedMediaRoots: Array.isArray(raw?.linkedMediaRoots) ? raw.linkedMediaRoots : [],
      mediaReviewStatuses: raw?.mediaReviewStatuses && typeof raw.mediaReviewStatuses === 'object' ? raw.mediaReviewStatuses : {},
      accountRecords: raw?.accountRecords && typeof raw.accountRecords === 'object' ? raw.accountRecords : {},
      defaultsVersion: DEFAULTS_VERSION,
    };
  } catch (e) {
    console.error('[FlowPool] 读取状态失败', e);
    return empty;
  }
}

let saveTimer: NodeJS.Timeout | null = null;
let pending: FlowPoolPersisted | null = null;
let writeInFlight = false;
let queuedJson: string | null = null;

function serializeState(data: FlowPoolPersisted): string {
  // 使用紧凑 JSON：多任务标签/数百条任务时体积缩小 ~40%，显著减少序列化与磁盘写入耗时
  return JSON.stringify(data);
}

async function flushAsyncQueue() {
  if (writeInFlight) return;
  writeInFlight = true;
  try {
    while (queuedJson !== null) {
      const payload = queuedJson;
      queuedJson = null;
      const file = stateFile();
      const tmp = `${file}.tmp`;
      await writeFile(tmp, payload, 'utf-8');
      await rename(tmp, file);
    }
  } catch (e) {
    console.error('[FlowPool] 异步保存状态失败', e);
  } finally {
    writeInFlight = false;
  }
}

function enqueueAsyncWrite(data: FlowPoolPersisted) {
  try {
    queuedJson = serializeState(data);
    void flushAsyncQueue();
  } catch (e) {
    console.error('[FlowPool] 序列化状态失败', e);
  }
}

function writeNowSync(data: FlowPoolPersisted) {
  const file = stateFile();
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, serializeState(data), 'utf-8');
  renameSync(tmp, file);
}

/** 合并 500ms 内的多次保存（默认异步落盘不阻塞主进程事件循环） */
export function saveFlowPoolState(data: FlowPoolPersisted, immediate = false) {
  pending = data;
  if (immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    pending = null;
    if (writeInFlight) {
      enqueueAsyncWrite(data);
    } else {
      // 非退出场景也用异步写入，避免多标签/大任务表切换时卡死主进程
      enqueueAsyncWrite(data);
    }
    return;
  }
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!pending) return;
    const snap = pending;
    pending = null;
    enqueueAsyncWrite(snap);
  }, 500);
}

/** 进程退出前同步刷盘，确保最后一次状态不丢失 */
export function flushFlowPoolStateSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (queuedJson !== null) {
    const payload = queuedJson;
    queuedJson = null;
    try {
      const file = stateFile();
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, payload, 'utf-8');
      renameSync(tmp, file);
    } catch (e) { console.error('[FlowPool] 退出队列刷盘失败', e); }
  }
  if (pending) {
    const snap = pending;
    pending = null;
    try { writeNowSync(snap); } catch (e) { console.error('[FlowPool] 退出刷盘失败', e); }
  }
}

try {
  app?.on?.('before-quit', () => {
    flushFlowPoolStateSync();
  });
} catch { }
