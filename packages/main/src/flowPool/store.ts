import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FlowAccountRecord, FlowPoolSettings, FlowRow, FlowTaskTab } from './types';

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
    settings.workbenchKind = settings.workbenchKind === 'image' ? 'image' : 'video';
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
    const initialRows: FlowRow[] = Array.isArray(raw?.rows) ? raw.rows : [];
    let taskTabs: FlowTaskTab[] = Array.isArray(raw?.taskTabs) && raw.taskTabs.length > 0
      ? raw.taskTabs.map((t: any, idx: number) => ({
          id: String(t?.id || `task_tab_${idx + 1}`),
          name: String(t?.name || `任务 ${idx + 1}`),
          kind: t?.kind === 'image' ? 'image' : 'video',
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
