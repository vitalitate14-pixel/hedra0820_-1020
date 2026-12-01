import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { Notification, shell } from 'electron';
import getPort from 'get-port';
import { IPC } from '@main/IPC';
import { getMainWindowActivity } from '@main/IPC/IPCMain';
import { db } from '@main/db/DBServer';
import { getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { closeChromeProcess, emailToPidMap, guessChromeExecutablePath, isPidAlive, launchChromeWithExtensions } from '@main/helpers/chromeOperator';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import {
  extractUserDataDirFromCommand,
  findCachedWindowsChromePidByUserDataDir,
  findWindowsChromePidByUserDataDir,
  findWindowsPidForLocalPort,
  listWindowsProcesses,
  normalizePathForCompare,
} from '@main/helpers/win32ProcessHelper';
import { taskManager } from '@main/modules/taskManager';
import { FlowPluginServer, type FlowPluginClient } from './pluginServer';
import { checkFlowProjectReadyExpression, claimFlowRewardCreditsExpression, classifyAuthOrBlockedUrl, clickNewProjectExpression, dismissFlowOnboardingExpression, cdpSend, evaluate, extractProjectId, inspectFlowEntryGateExpression, isFlowUrl, isGoogleAuthUrl, listPages, navigate, toChineseFlowUrl, type CdpPage } from './cdp';
import { ensureSilentDownloadPrefs, extractSpokenScriptFromPrompt, findAssets, findDownloadedByName, findGeneratedImagePaths, flipImage, makeUploadCopy, refreshExistingImages, refreshRowImageMeta, uploadNameFor, getProfileDownloadDir, getProfileDownloadDirs, groupFolderName, hasActiveCrdownload, isGenerated, isGeneratedImage, locateDownloaded, moveToOutput, outputFileName } from './assets';
import { clearFlowMediaOnImagePage, runFlowImageBatchOnSlot, type FlowImageTaskItem } from './imageCdpRunner';
import { firefoxFlowBridge, getFlowFirefoxDownloadDir } from './firefoxFlowBridge';
import { clearFlowMediaOnFirefoxTab, runFlowImageBatchOnFirefoxTab } from './firefoxImageRunner';
import { runGptImageBatchOnSlot, type GptImageTaskItem } from './gptImageCdpRunner';
import { DOLA_CHAT_URL, getDolaModelSpec, getDolaUtcDayKey, runDolaVideoBatchOnSlot, type DolaVideoTaskItem } from './dolaVideoCdpRunner';
import { RH_START_URL, runRhVideoBatchOnSlot, type RhVideoTaskItem } from './rhVideoCdpRunner';
import { ALL_WORKBENCH_KINDS, cloneAccountPoolConfig, DEFAULT_FLOW_POOL_SETTINGS, getFlowPoolDir, loadFlowPoolState, saveFlowPoolState, type FlowPoolPersisted } from './store';
import { VkBridgeService, getHedraSourceId, type VkPushPayload } from './vkBridge';
import { resolveVkReturnRows, type VkReturnRow, type VkReturnReceipt, type VkReturnMatch } from './vkReturnRouting';
import { scanMediaCatalog, mediaKey, excludedMediaDirs } from './mediaCatalog';
import {
  ensureRowPromptVersions,
  migrateVideoPromptPath,
  recordVideoPromptVersion,
  selectRowPromptVersion,
  upsertRowPromptVersion,
} from './promptVersions';
import type {
  FlowAccountPoolConfig, FlowAccountRecord, FlowAccountRunState, FlowAccountStateInfo, FlowLogItem, FlowPoolAccountSnapshot, FlowPoolAlert, FlowPoolSettings, FlowPoolState,
  FlowRow, FlowSlotPhase, FlowSlotView, FlowTaskTab, FlowTaskTabSummary, FlowWorkbenchKind,
} from './types';

/**
 * Flow 批量 · 浏览器轮换池
 *
 * 流程（每个账号一个 slot）：
 *   启动浏览器（直接打开该账号上次的 Flow 项目链接，强制 ?hl=zh-CN）
 *   → 等待 FlowCue 插件连接（不设超时，用户可手动装插件）
 *   → 确认在项目页（没有就打开上次链接 / 自动点「新建项目」/ 等用户手动进入）
 *   → 读积分 → 按积分分配 N 条 → 上传图片（被拒自动水平翻转重传）→ 插件生成并下载
 *   → 视频移动到输出目录「图片组名字.mp4」→ 积分不够就关浏览器，换下一个账号
 */

interface Slot {
  accountId: number;
  email: string;
  kind?: FlowWorkbenchKind;
  phase: FlowSlotPhase;
  pid?: number;
  port: number;
  profileRoot: string;
  downloadDir: string;
  clientId?: string;
  points: number | null;
  currentUrl?: string;
  pageWsUrl?: string;
  doneCount: number;
  failCount: number;
  returnedCount: number;
  failReasons: string[];
  /** 本次运行已经领取（分配给该账号）的条数 */
  assignedTotal: number;
  chunkId?: string;
  chunkRowIds: string[];
  /** 本批每行实际上传的图片路径（翻转后可能变化） */
  chunkPaths: Record<string, string>;
  /** 本批每行实际上传的第二张图片路径（尾帧 / 图2） */
  chunkEndPaths: Record<string, string>;
  chunkSuccess: number;
  chunkFail: number;
  /** 正在把下载好的视频移动到输出目录的行 */
  finalizing: Map<string, Promise<void>>;
  message?: string;
  startedAt: number;
  lastProgressAt: number;
  busy: boolean;
  triedLastUrl: boolean;
  newProjectTries: number;
  /** 本 slot 曾经开始过实际工作（用于区分“用户手动关掉还没开始的浏览器”） */
  worked: boolean;
  /** 本 slot 首次真正进入并渲染好 Flow 项目主界面（工作区就绪）的时间戳 */
  enteredMainAt?: number;
  /** 进入主界面前检测到验证账号/登录失效/未注册状态的连续命中次数 */
  entryGateHits?: number;
  /** 最近一次命中的进门拦截类型 */
  entryGateKind?: string;
  /** 最近一次执行进门状态检测的时间戳（用于节流） */
  lastGateCheckAt?: number;
  /** 已确认工作区 UI 完整加载并稳定就绪的项目 ID */
  readyProjectId?: string;
  /** 页面底部提示词框是否已显示「点数不足警告」按钮（替代了生成按钮） */
  insufficientPointsUi?: boolean;
  /** 启动本 slot 时优先绑定的图片 key（用于同图/重跑直接复用已有项目素材） */
  preferredImageKey?: string;
  /** 启动本 slot 时优先绑定的任务标签 ID */
  preferredTabId?: string;
  /** 生图模式：本账号本次累计触发「异常活动」提醒次数（累计 20+ 次才换号） */
  imageAbnormalHits?: number;
  /** 生图运行引擎：chrome 独立窗口 / firefox 单窗多容器 */
  browserEngine?: 'chrome' | 'firefox';
  /** 火狐多容器标签页 ID */
  ffTabId?: number;
  /** 火狐容器 cookieStoreId */
  ffCookieStoreId?: string;
  /** 火狐容器名称 */
  ffContainerName?: string;
  /** 若复用了 FirefoxPool 实例，记录其 ffInstanceId（如 ff-23） */
  ffInstanceId?: string;
  /** 火狐容器已挂载自动登录助手（允许 Google 自动登录流程跑完） */
  ffLoginArmed?: boolean;
}

const MAX_LOGS = 400;
const FLOW_UPLOAD_POLICY_REJECT_RE = /Flow 拒绝上传|违反|違反|政策|名人|公众人物|公眾人物|未成年|儿童|兒童|有害内容|有害內容|无法使用此图片|無法使用此圖片|violat|policy|prominent|unsafe|child|minor|harmful/i;

function now() {
  return Date.now();
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function execText(cmd: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve(err ? String(stdout || '') : String(stdout || '')));
  });
}

/** 通过插件连接的本地端口，找到发起连接的进程 PID（Chrome 的网络服务子进程） */
async function pidForRemotePort(port: number): Promise<number | null> {
  if (!port) return null;
  if (process.platform === 'win32') {
    return findWindowsPidForLocalPort(port);
  }
  // 注意：macOS 的 lsof 加 -sTCP:ESTABLISHED 过滤时经常什么都不返回，这里不加状态过滤
  const out = await execText('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-Fpn']);
  let cur: number | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) cur = Number(line.slice(1)) || null;
    else if (line.startsWith('n') && cur && cur !== process.pid) {
      // n127.0.0.1:54321->127.0.0.1:18188 —— 本地端口等于 remotePort 的那一端才是插件所在进程
      const local = line.slice(1).split('->')[0] || '';
      if (local.endsWith(`:${port}`)) return cur;
    }
  }
  return null;
}

async function commandOf(pid: number): Promise<string> {
  if (process.platform === 'win32') {
    const procs = await listWindowsProcesses();
    return procs.find((p) => p.pid === pid)?.commandLine || '';
  }
  return (await execText('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)])).trim();
}

async function parentPid(pid: number): Promise<number | null> {
  if (process.platform === 'win32') {
    const procs = await listWindowsProcesses();
    const ppid = procs.find((p) => p.pid === pid)?.ppid || 0;
    return Number.isInteger(ppid) && ppid > 1 ? ppid : null;
  }
  const out = (await execText('/bin/ps', ['-o', 'ppid=', '-p', String(pid)])).trim();
  const n = Number(out);
  return Number.isInteger(n) && n > 1 ? n : null;
}

function singletonPid(userDataDir: string): number | null {
  if (process.platform === 'win32') {
    return findCachedWindowsChromePidByUserDataDir(userDataDir);
  }
  try {
    const lock = readlinkSync(join(userDataDir, 'SingletonLock'));
    const pid = Number(lock.slice(lock.lastIndexOf('-') + 1));
    return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

function normalizeSegmentKey(raw: string): string {
  const stem = String(raw || '')
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(mp4|mov|mkv|webm|avi|m4v|png|jpe?g|webp|gif|bmp)$/i, '')
    .replace(/(?:\s+[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '')
    .trim();
  return stem.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function normalizeSuiteSegmentKey(raw: string): string {
  const stem = String(raw || '')
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(mp4|mov|mkv|webm|avi|m4v|png|jpe?g|webp|gif|bmp)$/i, '')
    .replace(/(?:\s+[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '')
    .trim();
  const segMatch = stem.match(/^(.*?)(?:[-_—\s]*片段\s*(\d+)(?:[(（](\d+)[)）])?)$/i);
  if (!segMatch || !segMatch[1]?.trim()) return '';
  const suitePrefix = segMatch[1].trim();
  const normSuite = suitePrefix.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const segTag = segMatch[3] ? `${Number(segMatch[2])}(${Number(segMatch[3])})` : `${Number(segMatch[2])}`;
  return normSuite ? `${normSuite}#seg=${segTag}` : '';
}

function cleanImageBase(raw: string): string {
  const v = String(raw || '').replace(/[\r\n]+/g, '').trim();
  if (!v) return '';
  return v.replace(/\\/g, '/').split('/').pop()!.trim();
}

function normalizeScriptMatchText(raw: string): string {
  return String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function matchPastedRowToExisting(
  p: { imageName?: string; groupName?: string; prompt?: string; spokenScript?: string; suiteName?: string },
  existingRows: FlowRow[],
  usedIds: Set<string>,
): FlowRow | null {
  const pool = existingRows.filter((r) => !usedIds.has(r.id));
  if (!pool.length) return null;

  const pGroupKey = normalizeSegmentKey(p.groupName || '');
  const pImg = cleanImageBase(p.imageName || '').toLowerCase();

  if (pGroupKey && !/^任务\d+$/.test(pGroupKey)) {
    const exactCandidates = pool.filter((r) => normalizeSegmentKey(r.groupName) === pGroupKey);
    if (exactCandidates.length === 1) return exactCandidates[0];
    if (exactCandidates.length > 1) {
      const byImg = pImg ? exactCandidates.find((r) => cleanImageBase(r.imageName).toLowerCase() === pImg) : null;
      return byImg || exactCandidates[0];
    }
  }

  const pSuiteSegKey = normalizeSuiteSegmentKey(p.groupName || '');
  if (pSuiteSegKey) {
    const suiteCandidates = pool.filter((r) => normalizeSuiteSegmentKey(r.groupName) === pSuiteSegKey);
    if (suiteCandidates.length === 1) return suiteCandidates[0];
    if (suiteCandidates.length > 1) {
      const byImg = pImg ? suiteCandidates.find((r) => cleanImageBase(r.imageName).toLowerCase() === pImg) : null;
      return byImg || suiteCandidates[0];
    }
  }

  const pPrompt = String(p.prompt || '').trim();
  if (pPrompt) {
    const promptCandidates = pool.filter((r) => String(r.prompt || '').trim() === pPrompt);
    if (promptCandidates.length === 1) return promptCandidates[0];
    if (promptCandidates.length > 1 && pImg) {
      const byImg = promptCandidates.find((r) => cleanImageBase(r.imageName).toLowerCase() === pImg);
      if (byImg) return byImg;
    }
  }

  // Fallback: match by spokenScript inside prompt (scoped to suiteName if provided)
  const spokenNorm = normalizeScriptMatchText(p.spokenScript || p.prompt || '');
  if (spokenNorm && spokenNorm.length >= 6) {
    const suiteNorm = String(p.suiteName || p.groupName || p.imageName || '')
      .replace(/[-_—\s]*片段\s*\d+.*$/i, '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
    const scopedPool = suiteNorm
      ? pool.filter((r) => {
          const rSuite = String(r.groupName || r.imageName || '')
            .replace(/[-_—\s]*片段\s*\d+.*$/i, '')
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]/gu, '');
          return rSuite && (rSuite.includes(suiteNorm) || suiteNorm.includes(rSuite));
        })
      : pool;
    const searchPool = scopedPool.length ? scopedPool : pool;
    const scriptHits = searchPool.filter((r) => {
      const rNorm = normalizeScriptMatchText(r.prompt || '');
      return rNorm && rNorm.includes(spokenNorm);
    });
    if (scriptHits.length === 1) return scriptHits[0];
  }

  return null;
}

export class FlowPoolManager {
  private data: FlowPoolPersisted;
  private server = new FlowPluginServer();
  private running = false;
  private paused = false;
  private serverError?: string;
  private slots = new Map<number, Slot>();
  private accountStates: Record<number, FlowAccountStateInfo> = {};
  private consecutiveFailures = 0;
  private alert: FlowPoolAlert | null = null;
  private logs: FlowLogItem[] = [];
  private tickTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  private launching = false;
  private lastBatchLaunchAt = 0;
  private lastLaunchedAccountId = 0;
  private emitTimer: NodeJS.Timeout | null = null;
  private clientAccount = new Map<string, number>();
  private resolving = new Set<string>();
  /** 当前轮次限定只生成的选中任务行 ID 集合（null 表示不限定；非 null 时没勾选的任务绝不生成） */
  private activeTargetRowIds: Set<string> | null = null;
  private vkBridge: VkBridgeService;
  private vkPushBusy = false;
  /** auto_on_slow 弱网自动压缩窗口：最近发生过上传超时后的 20 分钟内自动对大 PNG 启用 92% JPG 上传副本 */
  private slowUploadJpgUntil = 0;
  private slowUploadRefStems = new Set<string>();
  private loggedJpgCopyStems = new Set<string>();

  constructor() {
    this.data = loadFlowPoolState();
    this.vkBridge = new VkBridgeService({
      getStatus: () => ({
        running: this.running,
        paused: this.paused,
        rowCount: this.data.rows.length,
        outputDir: this.getEffectiveOutputDir(false),
      }),
      getExportPayload: (opts) => this.buildVkPushPayload(opts),
      onMarkProblemRows: async (payload) => {
        const res = await this.returnProblemRowsToOriginalTasks(payload.rows, {
          dryRun: Boolean(payload.dryRun),
          autoStart: Boolean(payload.autoStart),
          fromStart: payload.fromStart,
        });
        if (!payload.dryRun && res.matchedCount) this.log(
          `🔗 [VK联动] 收到 VideoKit 发回的 ${payload.rows.length} 条问题生成资料（命中 ${res.matchedCount} 条，新增 ${res.addedCount} 条）${payload.autoStart ? `，已启动 ${res.startedCount || 0} 条重跑${res.startErrors?.length ? '（部分启动失败，保留待重跑标记）' : ''}` : '，已标为待重跑'}`,
          'success',
        );
        return {
          ...res,
          totalProblemRows: payload.rows.length,
        };
      },
    });
    // 上次异常退出时残留的「已分配/生成中」状态恢复为待生成（遍历全部任务标签）
    for (const tab of this.ensureTaskTabs()) {
      for (const r of tab.rows) {
        r.tabId = tab.id;
        r.pendingRegenAfterRun = false;
        r.dispatchedPrompt = undefined;
        r.dispatchedPromptVersion = undefined;
        r.dispatchedImageKey = undefined;
        r.preSubmitOutputPaths = undefined;
        if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
        if (r.status === 'generated' || r.status === 'done') {
          r.forceRegenerate = false;
        }
        if (r.imagePath && existsSync(r.imagePath)) {
          try { r.uploadName = r.flippedPath && existsSync(r.flippedPath) ? basename(r.flippedPath) : uploadNameFor(r.imagePath); } catch { }
        }
        if (r.endImagePath && existsSync(r.endImagePath)) {
          try { r.endUploadName = r.endFlippedPath && existsSync(r.endFlippedPath) ? basename(r.endFlippedPath) : uploadNameFor(r.endImagePath); } catch { }
        }
      }
      refreshExistingImages(tab.rows);
      const tabMatDir = tab.materialDir || this.settings.materialDir;
      if (
        tabMatDir &&
        tab.rows.some(
          (r) =>
            !r.imagePath ||
            !existsSync(r.imagePath) ||
            (Boolean(r.endImageName) && (!r.endImagePath || !existsSync(r.endImagePath))),
        )
      ) {
        findAssets(tab.rows, tabMatDir);
      }
    }
    let cleanedCrossBatchState = false;
    const baseOut = String(this.settings.outputDir || '').trim();
    if (this.settings.vkPushBatchDirs && baseOut) {
      for (const [key, dir] of Object.entries(this.settings.vkPushBatchDirs)) {
        if (key.startsWith('无批次:')) continue;
        if (!dir || dirname(dirname(resolve(dir))) !== resolve(baseOut, key)) {
          delete this.settings.vkPushBatchDirs[key];
          cleanedCrossBatchState = true;
        }
      }
    }
    for (const tab of this.ensureTaskTabs()) {
      const tabVkGroups = new Set(this.getVkBatchesForTab(tab).flatMap((b) => b.groups));
      for (const r of tab.rows) {
        if (
          r.vkDeliveredAt &&
          r.outputPath &&
          existsSync(r.outputPath) &&
          !r.outputPath.split(/[/\\]/).includes('VK推送批次') &&
          !tabVkGroups.has(groupFolderName(r.groupName))
        ) {
          r.vkDeliveredAt = undefined;
          cleanedCrossBatchState = true;
        }
      }
    }
    this.syncFromActiveTab();
    if (this.data.rows.length && this.settings.outputDir) {
      try {
        // 文件归位由用户显式触发。
      } catch (e) {
        console.warn('[FlowPool] autoOrganizeIfScattered error:', e);
      }
      this.refreshGenerated();
      this.save(true);
    } else if (cleanedCrossBatchState) {
      this.save(true);
    }
    this.server.on('connect', (c: FlowPluginClient) => this.onClient(c));
    this.server.on('update', (c: FlowPluginClient) => this.onClient(c));
    this.server.on('disconnect', (c: FlowPluginClient) => this.onClientGone(c));
    this.server.on('hosted', (c: FlowPluginClient, type: string, msg: any) => this.onHosted(c, type, msg));
    this.server.on('alarm', (c: FlowPluginClient, message: string, msg?: any) => this.onAlarm(c, message, msg));
    this.vkBridge.start();
    firefoxFlowBridge.onStateChanged = () => this.emit();
    setTimeout(() => this.vkBridge.writeExportSnapshot(), 1500);
  }

  // ───────────────────────────── 状态 / 持久化 / 推送

  private get settings(): FlowPoolSettings {
    return this.data.settings;
  }

  private record(id: number): FlowAccountRecord {
    if (!this.data.accountRecords[id]) this.data.accountRecords[id] = {};
    return this.data.accountRecords[id];
  }

  // ───────────────────────────── 多任务标签（Task Tabs）管理

  private ensureTaskTabs(): FlowTaskTab[] {
    if (!Array.isArray(this.data.taskTabs) || this.data.taskTabs.length === 0) {
      this.data.taskTabs = [
        {
          id: 'task_tab_1',
          name: '任务 1',
          rows: Array.isArray(this.data.rows) ? this.data.rows : [],
          materialDir: this.data.settings.materialDir || '',
          currentBatchSubdir: this.data.settings.currentBatchSubdir || '',
          running: false,
          paused: false,
          activeTargetRowIds: null,
          createdAt: now(),
        },
      ];
    }
    if (!this.data.activeTaskTabId || !this.data.taskTabs.some((t) => t.id === this.data.activeTaskTabId)) {
      this.data.activeTaskTabId = this.data.taskTabs[0].id;
    }
    return this.data.taskTabs;
  }

  private getActiveTab(): FlowTaskTab {
    const tabs = this.ensureTaskTabs();
    return tabs.find((t) => t.id === this.data.activeTaskTabId) || tabs[0];
  }

  private syncToActiveTab() {
    const tab = this.getActiveTab();
    tab.rows = this.data.rows;
    tab.materialDir = this.data.settings.materialDir || '';
    tab.currentBatchSubdir = this.data.settings.currentBatchSubdir || '';
    for (const r of tab.rows) {
      r.tabId = tab.id;
    }
  }

  private syncFromActiveTab() {
    const tab = this.getActiveTab();
    this.data.rows = tab.rows;
    this.data.settings.materialDir = tab.materialDir ?? '';
    this.data.settings.currentBatchSubdir = tab.currentBatchSubdir ?? '';
    this.activeTargetRowIds = Array.isArray(tab.activeTargetRowIds) && tab.activeTargetRowIds.length
      ? new Set(tab.activeTargetRowIds)
      : null;
    for (const r of tab.rows) {
      r.tabId = tab.id;
    }
  }

  private recomputeGlobalRunFlags() {
    const tabs = this.ensureTaskTabs();
    const runningTabs = tabs.filter((t) => Boolean(t.running));
    this.running = runningTabs.length > 0;
    this.paused = runningTabs.length > 0 && (Boolean(this.alert) || runningTabs.every((t) => Boolean(t.paused)));
  }

  private getTabOfRow(rowId: string): FlowTaskTab | undefined {
    for (const tab of this.ensureTaskTabs()) {
      if (tab.rows.some((r) => r.id === rowId)) return tab;
    }
    return undefined;
  }

  private getEffectiveOutputDirForTab(tab: FlowTaskTab, ensureBatch = false): string {
    if (tab.fixedOutputDir) {
      if (ensureBatch) mkdirSync(tab.fixedOutputDir, { recursive: true });
      return tab.fixedOutputDir;
    }
    const base = (this.settings.outputDir || '').trim();
    if (!base) return '';
    const mode = this.getBatchMode();
    if (mode === 'none') return base;
    if (ensureBatch && !tab.currentBatchSubdir) {
      tab.currentBatchSubdir = this.buildNewBatchSubdir();
      if (tab.id === this.getActiveTab().id) {
        this.settings.currentBatchSubdir = tab.currentBatchSubdir;
      }
      this.save(true);
    }
    if (tab.currentBatchSubdir) {
      const full = join(base, tab.currentBatchSubdir);
      if (ensureBatch) { mkdirSync(full, { recursive: true }); tab.fixedOutputDir = full; this.save(true); }
      return full;
    }
    return base;
  }

  private normalizeKind(k?: any): FlowWorkbenchKind {
    return k === 'image' || k === 'gpt_image' || k === 'dola_video' || k === 'rh_video' ? k : 'video';
  }

  private getTabKind(tab?: FlowTaskTab): FlowWorkbenchKind {
    return this.normalizeKind(tab?.kind);
  }

  private isImageOutputKind(kind: FlowWorkbenchKind): boolean {
    return kind === 'image' || kind === 'gpt_image';
  }

  private allowsZeroRefKind(kind: FlowWorkbenchKind): boolean {
    return kind === 'image' || kind === 'gpt_image' || kind === 'dola_video';
  }

  private isFlowKind(kind?: FlowWorkbenchKind): boolean {
    const k = this.normalizeKind(kind);
    return k === 'video' || k === 'image';
  }

  private isRowMissingAssets(r: FlowRow, kindOrIsImage: boolean | FlowWorkbenchKind): boolean {
    const kind: FlowWorkbenchKind =
      typeof kindOrIsImage === 'boolean' ? (kindOrIsImage ? 'image' : 'video') : this.normalizeKind(kindOrIsImage);
    if (kind === 'video') {
      return !r.imagePath || (Boolean(r.endImageName) && !r.endImagePath);
    }
    const hasMain = Boolean(String(r.imageName || '').trim());
    const hasEnd = Boolean(String(r.endImageName || '').trim());
    const extras = Array.isArray(r.extraImageNames) ? r.extraImageNames.filter((n) => String(n || '').trim()) : [];

    if (kind === 'rh_video') {
      // RunningHub 至少需要 1 张图片；H3 数字人 / Inf 数字人还需要音频（行音频或全局默认音频）
      const hasAnyImg =
        Boolean(r.imagePath && existsSync(r.imagePath)) ||
        Boolean(r.endImagePath && existsSync(r.endImagePath)) ||
        (Array.isArray(r.extraImagePaths) && r.extraImagePaths.some((p) => p && existsSync(p)));
      if (!hasAnyImg) return true;
      if (hasMain && (!r.imagePath || !existsSync(r.imagePath))) return true;
      if (hasEnd && (!r.endImagePath || !existsSync(r.endImagePath))) return true;
      const rhMod = this.settings.rhModule || 'multi';
      if (rhMod === 'mv' || rhMod === 'inf') {
        const audio = (r.audioPath && existsSync(r.audioPath))
          ? r.audioPath
          : (this.settings.rhDefaultAudioPath && existsSync(this.settings.rhDefaultAudioPath) ? this.settings.rhDefaultAudioPath : '');
        if (!audio) return true;
      }
      return false;
    }

    // Flow 生图 / GPT 生图 / Dola 生视频均支持 0 张参考图纯文生成 + 1～N 张参考图
    if (!hasMain && !hasEnd && extras.length === 0) return false;
    if (hasMain && (!r.imagePath || !existsSync(r.imagePath))) return true;
    if (hasEnd && (!r.endImagePath || !existsSync(r.endImagePath))) return true;
    if (extras.length > 0) {
      const paths = Array.isArray(r.extraImagePaths) ? r.extraImagePaths : [];
      for (let i = 0; i < extras.length; i++) {
        if (!paths[i] || !existsSync(paths[i])) return true;
      }
    }
    return false;
  }

  private getTabKindLabelPrefix(kind: FlowWorkbenchKind): string {
    switch (kind) {
      case 'image': return 'Flow生图';
      case 'gpt_image': return 'GPT生图';
      case 'dola_video': return 'Dola视频';
      case 'rh_video': return 'RH视频';
      default: return '任务';
    }
  }

  private ensureAccountPoolsByKind(): Record<FlowWorkbenchKind, FlowAccountPoolConfig> {
    const s = this.data.settings;
    if (!s.accountPoolsByKind || typeof s.accountPoolsByKind !== 'object') {
      s.accountPoolsByKind = {};
    }
    const fallback = cloneAccountPoolConfig({
      enabledGroups: s.enabledGroups,
      excludedGroups: s.excludedGroups,
      accountBatches: s.accountBatches,
      activeBatchId: s.activeBatchId,
      accountIds: s.accountIds,
      lastLaunchedAccountId: s.lastLaunchedAccountId,
    });
    for (const k of ALL_WORKBENCH_KINDS) {
      if (!s.accountPoolsByKind[k]) {
        s.accountPoolsByKind[k] = cloneAccountPoolConfig(fallback);
      }
    }
    return s.accountPoolsByKind as Record<FlowWorkbenchKind, FlowAccountPoolConfig>;
  }

  private getPoolForKind(kind?: FlowWorkbenchKind): FlowAccountPoolConfig {
    const k = this.normalizeKind(kind || this.settings.workbenchKind || 'video');
    return this.ensureAccountPoolsByKind()[k];
  }

  private getAccountIdsForKind(kind?: FlowWorkbenchKind): number[] {
    return this.getPoolForKind(kind).accountIds;
  }

  private saveTopLevelPoolToKind(kind: FlowWorkbenchKind) {
    const k = this.normalizeKind(kind);
    const pools = this.ensureAccountPoolsByKind();
    pools[k] = cloneAccountPoolConfig({
      enabledGroups: this.data.settings.enabledGroups,
      excludedGroups: this.data.settings.excludedGroups,
      accountBatches: this.data.settings.accountBatches,
      activeBatchId: this.data.settings.activeBatchId,
      accountIds: this.data.settings.accountIds,
      lastLaunchedAccountId: this.data.settings.lastLaunchedAccountId,
    });
  }

  private loadKindPoolToTopLevel(kind: FlowWorkbenchKind) {
    const k = this.normalizeKind(kind);
    const pool = cloneAccountPoolConfig(this.getPoolForKind(k));
    this.data.settings.enabledGroups = pool.enabledGroups;
    this.data.settings.excludedGroups = pool.excludedGroups;
    this.data.settings.accountBatches = pool.accountBatches;
    this.data.settings.activeBatchId = pool.activeBatchId;
    this.data.settings.accountIds = pool.accountIds;
    this.data.settings.lastLaunchedAccountId = pool.lastLaunchedAccountId || 0;
    this.lastLaunchedAccountId = pool.lastLaunchedAccountId || 0;
  }

  private switchPoolKind(prevKind: FlowWorkbenchKind, nextKind: FlowWorkbenchKind) {
    const p = this.normalizeKind(prevKind);
    const n = this.normalizeKind(nextKind);
    if (p === n) return;
    this.saveTopLevelPoolToKind(p);
    this.loadKindPoolToTopLevel(n);
  }

  /** 顶部切换工作台平台模式（Flow视频 / Flow生图 / GPT生图 / Dola视频 / RH视频，各工具独立账号组） */
  switchWorkbenchKind(kind: FlowWorkbenchKind) {
    this.syncToActiveTab();
    const prevKind = this.normalizeKind(this.data.settings.workbenchKind);
    const targetKind = this.normalizeKind(kind);
    this.data.settings.workbenchKind = targetKind;
    this.switchPoolKind(prevKind, targetKind);
    const tabs = this.ensureTaskTabs();
    const sameKindTabs = tabs.filter((t) => this.getTabKind(t) === targetKind);
    if (sameKindTabs.length > 0) {
      const curActive = this.getActiveTab();
      if (this.getTabKind(curActive) !== targetKind) {
        this.data.activeTaskTabId = sameKindTabs[0].id;
      }
    } else {
      const subdir = this.buildNewBatchSubdir();
      const fixedOutputDir = subdir && this.settings.outputDir ? join(this.settings.outputDir, subdir) : undefined;
      if (fixedOutputDir) mkdirSync(fixedOutputDir, { recursive: true });
      const prefix = this.getTabKindLabelPrefix(targetKind);
      const newTab: FlowTaskTab = {
        id: `task_tab_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        name: `${prefix} 1`,
        kind: targetKind,
        rows: [],
        materialDir: this.settings.materialDir || '',
        currentBatchSubdir: subdir,
        fixedOutputDir,
        running: false,
        paused: false,
        activeTargetRowIds: null,
        createdAt: now(),
      };
      tabs.push(newTab);
      this.data.activeTaskTabId = newTab.id;
    }
    this.syncFromActiveTab();
    this.save(true);
    this.emit(true);
    return this.getState();
  }

  switchTaskTab(tabId: string) {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const target = tabs.find((t) => t.id === tabId);
    if (!target) throw new Error('未找到对应的任务标签');
    const prevKind = this.normalizeKind(this.data.settings.workbenchKind);
    const nextKind = this.getTabKind(target);
    this.data.activeTaskTabId = target.id;
    this.data.settings.workbenchKind = nextKind;
    this.switchPoolKind(prevKind, nextKind);
    this.syncFromActiveTab();
    this.save();
    this.emit();
    return this.getState();
  }

  addTaskTab(customName?: string, kindOverride?: FlowWorkbenchKind) {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const prevKind = this.normalizeKind(this.data.settings.workbenchKind);
    const tabKind: FlowWorkbenchKind = this.normalizeKind(kindOverride || this.settings.workbenchKind || 'video');
    let idx = tabs.filter((t) => this.getTabKind(t) === tabKind).length + 1;
    const prefix = this.getTabKindLabelPrefix(tabKind);
    const existingNames = new Set(tabs.map((t) => t.name));
    while (existingNames.has(`${prefix} ${idx}`)) idx++;
    const subdir = this.buildNewBatchSubdir();
    const fixedOutputDir = subdir && this.settings.outputDir ? join(this.settings.outputDir, subdir) : undefined;
    if (fixedOutputDir) mkdirSync(fixedOutputDir, { recursive: true });
    const name =
      String(customName || '').trim() ||
      (tabKind === 'video' ? subdir.replaceAll('/', ' · ') : `${prefix} · ${subdir.replaceAll('/', ' · ') || idx}`);
    const newTab: FlowTaskTab = {
      id: `task_tab_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      name,
      kind: tabKind,
      rows: [],
      materialDir: this.settings.materialDir || '',
      currentBatchSubdir: subdir,
      fixedOutputDir,
      running: false,
      paused: false,
      activeTargetRowIds: null,
      createdAt: now(),
    };
    tabs.push(newTab);
    this.data.activeTaskTabId = newTab.id;
    this.data.settings.workbenchKind = tabKind;
    this.switchPoolKind(prevKind, tabKind);
    this.syncFromActiveTab();
    this.save(true);
    this.emit();
    return this.getState();
  }

  setRowAudio(rowId: string, audioPath: string) {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应任务行');
    row.audioPath = audioPath;
    row.audioName = basename(audioPath);
    row.updatedAt = now();
    this.save();
    this.emit();
    return { ok: true, audioPath: row.audioPath, audioName: row.audioName };
  }

  renameTaskTab(tabId: string, name: string) {
    this.syncToActiveTab();
    const clean = String(name || '').trim();
    if (!clean) throw new Error('任务标签名称不能为空');
    const tab = this.ensureTaskTabs().find((t) => t.id === tabId);
    if (!tab) throw new Error('未找到对应的任务标签');
    tab.name = clean;
    this.save(true);
    this.emit();
    return this.getState();
  }

  moveTaskTab(tabId: string, direction: number) {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const index = tabs.findIndex((t) => t.id === tabId);
    if (index < 0) throw new Error('未找到对应的任务标签');
    const next = index + (direction < 0 ? -1 : 1);
    if (next >= 0 && next < tabs.length) {
      [tabs[index], tabs[next]] = [tabs[next], tabs[index]];
      this.save(true);
      this.emit();
    }
    return this.getState();
  }

  deleteTaskTab(tabId: string) {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const target = tabs.find((t) => t.id === tabId);
    if (!target) throw new Error('未找到对应的任务标签');
    const targetKind = this.getTabKind(target);
    const sameKind = tabs.filter((t) => this.getTabKind(t) === targetKind);
    if (sameKind.length <= 1) throw new Error(`当前模式至少需要保留 1 个任务标签`);
    if (target.running) {
      throw new Error(`「${target.name}」正在运行中，请先停止该标签任务后再删除`);
    }
    this.data.taskTabs = tabs.filter((t) => t.id !== tabId);
    if (this.data.activeTaskTabId === tabId) {
      const nextSame = this.data.taskTabs.find((t) => this.getTabKind(t) === targetKind);
      this.data.activeTaskTabId = (nextSame || this.data.taskTabs[0]).id;
    }
    this.syncFromActiveTab();
    this.recomputeGlobalRunFlags();
    this.save(true);
    this.emit();
    return this.getState();
  }

  private save(immediate = false) {
    this.syncToActiveTab();
    saveFlowPoolState(this.data, immediate);
  }

  private log(text: string, level: FlowLogItem['level'] = 'info') {
    this.logs.push({ ts: now(), level, text });
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    console.log(`[FlowPool] ${text}`);
    this.emit();
  }

  private lastBroadcastTabId = '';
  private lastBroadcastRowCount = -1;
  private lastBroadcastRowFp = new Map<string, string>();
  private lastBroadcastPromptFp = new Map<string, string>();
  private lastBroadcastRecordsAt = 0;

  private computeRowBroadcastFp(r: FlowRow): { rowFp: string; promptFp: string } {
    const outLen = r.outputPaths?.length || 0;
    const lastOut = outLen > 0 ? r.outputPaths![outLen - 1] : '';
    const pvLen = r.promptVersions?.length || 0;
    const lastPv = pvLen > 0 ? r.promptVersions![pvLen - 1] : undefined;
    const vpvKeys = r.videoPromptVersions ? Object.keys(r.videoPromptVersions).length : 0;
    const promptFp = `${r.prompt?.length || 0}:${r.prompt ? r.prompt.slice(0, 24) + r.prompt.slice(-16) : ''}|${r.spokenScript?.length || 0}|${r.activePromptVersion || 0}|${pvLen}:${lastPv?.version || 0}:${lastPv?.createdAt || 0}|${vpvKeys}`;
    const rowFp = `${r.status}|${r.message || ''}|${r.outputPath || ''}|${outLen}:${lastOut}|${r.updatedAt || 0}|${r.roundDone || 0}/${r.roundTarget || 1}|${r.attempts || 0}/${r.uploadAttempts || 0}|${r.accountId || 0}:${r.accountEmail || ''}|${r.reviewStatus || ''}|${r.rejectedOutputPath || ''}|${r.vkReturnState || ''}|${r.vkDeliveredAt || 0}|${r.imagePath || ''}|${r.flippedPath || ''}|${r.endImagePath || ''}|${r.mode || ''}|${r.groupName || ''}|${r.forceRegenerate ? 1 : 0}|${r.pendingRegenAfterRun ? 1 : 0}|${r.replaceOld ? 1 : 0}|${r.regenCount || 0}|${promptFp}`;
    return { rowFp, promptFp };
  }

  private buildBroadcastState(forceFull = false): FlowPoolState {
    const full = this.getState();
    const tabId = full.activeTaskTabId || '';
    const allRows = full.rows || [];
    const nowMs = now();

    const canDelta =
      !forceFull &&
      tabId !== '' &&
      tabId === this.lastBroadcastTabId &&
      allRows.length === this.lastBroadcastRowCount &&
      this.lastBroadcastRowCount > 0;

    if (!canDelta) {
      this.lastBroadcastTabId = tabId;
      this.lastBroadcastRowCount = allRows.length;
      this.lastBroadcastRowFp.clear();
      this.lastBroadcastPromptFp.clear();
      for (const r of allRows) {
        const { rowFp, promptFp } = this.computeRowBroadcastFp(r);
        this.lastBroadcastRowFp.set(r.id, rowFp);
        this.lastBroadcastPromptFp.set(r.id, promptFp);
      }
      this.lastBroadcastRecordsAt = nowMs;
      return full;
    }

    const deltaRows: FlowRow[] = [];
    for (const r of allRows) {
      const { rowFp, promptFp } = this.computeRowBroadcastFp(r);
      if (this.lastBroadcastRowFp.get(r.id) === rowFp) continue;
      const prevPromptFp = this.lastBroadcastPromptFp.get(r.id);
      this.lastBroadcastRowFp.set(r.id, rowFp);
      this.lastBroadcastPromptFp.set(r.id, promptFp);
      if (prevPromptFp === promptFp) {
        // 仅状态/进度/路径变化，省略大段 prompt 与 promptVersions（前端合并时自动沿用旧值），单次广播瘦身 95%+
        const slim: any = { ...r, _promptOmitted: true };
        delete slim.prompt;
        delete slim.spokenScript;
        delete slim.promptVersions;
        delete slim.videoPromptVersions;
        deltaRows.push(slim);
      } else {
        deltaRows.push(r);
      }
    }

    const omitRecords = nowMs - this.lastBroadcastRecordsAt < 5_000;
    if (!omitRecords) this.lastBroadcastRecordsAt = nowMs;

    return {
      ...full,
      rows: deltaRows,
      rowsIsDelta: true,
      rowsTotalCount: allRows.length,
      accountRecords: omitRecords ? {} : full.accountRecords,
      accountRecordsOmitted: omitRecords,
    };
  }

  private emit(immediate = false) {
    const sendNow = (forceFull: boolean) => {
      const act = getMainWindowActivity();
      if (!act.hasLive) return;
      try {
        IPC.send('flowPoolStateChange', this.buildBroadcastState(forceFull));
      } catch {}
    };
    if (immediate) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      sendNow(false);
      return;
    }
    if (this.emitTimer) return;
    const act = getMainWindowActivity();
    if (!act.hasLive) return;
    // 前台可见时 800ms 合并一次；后台/最小化时自动降频到 2500ms，彻底杜绝 IPC 队列堆积导致渲染进程 OOM
    const delayMs = act.hasVisible ? 800 : 2500;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      sendNow(false);
    }, delayMs);
  }

  private lastVkReturnReceipt: FlowPoolState['lastVkReturnReceipt'] = null;

  getState(): FlowPoolState {
    this.syncToActiveTab();
    this.recomputeGlobalRunFlags();
    const activeTab = this.getActiveTab();
    const mapped = new Set(this.clientAccount.keys());
    const taskTabs: FlowTaskTabSummary[] = this.ensureTaskTabs().map((t) => {
      const isImg = this.getTabKind(t) === 'image';
      let pending = 0, runningCount = 0, done = 0, failed = 0, forceRegen = 0, missing = 0;
      let vkReturnPending = 0, vkReturnRunning = 0;
      for (const r of t.rows) {
        if (r.vkReturnState === 'pending_regen' || r.vkReturnState === 'running_regen') {
          if (r.status === 'assigned' || r.status === 'running') {
            r.vkReturnState = 'running_regen';
            vkReturnRunning++;
          } else if (r.status === 'pending' && r.forceRegenerate) {
            r.vkReturnState = 'pending_regen';
            vkReturnPending++;
          }
        }
        if (r.status === 'pending') {
          if (this.isRowMissingAssets(r, isImg)) missing++;
          else if (r.forceRegenerate) forceRegen++;
          else pending++;
        } else if (r.status === 'assigned' || r.status === 'running') {
          runningCount++;
        } else if (r.status === 'done' || r.status === 'generated') {
          done++;
        } else if (r.status === 'failed') {
          failed++;
        }
      }
      return {
        id: t.id,
        name: t.name,
        kind: this.getTabKind(t),
        materialDir: t.materialDir || '',
        currentBatchSubdir: t.currentBatchSubdir || '',
        running: Boolean(t.running),
        paused: Boolean(t.paused),
        total: t.rows.length,
        pending,
        runningCount,
        done,
        failed,
        forceRegen,
        missing,
        vkReturnPending,
        vkReturnRunning,
        targetRounds: Math.max(1, t.targetRounds || 1),
        currentRound: Math.max(1, t.currentRound || 1),
        multiRoundMode: t.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round',
      };
    });
    return {
      running: Boolean(activeTab.running),
      paused: Boolean(activeTab.paused || (activeTab.running && this.alert)),
      anyTabRunning: this.running,
      taskTabs,
      activeTaskTabId: activeTab.id,
      currentTaskOutputDir: this.getEffectiveOutputDir(false),
      serverListening: this.server.listening,
      serverError: this.serverError,
      settings: this.settings,
      rows: this.data.rows,
      slots: [...this.slots.values()].map((s): FlowSlotView => ({
        accountId: s.accountId,
        email: s.email,
        kind: s.kind || 'video',
        browserEngine: s.browserEngine || 'chrome',
        ffTabId: s.ffTabId,
        ffContainerName: s.ffContainerName,
        phase: s.phase,
        pid: s.pid,
        debugPort: s.port,
        pluginConnected: s.browserEngine === 'firefox' ? firefoxFlowBridge.isTabConnected(s.ffTabId) : !!s.clientId,
        points: s.points,
        currentUrl: s.currentUrl,
        assignedTotal: s.assignedTotal,
        doneCount: s.doneCount,
        failCount: s.failCount,
        returnedCount: s.returnedCount,
        failReasons: s.failReasons,
        rowIds: s.chunkRowIds,
        message: s.message,
        startedAt: s.startedAt,
        lastProgressAt: s.lastProgressAt,
      })),
      accountStates: this.accountStates,
      accountRecords: this.data.accountRecords,
      consecutiveFailures: this.consecutiveFailures,
      alert: this.alert,
      logs: this.logs.slice(-200),
      strayClients: [...this.server.clients.keys()].filter((id) => !mapped.has(id)).length,
      firefoxFlowStatus: firefoxFlowBridge.getStatus(),
      lastVkReturnReceipt: this.lastVkReturnReceipt,
    };
  }

  getAccountSnapshot(): FlowPoolAccountSnapshot {
    return {
      accountRecords: this.data.accountRecords,
      accountStates: this.accountStates,
      slots: [...this.slots.values()].map((s) => ({
        accountId: s.accountId,
        points: s.points,
        phase: s.phase,
      })),
      costPerTask: this.settings.costPerTask,
      exhaustedCooldownHours: this.settings.exhaustedCooldownHours,
    };
  }

  // ───────────────────────────── 批次保存目录管理（日期 / 批次(开始时间)）

  private getBatchMode(): 'date_batch' | 'flat_date_batch' | 'none' {
    return 'flat_date_batch';
  }

  /** 新任务使用单层目录，例如 2026-11-09-第一批。 */
  private buildNewBatchSubdir(ts = Date.now(), customDateStr?: string, customTimeStr?: string): string {
    const base = (this.settings.outputDir || '').trim();
    if (!base) return '';
    const date = new Date(ts);
    const day = customDateStr || `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const names = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    for (let n = 1; ; n++) {
      const folder = `${day}-第${names[n - 1] || n}批`;
      if (!existsSync(join(base, folder)) && !this.ensureTaskTabs().some((tab) => tab.currentBatchSubdir === folder)) return folder;
    }
  }

  /** 获取当前任务批次实际使用的保存目录（ensureBatch=true 时若尚未分配批次目录则按当前开始时间立即创建） */
  getEffectiveOutputDir(ensureBatch = false): string {
    const tab = this.getActiveTab();
    if (tab.fixedOutputDir) {
      if (ensureBatch) mkdirSync(tab.fixedOutputDir, { recursive: true });
      return tab.fixedOutputDir;
    }
    const base = (this.settings.outputDir || '').trim();
    if (!base) return '';
    const mode = this.getBatchMode();
    if (mode === 'none') return base;
    if (ensureBatch && !this.settings.currentBatchSubdir) {
      this.ensureActiveBatchDir();
    }
    if (this.settings.currentBatchSubdir) {
      return join(base, this.settings.currentBatchSubdir);
    }
    return base;
  }

  private getTodaySearchRoots(): string[] {
    const base = String(this.settings.outputDir || '').trim();
    if (!base || !existsSync(base)) return [];
    const date = new Date();
    const today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    if (this.getBatchMode() === 'none') return [base];
    const roots: string[] = [];
    const dateDir = join(base, today);
    if (existsSync(dateDir)) roots.push(dateDir);
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory() && (entry.name.startsWith(`${today}_第`) || entry.name.startsWith(`${today}-第`))) roots.push(join(base, entry.name));
      }
    } catch { }
    return roots;
  }

  private getVkBatchesForTab(tab: FlowTaskTab = this.getActiveTab()): Array<{ path: string; name: string; groups: string[] }> {
    const rowVkDirs = new Set<string>();
    for (const row of tab.rows) {
      for (const p of [row.outputPath, ...(row.outputPaths || [])]) {
        const clean = String(p || '').trim();
        if (!clean) continue;
        const parts = clean.split(/[/\\]/);
        const idx = parts.lastIndexOf('VK推送批次');
        if (idx >= 0 && idx + 1 < parts.length) {
          const batchDir = parts.slice(0, idx + 2).join(sep);
          if (batchDir) rowVkDirs.add(resolve(batchDir));
        }
      }
    }
    const hasDedicated = Boolean(tab.fixedOutputDir || tab.currentBatchSubdir || this.getBatchMode() === 'none');
    const effDir = hasDedicated ? this.getEffectiveOutputDirForTab(tab, false) : '';
    const normEffDir = effDir ? resolve(effDir) : '';
    const normBase = this.settings.outputDir ? resolve(String(this.settings.outputDir).trim()) : '';
    return this.getVkBatches().filter((batch) => {
      const resolvedBatch = resolve(batch.path);
      if (rowVkDirs.has(resolvedBatch)) return true;
      if (!normEffDir) return false;
      if (this.getBatchMode() !== 'none' && normBase && normEffDir === normBase) return false;
      return dirname(dirname(resolvedBatch)) === normEffDir;
    });
  }

  getVkBatchGroups(): string[] {
    return [...new Set(this.getVkBatchesForTab().flatMap((batch) => batch.groups))];
  }

  private vkBatchesCache: { dir: string; ts: number; data: Array<{ path: string; name: string; groups: string[] }> } | null = null;

  private invalidateVkBatchesCache() {
    this.vkBatchesCache = null;
  }

  getVkBatches(forceRefresh = false): Array<{ path: string; name: string; groups: string[] }> {
    const baseDir = String(this.settings.outputDir || '').trim();
    if (!baseDir) return [];
    const nowTs = Date.now();
    if (!forceRefresh && this.vkBatchesCache && this.vkBatchesCache.dir === baseDir && nowTs - this.vkBatchesCache.ts < 5000) {
      return this.vkBatchesCache.data;
    }
    const batches: Array<{ path: string; name: string; groups: string[] }> = [];
    const walk = (dir: string) => {
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || ['不合格淘汰', '_旧视频回收站', '_auto_edit', '不合格'].includes(entry.name)) continue;
          const path = join(dir, entry.name);
          if (entry.name === 'VK推送批次') {
            for (const batch of readdirSync(path, { withFileTypes: true })) {
              if (!batch.isDirectory()) continue;
              const batchPath = join(path, batch.name);
              const groups = readdirSync(batchPath, { withFileTypes: true }).filter((group) => group.isDirectory() && !group.name.startsWith('.')).map((group) => group.name);
              batches.push({ path: batchPath, name: `${basename(dir)} / ${batch.name}`, groups });
            }
          } else walk(path);
        }
      } catch { }
    };
    walk(baseDir);
    const sorted = batches.sort((a, b) => b.name.localeCompare(a.name, 'zh-CN', { numeric: true }));
    this.vkBatchesCache = { dir: baseDir, ts: nowTs, data: sorted };
    return sorted;
  }

  private indexTodayVideos(): Map<string, string[]> {
    const files = new Map<string, string[]>();
    const catalog = this.getTaskMediaCatalog();
    for (const row of this.data.rows) {
      const versions = catalog.videos.filter((v) => v.rowIds.includes(row.id)).sort((a, b) => b.mtimeMs - a.mtimeMs);
      row.outputPaths = versions.map((v) => v.path);
      if (versions.length) files.set(outputFileName(row.groupName).normalize('NFC').toLowerCase(), [versions[0].path]);
    }
    return files;
  }

  /** 获取某一行在指定批次目录下实际存在的全部有效视频版本路径（排除不合格与回收站） */
  private getValidRowOutputPaths(row: FlowRow, tabOutDir?: string, catalogPaths?: string[]): string[] {
    const candidates: string[] = [];
    if (Array.isArray(catalogPaths)) candidates.push(...catalogPaths);
    if (Array.isArray(row.outputPaths)) candidates.push(...row.outputPaths);
    if (row.outputPath) candidates.push(row.outputPath);
    if (tabOutDir) {
      const gen = isGenerated(tabOutDir, row.groupName);
      if (gen) candidates.push(gen);
    }
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const raw of candidates) {
      const p = String(raw || '').trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (p.split(/[/\\]/).some((part) => excludedMediaDirs.has(part))) continue;
      try {
        if (existsSync(p) && statSync(p).size > 0) valid.push(p);
      } catch { }
    }
    return valid;
  }

  /** 扫描某个任务标签对应的批次目录，精确同步每一行已有的多版本成片列表 */
  private syncTabMultiRoundVersions(tab: FlowTaskTab, tabOutDir?: string): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const roots = [tabOutDir || this.getEffectiveOutputDirForTab(tab, false), ...(tab.mediaRoots || [])].filter(
      (d): d is string => Boolean(d && existsSync(d)),
    );
    const catalog = roots.length ? scanMediaCatalog(roots, tab.rows) : { videos: [] as Array<{ path: string; rowIds: string[]; mtimeMs: number }> };
    for (const r of tab.rows) {
      const catPaths = catalog.videos
        .filter((v) => v.rowIds.includes(r.id))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .map((v) => v.path);
      const valid = this.getValidRowOutputPaths(r, tabOutDir, catPaths);
      r.outputPaths = valid;
      map.set(r.id, valid);
    }
    return map;
  }

  // 审核标记沿用最近一次扫描的文件集合；刷新、归位等操作仍重新扫描。
  private reviewPathsByTab = new Map<string, Set<string>>();

  private getTaskMediaCatalog(extraRoots: string[] = []) {
    const tab = this.getActiveTab();
    const dedicatedDir = tab.fixedOutputDir || (tab.currentBatchSubdir && this.settings.outputDir ? join(this.settings.outputDir, tab.currentBatchSubdir) : '');
    const roots = [...new Set([...(dedicatedDir ? [dedicatedDir, ...(tab.mediaRoots || [])] : [this.settings.outputDir || '', ...(this.data.linkedMediaRoots || []), ...this.data.rows.flatMap((r) => r.outputPath ? [dirname(r.outputPath)] : [])]), ...extraRoots].filter(Boolean))];
    const catalog = scanMediaCatalog(roots, this.data.rows);
    this.reviewPathsByTab.set(tab.id, new Set(catalog.videos.map((video) => video.path)));
    for (const [path, status] of Object.entries(this.data.mediaReviewStatuses || {})) {
      if (status === null) delete catalog.statuses[path];
      else catalog.statuses[path] = status;
    }
    return catalog;
  }

  bindTaskOutputDir(folder: string) {
    const tab = this.getActiveTab();
    if (tab.running || this.slots.size) throw new Error('请先停止生成后再绑定任务目录');
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('任务目录不存在');
    tab.fixedOutputDir = folder;
    tab.mediaRoots = [];
    tab.currentBatchSubdir = relative(this.settings.outputDir, folder);
    tab.name = basename(folder);
    this.settings.currentBatchSubdir = tab.currentBatchSubdir;
    this.settings.outputBatchMode = 'flat_date_batch';
    const catalog = scanMediaCatalog([folder], this.data.rows);
    for (const row of this.data.rows) {
      const versions = catalog.videos.filter((video) => video.rowIds.includes(row.id)).sort((a,b) => b.mtimeMs - a.mtimeMs);
      row.outputPaths = versions.map((v) => v.path);
      row.outputPath = versions[0]?.path;
      if (!versions.length && ['done', 'generated'].includes(row.status)) {
        const rejClip = this.findRejectedClipForRow(folder, row);
        if (rejClip) {
          row.rejectedOutputPath = rejClip;
          row.reviewStatus = 'reject';
        } else {
          row.status = 'pending';
        }
      }
    }
    Object.assign(this.data.mediaReviewStatuses ||= {}, catalog.statuses);
    this.refreshGenerated();
    this.save(true);
    this.emit();
    return this.getState();
  }

  private remapMediaPath(from: string, to: string, status?: 'pass' | 'usable' | 'reject') {
    this.data.mediaReviewStatuses ||= {};
    const oldStatus = status || this.data.mediaReviewStatuses[from];
    this.data.mediaReviewStatuses[from] = null;
    if (oldStatus) this.data.mediaReviewStatuses[to] = oldStatus;
    for (const set of this.reviewPathsByTab.values()) {
      if (set.delete(from)) set.add(to);
    }
    for (const tab of this.ensureTaskTabs()) for (const row of tab.rows) {
      if (row.outputPath === from) row.outputPath = to;
      if (row.outputPaths) row.outputPaths = row.outputPaths.map((p) => p === from ? to : p);
      migrateVideoPromptPath(row, from, to);
    }
    for (const row of this.data.rows) {
      if (row.outputPath === from) row.outputPath = to;
      migrateVideoPromptPath(row, from, to);
    }
    this.save(true);
  }

  organizeTaskMedia(execute = false, suiteNames?: string[], sourceRoot?: string) {
    if (this.running && execute) throw new Error('请先停止生成，再整理成片');
    const catalog = this.getTaskMediaCatalog(sourceRoot ? [sourceRoot] : []);
    if (sourceRoot) catalog.videos = catalog.videos.filter((video) => video.path.startsWith(sourceRoot.replace(/\/+$/, '') + '/'));
    const root = this.ensureActiveBatchDir();
    if (!root) throw new Error('请先设置视频保存位置');
    let moved = 0;
    const plan = catalog.videos.map((video) => {
      const row = this.data.rows.find((r) => video.rowIds.includes(r.id))!;
      const selected = video.path.split(/[/\\]/).includes('已选素材');
      const targetDir = join(root, groupFolderName(row.groupName), ...(selected ? ['已选素材'] : []));
      return { video, targetDir };
    }).filter(({ video, targetDir }) => !video.path.split(/[/\\]/).includes('VK推送批次') && dirname(video.path) !== targetDir && (!suiteNames || suiteNames.includes(groupFolderName(this.data.rows.find((r) => video.rowIds.includes(r.id))!.groupName))));
    if (execute) {
      for (const { video, targetDir } of plan) {
        mkdirSync(targetDir, { recursive: true });
        const ext = extname(video.path);
        const name = basename(video.path, ext).replace(/\s+\(\d+\)$/, '');
        let dest = join(targetDir, basename(video.path));
        for (let i = 1; existsSync(dest); i++) dest = join(targetDir, `${name} (${i})${ext}`);
        // 移动成功后逐条保存映射，便于中途失败后再次执行。
        try { renameSync(video.path, dest); } catch (error: any) {
          if (error?.code !== 'EXDEV') throw error;
          copyFileSync(video.path, dest);
          unlinkSync(video.path);
        }
        this.remapMediaPath(video.path, dest, catalog.statuses[video.path]);
        moved++;
      }
      Object.assign(this.data.mediaReviewStatuses ||= {}, catalog.statuses);
      for (const { video } of plan) this.data.mediaReviewStatuses![video.path] = null;
      this.refreshGenerated();
      this.save(true);
      this.emit();
    }
    return { count: plan.length, moved, root, total: catalog.videos.length };
  }


  /** 手动新建下一个批次文件夹（以当前时间为新批次号） */
  createNewBatchFolder(): { batchSubdir: string; fullPath: string } {
    throw new Error('任务目录已固定；新批次请新增任务标签');
  }

  /** 当用户切换「日期/批次（双层）」与「日期-批次（单层）」模式时，自动将当前批次文件夹同步迁移为对应层级结构 */
  private convertCurrentBatchSubdirForMode(nextMode: 'date_batch' | 'flat_date_batch' | 'none') {
    const base = (this.settings.outputDir || '').trim();
    const curSub = (this.settings.currentBatchSubdir || '').trim();
    if (!base || !curSub || nextMode === 'none') return;
    const oldFull = join(base, curSub);
    if (!existsSync(oldFull)) {
      this.settings.currentBatchSubdir = '';
      return;
    }
    let nextSub = curSub;
    if (nextMode === 'flat_date_batch' && curSub.includes('/')) {
      nextSub = curSub.replace(/\//g, '_');
    } else if (nextMode === 'date_batch' && !curSub.includes('/')) {
      const m = curSub.match(/^(\d{4}-\d{2}-\d{2})[_-](.+)$/);
      if (m) nextSub = `${m[1]}/${m[2]}`;
    }
    if (nextSub === curSub) return;
    const newFull = join(base, nextSub);
    try {
      mkdirSync(dirname(newFull), { recursive: true });
      renameSync(oldFull, newFull);
      // 若原日期父目录已空则顺手清理
      if (curSub.includes('/')) {
        const oldParent = dirname(oldFull);
        try {
          if (oldParent !== base && readdirSync(oldParent).filter((n) => !n.startsWith('.')).length === 0) {
            rmdirSync(oldParent);
          }
        } catch { }
      }
      this.rewriteBatchPaths(oldFull, newFull);
      this.settings.currentBatchSubdir = nextSub;
      this.log(`📂 已将当前批次目录结构切换为：${nextSub}`, 'success');
    } catch (e) {
      console.warn('[FlowPool] convertCurrentBatchSubdirForMode error:', e);
    }
  }

  /** 更新任务表 row.outputPath 以及批次内 review.json 的路径前缀 */
  private rewriteBatchPaths(oldPrefixDir: string, newPrefixDir: string) {
    const normOld = oldPrefixDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    const normNew = newPrefixDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
    for (const r of this.data.rows) {
      if (r.outputPath) {
        const p = r.outputPath.replace(/\\/g, '/');
        if (p.startsWith(normOld)) {
          r.outputPath = normNew + p.slice(normOld.length);
        }
      }
    }
    // 同步更新该批次下所有 审核批次_*/review.json 的文件路径 key
    try {
      for (const ent of readdirSync(newPrefixDir, { withFileTypes: true })) {
        if (ent.isDirectory() && /^审核批次[_-]/u.test(ent.name)) {
          const revFile = join(newPrefixDir, ent.name, 'review.json');
          if (existsSync(revFile)) {
            const raw = JSON.parse(readFileSync(revFile, 'utf-8'));
            if (raw && typeof raw === 'object') {
              raw.root = newPrefixDir;
              if (raw.statuses && typeof raw.statuses === 'object') {
                const nextSt: Record<string, any> = {};
                for (const [k, v] of Object.entries(raw.statuses)) {
                  const nk = k.replace(/\\/g, '/');
                  nextSt[nk.startsWith(normOld) ? normNew + nk.slice(normOld.length) : k] = v;
                }
                raw.statuses = nextSt;
              }
              writeFileSync(revFile, JSON.stringify(raw, null, 2), 'utf-8');
            }
          }
        }
      }
    } catch { }
  }

  /**
   * 将总保存目录（outputDir）根下散落的当前任务套文件夹（及 _旧视频回收站、审核批次_*）
   * 自动整理归入「日期/批次（按开始时间）」文件夹中，并同步更新 row.outputPath 与审核记录路径
   */
  organizeCurrentBatchToSubdir(targetSubdir?: string): { movedFolders: number; batchSubdir: string; fullPath: string } {
    const fixed = this.getActiveTab().fixedOutputDir;
    if (fixed) {
      if (targetSubdir && resolve(this.settings.outputDir, targetSubdir) !== resolve(fixed)) {
        throw new Error('当前任务已绑定固定目录；新批次请新增任务标签');
      }
      return { movedFolders: 0, batchSubdir: this.getActiveTab().currentBatchSubdir || '', fullPath: fixed };
    }
    const base = (this.settings.outputDir || '').trim();
    if (!base || !existsSync(base)) throw new Error('请先选择有效的视频保存文件夹');
    if (this.getBatchMode() === 'none') {
      return { movedFolders: 0, batchSubdir: '', fullPath: base };
    }

    const normSuite = (s: string) =>
      String(s || '')
        .trim()
        .toLowerCase();

    const activeSuiteFolders = new Set<string>();
    const activeNormSuites = new Set<string>();
    for (const r of this.data.rows) {
      const folder = groupFolderName(r.groupName);
      if (folder) {
        activeSuiteFolders.add(folder);
        activeNormSuites.add(normSuite(folder));
      }
      if (r.outputPath) {
        const outParent = basename(dirname(r.outputPath));
        if (outParent && outParent !== basename(base)) {
          activeSuiteFolders.add(outParent);
          activeNormSuites.add(normSuite(outParent));
        }
      }
    }

    // 扫描根目录，看看是否有散落的当前任务套文件夹或审核批次文件夹
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      return { movedFolders: 0, batchSubdir: this.settings.currentBatchSubdir || '', fullPath: this.getEffectiveOutputDir(false) };
    }

    // 如果还没有指定批次号，优先从根目录已有的 审核批次_YYYY-MM-DD-HH-mm 提取开始时间作为第1批时间
    let inferredDate: string | undefined;
    let inferredTime: string | undefined;
    for (const ent of entries) {
      if (ent.isDirectory()) {
        const m = ent.name.match(/^审核批次[_-](\d{4}-\d{2}-\d{2})[_-](\d{2}-\d{2})/);
        if (m) {
          inferredDate = m[1];
          inferredTime = m[2];
          break;
        }
      }
    }

    const sub =
      targetSubdir ||
      this.settings.currentBatchSubdir ||
      this.buildNewBatchSubdir(Date.now(), inferredDate, inferredTime);
    this.settings.currentBatchSubdir = sub;
    const batchFullDir = join(base, sub);
    mkdirSync(batchFullDir, { recursive: true });

    const topProtectedSegment = sub.split('/')[0];
    const foldersToMove: string[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      if (ent.name === topProtectedSegment) continue;
      // 跳过已经是日期文件夹（如 2026-11-07）或单层日期-批次文件夹（如 2026-11-07_第1批_09-22）
      if (/^\d{4}-\d{2}-\d{2}$/.test(ent.name) || /^\d{4}-\d{2}-\d{2}[_-]第\d+批/.test(ent.name)) continue;

      const isTaskSuite =
        activeSuiteFolders.has(ent.name) || activeNormSuites.has(normSuite(ent.name));
      const isAuxFolder =
        ent.name === '_旧视频回收站' ||
        ent.name === '已选素材' ||
        /^审核批次[_-]/u.test(ent.name);

      if (isTaskSuite || isAuxFolder) {
        foldersToMove.push(ent.name);
      }
    }

    let movedFolders = 0;
    for (const folderName of foldersToMove) {
      const srcDir = join(base, folderName);
      const dstDir = join(batchFullDir, folderName);
      if (srcDir === dstDir) continue;
      try {
        if (!existsSync(dstDir)) {
          renameSync(srcDir, dstDir);
        } else {
          // 如果目标批次下已有同名文件夹，把里面的文件合并过去
          for (const child of readdirSync(srcDir)) {
            const cSrc = join(srcDir, child);
            const cDst = join(dstDir, child);
            if (!existsSync(cDst)) renameSync(cSrc, cDst);
          }
          try {
            if (readdirSync(srcDir).length === 0) rmdirSync(srcDir);
          } catch { }
        }
        movedFolders++;
      } catch (e) {
        console.warn('[FlowPool] move folder to batch dir failed:', srcDir, e);
      }
    }

    if (movedFolders > 0) {
      this.rewriteBatchPaths(base, batchFullDir);
      this.save(true);
      this.log(`🧹 已将根目录 ${movedFolders} 个文件夹整理归入批次目录：${sub}`, 'success');
      this.emit();
    } else {
      this.save(true);
    }

    return { movedFolders, batchSubdir: sub, fullPath: batchFullDir };
  }

  /** 启动时自动检查：若根目录存在当前任务表散落的套文件夹，自动归入日期/批次目录 */
  private autoOrganizeIfScattered() {
    const base = (this.settings.outputDir || '').trim();
    if (!base || !existsSync(base) || this.getBatchMode() === 'none' || !this.data.rows.length) return;
    const normSuite = (s: string) =>
      String(s || '')
        .trim()
        .toLowerCase();
    const activeSuiteFolders = new Set<string>();
    const activeNormSuites = new Set<string>();
    for (const r of this.data.rows) {
      const f = groupFolderName(r.groupName);
      if (f) {
        activeSuiteFolders.add(f);
        activeNormSuites.add(normSuite(f));
      }
    }
    const entries = readdirSync(base, { withFileTypes: true });
    const hasScatteredSuite = entries.some(
      (e) =>
        e.isDirectory() &&
        !/^\d{4}-\d{2}-\d{2}/.test(e.name) &&
        (activeSuiteFolders.has(e.name) || activeNormSuites.has(normSuite(e.name))),
    );
    if (hasScatteredSuite) {
      this.organizeCurrentBatchToSubdir();
    }
  }

  /** 确保当前任务批次已拥有「日期/批次」保存目录（开始生成任务时自动调用） */
  private ensureActiveBatchDir(): string {
    const tab = this.getActiveTab();
    if (tab.fixedOutputDir) { mkdirSync(tab.fixedOutputDir, { recursive: true }); return tab.fixedOutputDir; }
    const base = (this.settings.outputDir || '').trim();
    if (!base || this.getBatchMode() === 'none') return base;
    if (!this.settings.currentBatchSubdir) {
      this.settings.currentBatchSubdir = this.buildNewBatchSubdir();
      this.save(true);
      this.log(`📂 已按开始时间创建本批任务保存目录：${this.settings.currentBatchSubdir}`, 'success');
    }
    const full = join(base, this.settings.currentBatchSubdir);
    mkdirSync(full, { recursive: true });
    tab.fixedOutputDir = full;
    this.save(true);
    return full;
  }

  // ───────────────────────────── 表格 / 设置操作（供 IPC 调用）

  updateSettings(patch: Partial<FlowPoolSettings>) {
    const prevMaterialDir = this.settings.materialDir;
    const prevOutputDir = this.settings.outputDir;
    const prevKind = this.normalizeKind(this.settings.workbenchKind);
    const nextKind = patch.workbenchKind ? this.normalizeKind(patch.workbenchKind) : prevKind;
    const hasExplicitPoolPatch =
      patch.accountIds !== undefined ||
      patch.enabledGroups !== undefined ||
      patch.excludedGroups !== undefined ||
      patch.accountBatches !== undefined ||
      patch.activeBatchId !== undefined ||
      patch.lastLaunchedAccountId !== undefined;
    if (prevKind !== nextKind) {
      this.saveTopLevelPoolToKind(prevKind);
    }
    this.data.settings = { ...DEFAULT_FLOW_POOL_SETTINGS, ...this.settings, ...patch };
    if (prevKind !== nextKind && !hasExplicitPoolPatch) {
      this.loadKindPoolToTopLevel(nextKind);
    } else {
      this.saveTopLevelPoolToKind(nextKind);
    }
    if ((this.data.settings.maxRetries || 0) < 3) {
      this.data.settings.maxRetries = 3;
    }
    this.data.settings.enterFlowTimeoutSec =
      this.data.settings.enterFlowTimeoutSec == null || isNaN(Number(this.data.settings.enterFlowTimeoutSec))
        ? 90
        : Math.max(0, Math.min(3600, Math.floor(Number(this.data.settings.enterFlowTimeoutSec))));
    this.data.settings.autoCloseInvalidAccount = this.data.settings.autoCloseInvalidAccount !== false;
    this.data.settings.generateRounds = Math.max(1, Math.min(10, Math.floor(Number(this.data.settings.generateRounds) || 1)));
    this.data.settings.multiRoundMode = this.data.settings.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round';
    this.settings.outputBatchMode = 'flat_date_batch';
    if (this.getActiveTab().fixedOutputDir) this.settings.currentBatchSubdir = relative(this.settings.outputDir, this.getActiveTab().fixedOutputDir!);
    if (patch.materialDir !== undefined && patch.materialDir !== prevMaterialDir && this.data.rows.length) {
      findAssets(this.data.rows, this.settings.materialDir);
    }
    if (patch.outputDir !== undefined && patch.outputDir !== prevOutputDir && this.data.rows.length) {
      if (!this.getActiveTab().fixedOutputDir) this.settings.currentBatchSubdir = '';
      // 文件归位由用户显式触发。
      this.refreshGenerated();
    }
    if (this.running && Array.isArray(patch.accountIds)) {
      const curKindIds = this.getAccountIdsForKind(nextKind);
      for (const id of curKindIds) {
        if (!this.accountStates[id]) {
          const cd = this.getAccountCooldownStatus(id, nextKind);
          if (cd.refreshedSinceExhausted) {
            if (nextKind === 'image') this.record(id).imageExhaustedAt = undefined;
            else if (nextKind === 'gpt_image') { this.record(id).gptQuotaResetAt = undefined; this.record(id).gptQuotaResetHint = undefined; }
            else if (nextKind === 'dola_video') { this.record(id).dolaExhaustedUtcDay = undefined; this.record(id).dolaPoints = null; }
            else if (nextKind === 'rh_video') this.record(id).rhExhaustedAt = undefined;
            else this.record(id).exhaustedAt = undefined;
          }
          if (cd.inCooldown) {
            this.accountStates[id] = { state: 'cooldown', message: cd.message };
          } else {
            this.accountStates[id] = { state: 'queued' };
          }
        }
      }
      const activePoolUnion = new Set<number>(curKindIds);
      for (const tab of this.ensureTaskTabs()) {
        if (tab.running) {
          for (const id of this.getAccountIdsForKind(this.getTabKind(tab))) {
            activePoolUnion.add(id);
          }
        }
      }
      for (const idStr of Object.keys(this.accountStates)) {
        const id = Number(idStr);
        if (!activePoolUnion.has(id) && !this.slots.has(id) && (this.accountStates[id]?.state === 'queued' || this.accountStates[id]?.state === 'cooldown')) {
          delete this.accountStates[id];
        }
      }
    }
    const activeTabForRounds = this.getActiveTab();
    if (activeTabForRounds.running && (patch.generateRounds !== undefined || patch.multiRoundMode !== undefined)) {
      const nextRounds = this.data.settings.generateRounds || 1;
      const nextMode = this.data.settings.multiRoundMode || 'by_round';
      activeTabForRounds.targetRounds = nextRounds;
      activeTabForRounds.multiRoundMode = nextMode;
      activeTabForRounds.currentRound = Math.min(Math.max(1, activeTabForRounds.currentRound || 1), nextRounds);
      const targetSet =
        Array.isArray(activeTabForRounds.activeTargetRowIds) && activeTabForRounds.activeTargetRowIds.length > 0
          ? new Set(activeTabForRounds.activeTargetRowIds)
          : null;
      for (const r of activeTabForRounds.rows) {
        if (targetSet && !targetSet.has(r.id)) continue;
        r.roundTarget = nextRounds;
        if (
          r.status === 'pending' &&
          !r.forceRegenerate &&
          (r.roundDone || 0) >= nextRounds &&
          r.outputPath &&
          existsSync(r.outputPath)
        ) {
          r.status = 'done';
          r.message = '';
        } else if (
          nextMode === 'by_clip' &&
          (r.status === 'done' || r.status === 'generated') &&
          r.imagePath &&
          r.prompt &&
          r.groupName &&
          (r.roundDone || 0) < nextRounds
        ) {
          r.status = 'pending';
          r.forceRegenerate = false;
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.failedAccountIds = [];
          r.uploadFailedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = `已完成 ${r.roundDone || 1}/${nextRounds} 遍，待继续生成…`;
        }
      }
      this.tryAdvanceMultiRoundTabs();
      if (this.running) setTimeout(() => this.tick(), 50);
    }
    if (patch.forceUseAccounts === true) {
      // 开启「强制使用」：立刻解除所有已冷却/耗尽/跳过账号的锁定，运行中自动秒拉起
      const unlockIds = new Set<number>([
        ...this.getAccountIdsForKind(nextKind),
        ...Object.keys(this.accountStates).map(Number),
      ]);
      let unlocked = 0;
      for (const id of unlockIds) {
        if (!Number.isFinite(id) || this.slots.has(id)) continue;
        const st = this.accountStates[id]?.state;
        if (st === 'cooldown' || st === 'exhausted' || st === 'skipped' || st === 'finished') {
          this.accountStates[id] = { state: 'queued', message: '⚡ 已强制解除冷却，等待启动' };
          unlocked++;
        }
      }
      if (unlocked > 0) {
        this.log(`⚡ 已开启「强制使用」：立即放行 ${unlocked} 个冷却/异常账号重新排队`, 'info');
      }
      if (this.running && !this.paused) {
        setTimeout(() => this.tick(), 50);
      }
    }
    if (patch.imageUploadCompressMode !== undefined) {
      const m = this.data.settings.imageUploadCompressMode || 'original';
      if (m === 'original') {
        this.slowUploadJpgUntil = 0;
        this.slowUploadRefStems.clear();
        this.log('🖼 参考图上传格式已切回「原图直传」（下一批起生效）', 'info');
      } else if (m === 'auto_on_slow') {
        this.log('⚡ 参考图上传格式已设为「平时原图 · 慢网自动转 JPG」（遇上传超时自动对 >700KB 大 PNG 转 92% JPG 副本提速 20 分钟，源图不变）', 'info');
      } else if (m === 'always_jpg') {
        this.log('🗜 参考图上传格式已切换为「弱网加速 · 大图转 92% JPG」（下一批起 >700KB PNG 上传副本自动转 92% JPG，源图不变）', 'info');
      }
    }
    this.save();
    this.emit(patch.forceUseAccounts !== undefined);
    return this.settings;
  }

  /** 粘贴表格：mode=replace 覆盖，append 追加（粘贴后自动全盘查找素材 + 检测已生成） */
  setRows(
    rows: Array<
      Pick<FlowRow, 'imageName' | 'groupName' | 'prompt'> & {
        endImageName?: string;
        extraImageNames?: string[];
        mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES';
        spokenScript?: string;
      }
    >,
    mode: 'replace' | 'append',
    opts?: { keepOldVideo?: boolean; preserveSpokenScript?: boolean; promptNote?: string },
  ) {
    const activeTab = this.getActiveTab();
    const activeKind = this.getTabKind(activeTab);
    const allowZeroRef = this.allowsZeroRefKind(activeKind);
    if (activeTab.running && mode === 'replace') {
      throw new Error(`当前标签「${activeTab.name}」正在运行中不能覆盖表格，请先停止本标签，或点上方「+ 新建任务」在新的任务标签中粘贴`);
    }
    const sameTasks =
      rows.length === this.data.rows.length &&
      rows.every(
        (r, i) =>
          r.groupName === this.data.rows[i]?.groupName &&
          r.imageName === this.data.rows[i]?.imageName &&
          String(r.endImageName || '').trim() === String(this.data.rows[i]?.endImageName || '').trim(),
      );
    const keepBatchOutput = mode === 'replace' && (sameTasks || Boolean(activeTab.fixedOutputDir) || this.getBatchMode() === 'none');
    if (mode === 'replace' && !sameTasks && !activeTab.fixedOutputDir && this.getBatchMode() !== 'none') {
      // 尚未绑定的标签可重新分配目录；已经绑定的标签始终沿用固定目录。
      this.settings.currentBatchSubdir = '';
      activeTab.currentBatchSubdir = '';
    }
    const prevByGroup = new Map<string, FlowRow>();
    const dupGroups = new Set<string>();
    if (keepBatchOutput) {
      for (const old of this.data.rows) {
        const gk = String(old.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase();
        if (!gk) continue;
        if (prevByGroup.has(gk)) dupGroups.add(gk);
        else prevByGroup.set(gk, old);
      }
    }
    const prevOutDir = keepBatchOutput ? this.getEffectiveOutputDirForTab(activeTab, false) : '';
    const stamp = now().toString(36);
    const fresh: FlowRow[] = rows.map((r, i) => {
      const explicitScript = String(r.spokenScript || '').trim();
      const nextImgName = String(r.imageName || '').trim();
      const nextEndImgName = String(r.endImageName || '').trim();
      const nextExtraImgNames = Array.isArray(r.extraImageNames)
        ? r.extraImageNames.map((n) => String(n || '').trim()).filter(Boolean)
        : [];
      const nextGroupName = String(r.groupName || '').trim();
      const nextPrompt = String(r.prompt || '').trim();
      const nextRowMode = r.mode === 'VIDEO_FRAMES' || r.mode === 'VIDEO_REFERENCES' ? r.mode : undefined;
      const baseRow: FlowRow = {
        id: `${stamp}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        tabId: activeTab.id,
        imageName: nextImgName,
        ...(nextEndImgName ? { endImageName: nextEndImgName } : {}),
        ...(nextExtraImgNames.length ? { extraImageNames: nextExtraImgNames } : {}),
        ...(nextRowMode ? { mode: nextRowMode } : {}),
        groupName: nextGroupName,
        prompt: nextPrompt,
        ...(explicitScript ? { spokenScript: explicitScript } : {}),
        status: 'pending',
        attempts: 0,
      };
      if (keepBatchOutput) {
        const gk = nextGroupName.replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim().toLowerCase();
        const oldRow = sameTasks ? this.data.rows[i] : (gk && !dupGroups.has(gk) ? prevByGroup.get(gk) : undefined);
        if (oldRow) {
          // 继承并延续描述词版本历史（V1 -> V2 -> V3）与已生成的视频归属映射
          ensureRowPromptVersions(oldRow);
          if (oldRow.promptVersions?.length) {
            baseRow.promptVersions = oldRow.promptVersions.map((v) => ({ ...v }));
          }
          baseRow.activePromptVersion = oldRow.activePromptVersion;
          if (oldRow.videoPromptVersions) {
            baseRow.videoPromptVersions = { ...oldRow.videoPromptVersions };
          }
          if (!nextRowMode && oldRow.mode) {
            baseRow.mode = oldRow.mode;
          }
          if (!explicitScript && opts?.preserveSpokenScript && oldRow.spokenScript) {
            baseRow.spokenScript = oldRow.spokenScript;
          }
          if (typeof opts?.keepOldVideo === 'boolean') {
            baseRow.replaceOld = !opts.keepOldVideo;
          } else if (oldRow.replaceOld === false) {
            baseRow.replaceOld = false;
          }

          const promptDiff = Boolean(nextPrompt && nextPrompt !== String(oldRow.prompt || '').trim());
          if (promptDiff) {
            upsertRowPromptVersion(baseRow, nextPrompt, opts?.promptNote || '整批替换新版');
          }
          const imgDiff =
            Boolean(nextImgName && cleanImageBase(nextImgName) !== cleanImageBase(oldRow.imageName || '')) ||
            cleanImageBase(nextEndImgName) !== cleanImageBase(oldRow.endImageName || '');
          const hadVideo =
            oldRow.status === 'done' ||
            oldRow.status === 'generated' ||
            Boolean(oldRow.outputPath && existsSync(oldRow.outputPath)) ||
            Boolean(oldRow.rejectedOutputPath) ||
            Boolean(prevOutDir && isGenerated(prevOutDir, nextGroupName));
          if ((promptDiff || imgDiff) && (hadVideo || oldRow.forceRegenerate)) {
            baseRow.forceRegenerate = true;
            baseRow.outputPath = oldRow.outputPath;
            baseRow.outputPaths = oldRow.outputPaths;
            baseRow.rejectedOutputPath = oldRow.rejectedOutputPath;
            baseRow.regenCount = oldRow.regenCount;
            baseRow.lastSuccessAccountId = oldRow.lastSuccessAccountId || oldRow.accountId;
            baseRow.message =
              baseRow.replaceOld === false
                ? `🧬 已更新为 V${baseRow.activePromptVersion || 2} 新描述词，待重新生成（保留旧版视频对比）`
                : '✏️ 粘贴表格检测到描述词/素材已修改，待重新生成（会覆盖已有视频）';
          } else if (oldRow.forceRegenerate) {
            baseRow.forceRegenerate = true;
            baseRow.outputPath = oldRow.outputPath;
            baseRow.outputPaths = oldRow.outputPaths;
            baseRow.rejectedOutputPath = oldRow.rejectedOutputPath;
            baseRow.regenCount = oldRow.regenCount;
            baseRow.lastSuccessAccountId = oldRow.lastSuccessAccountId || oldRow.accountId;
            baseRow.message = oldRow.message || (baseRow.replaceOld === false ? '已标记重新生成（保留旧版视频对比）' : '已标记重新生成（会覆盖已有视频）');
          } else if (!promptDiff && !imgDiff && (oldRow.status === 'done' || oldRow.status === 'generated') && hadVideo) {
            // 若该行未改动内容且已有成片，保留其状态与路径，避免无谓退回 pending
            baseRow.status = oldRow.status;
            baseRow.outputPath = oldRow.outputPath;
            baseRow.outputPaths = oldRow.outputPaths;
            baseRow.regenCount = oldRow.regenCount;
            baseRow.reviewStatus = oldRow.reviewStatus;
            baseRow.lastSuccessAccountId = oldRow.lastSuccessAccountId || oldRow.accountId;
          }
        } else {
          ensureRowPromptVersions(baseRow);
        }
      } else {
        ensureRowPromptVersions(baseRow);
      }
      return baseRow;
    });
    this.data.rows = mode === 'replace' ? fresh : [...this.data.rows, ...fresh];
    activeTab.rows = this.data.rows;
    findAssets(fresh, this.settings.materialDir, allowZeroRef);
    if (mode !== 'replace' || this.getBatchMode() === 'none' || this.settings.currentBatchSubdir) {
      this.refreshGenerated(fresh);
    }
    this.save(true);
    this.emit(true);
    return { added: fresh.length, total: this.data.rows.length };
  }

  deleteRows(ids: string[]) {
    const set = new Set(ids);
    const busy = this.data.rows.filter((r) => set.has(r.id) && (r.status === 'assigned' || r.status === 'running'));
    if (busy.length) throw new Error(`有 ${busy.length} 行正在生成中，不能删除`);
    this.data.rows = this.data.rows.filter((r) => !set.has(r.id));
    this.save();
    this.emit();
  }

  findAssets() {
    const dir = this.settings.materialDir?.trim() || '';
    const tabKind = this.getTabKind(this.getActiveTab());
    const res = findAssets(this.data.rows, dir, this.allowsZeroRefKind(tabKind));
    this.save();
    this.log(`🔍 查找素材（${dir || '仅刷新已匹配图片'}）：共扫描 ${res.indexed} 张图片，匹配成功 ${res.found} 行，未找到 ${res.missing} 行`, res.missing ? 'warn' : 'success');
    this.emit();
    return { ...res, dir };
  }

  refreshImages() {
    const updated = refreshExistingImages(this.data.rows);
    if (updated > 0) {
      this.save();
      this.emit();
    }
    return { updated };
  }

  /** 查找某个任务行是否已有视频被移入「审核批次_统一记录/不合格」目录 */
  private findRejectedClipForRow(rootDir: string | undefined, r: FlowRow): string | undefined {
    if (r.rejectedOutputPath && existsSync(r.rejectedOutputPath)) {
      return r.rejectedOutputPath;
    }
    const baseDir = String(rootDir || this.getEffectiveOutputDir(false) || this.settings.outputDir || '').trim();
    if (!baseDir || !existsSync(baseDir)) return undefined;
    const suite = groupFolderName(r.groupName);
    const exactFile = outputFileName(r.groupName);
    const directCandidate = join(baseDir, '审核批次_统一记录', '不合格', suite, exactFile);
    if (existsSync(directCandidate)) return directCandidate;
    const targetKey = mediaKey(r.groupName);
    try {
      const rejSuiteDir = join(baseDir, '审核批次_统一记录', '不合格', suite);
      if (existsSync(rejSuiteDir)) {
        for (const ent of readdirSync(rejSuiteDir, { withFileTypes: true })) {
          if (ent.isFile() && /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(ent.name) && mediaKey(ent.name) === targetKey) {
            return join(rejSuiteDir, ent.name);
          }
        }
      }
    } catch { }
    return undefined;
  }

  private refreshGenerated(rows = this.data.rows, clearForceOnFound = false) {
    let n = 0;
    const todayVideos = this.indexTodayVideos();
    const dlDirs = [join(homedir(), 'Downloads')];
    const outDir = this.getEffectiveOutputDir(false);
    const tabs = this.ensureTaskTabs();
    for (const r of rows) {
      if (r.status === 'assigned' || r.status === 'running') continue;
      const ownerTab = r.tabId ? tabs.find((t) => t.id === r.tabId) : undefined;
      const isImgTab = this.isImageOutputKind(this.getTabKind(ownerTab || this.getActiveTab()));
      const waitingMoreRounds =
        Boolean(ownerTab?.running) &&
        (r.roundTarget || 1) > 1 &&
        (r.roundDone || 0) < (r.roundTarget || 1);
      // 已标记「重新生成」或正在等待下一轮生成的行保持待生成，不因为旧成片还在就改回「已生成」（手动点「检测已生成」时除外）
      if (!clearForceOnFound && (r.forceRegenerate || waitingMoreRounds) && r.status === 'pending') {
        if (!isImgTab) {
          const rowOutDir = (ownerTab ? this.getEffectiveOutputDirForTab(ownerTab, false) : outDir) || outDir;
          const rejClip = this.findRejectedClipForRow(rowOutDir, r);
          if (rejClip) r.rejectedOutputPath = rejClip;
        }
        continue;
      }
      const rowOutDir = (ownerTab ? this.getEffectiveOutputDirForTab(ownerTab, false) : outDir) || outDir;
      if (isImgTab) {
        const foundImgs = rowOutDir ? findGeneratedImagePaths(rowOutDir, r.groupName) : [];
        const pImg =
          (r.outputPath && existsSync(r.outputPath))
            ? r.outputPath
            : foundImgs[0] || (rowOutDir ? isGeneratedImage(rowOutDir, r.groupName) : null);
        if (pImg) {
          if (r.status !== 'done') r.status = 'generated';
          r.outputPath = pImg;
          r.outputPaths = foundImgs.length ? foundImgs : [pImg];
          r.forceRegenerate = false;
          if (r.message && /已标记重新生成|已手动停止|生成失败/.test(r.message)) r.message = '';
          n++;
        } else if (r.status === 'generated' || r.status === 'done') {
          r.status = 'pending';
          r.outputPath = undefined;
          r.outputPaths = undefined;
        }
        continue;
      }
      // 找回：插件已经下载完、但还没移到保存目录的视频（比如中途重启了 Hedra）
      const existingOut =
        (r.outputPath && existsSync(r.outputPath) && !r.outputPath.replace(/\\/g, '/').includes('/不合格/'))
          ? r.outputPath
          : ((todayVideos.get(outputFileName(r.groupName).normalize('NFC').toLowerCase()) || []).length === 1 ? todayVideos.get(outputFileName(r.groupName).normalize('NFC').toLowerCase())![0] : null);
      const existingRejClip = !existingOut ? this.findRejectedClipForRow(rowOutDir, r) : null;
      if (rowOutDir && (!r.forceRegenerate || clearForceOnFound) && !existingOut) {
        const searchDirs = existingRejClip ? [rowOutDir] : [rowOutDir, ...dlDirs];
        let stray = findDownloadedByName(searchDirs, outputFileName(r.groupName), [groupFolderName(r.groupName)]);
        if (!stray && existingRejClip) {
          const dlCandidate = findDownloadedByName(dlDirs, outputFileName(r.groupName), [groupFolderName(r.groupName)]);
          if (dlCandidate) {
            try {
              // 仅当下载文件夹里的同名视频比「不合格」里的旧片更新（确实是刚新生成的）时才找回，杜绝把淘汰前的下载夹旧副本误拉回！
              if (statSync(dlCandidate).mtimeMs > statSync(existingRejClip).mtimeMs + 2000) {
                stray = dlCandidate;
              }
            } catch { }
          }
        }
        if (stray) {
          try {
            const targetDir = ownerTab ? this.getEffectiveOutputDirForTab(ownerTab, true) : this.getEffectiveOutputDir(true);
            moveToOutput(stray, targetDir, r.groupName);
            this.log(`♻️ 找回已下载的视频：${outputFileName(r.groupName)}`, 'success');
          } catch { }
        }
      }
      const p =
        (r.outputPath && existsSync(r.outputPath) && !r.outputPath.replace(/\\/g, '/').includes('/不合格/'))
          ? r.outputPath
          : existingOut || (rowOutDir ? isGenerated(rowOutDir, r.groupName) : null);
      if (p) {
        if (r.status !== 'done') r.status = 'generated';
        if (!(r.outputPath && existsSync(r.outputPath))) r.outputPath = p;
        r.rejectedOutputPath = undefined;
        r.forceRegenerate = false;
        if (r.message && /已标记重新生成|没找到视频|未找到视频|已手动停止|生成失败|插件报告失败/.test(r.message)) {
          r.message = '';
        }
        n++;
      } else {
        const rejClip = this.findRejectedClipForRow(rowOutDir, r);
        if (rejClip) {
          r.rejectedOutputPath = rejClip;
          r.outputPath = undefined;
          r.reviewStatus = 'reject';
          if (r.status !== 'done' && (!r.forceRegenerate || clearForceOnFound)) {
            r.status = 'generated';
            r.forceRegenerate = false;
          }
          n++;
        } else if (r.status === 'generated' || r.status === 'done') {
          // 文件被删掉了 → 重新待生成
          r.status = 'pending';
          r.outputPath = undefined;
          r.rejectedOutputPath = undefined;
          r.reviewStatus = undefined;
        }
      }
    }
    try {
      this.syncRowsReviewStatus();
    } catch { }
    return n;
  }

  checkGenerated() {
    if (!this.settings.outputDir) throw new Error('请先选择视频保存文件夹');
    // 文件归位由用户显式触发。
    const n = this.refreshGenerated(this.data.rows, true);
    this.save();
    this.log(`📁 检测成片：输出目录里已存在 ${n} 个视频，启动时会自动跳过`);
    return { generated: n };
  }

  checkGeneratedInFolder(folder: string) {
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('所选文件夹不存在');
    this.data.linkedMediaRoots = [...new Set([...(this.data.linkedMediaRoots || []), folder])];
    if (this.getActiveTab().fixedOutputDir) this.getActiveTab().mediaRoots = [...new Set([...(this.getActiveTab().mediaRoots || []), folder])];
    const sourceCatalog = scanMediaCatalog([folder], this.data.rows);
    const matchedIds = new Set(sourceCatalog.videos.flatMap((video) => video.rowIds));
    const generated = this.refreshGenerated(this.data.rows.filter((row) => matchedIds.has(row.id)), true);
    this.save(true);
    this.emit();
    return { generated, ambiguous: 0 };
  }


  /** 重新生成：onlyFailed=true 时只重置失败行（同时自动把已有成片却被误标为待重新生成的行恢复为已完成）；否则重置指定行 */
  setReplaceOld(ids: string[], value: boolean) {
    const set = new Set(ids);
    for (const r of this.data.rows) if (set.has(r.id)) r.replaceOld = value;
    this.save();
    this.emit();
  }

  resetRows(ids: string[] | null, onlyFailed: boolean) {
    const set = ids ? new Set(ids) : null;
    let n = 0;
    const outDir = this.getEffectiveOutputDir(false);
    for (const r of this.data.rows) {
      if (set && !set.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') continue;
      const existingVideo =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (outDir ? isGenerated(outDir, r.groupName) : null);
      const existingRejected = this.findRejectedClipForRow(outDir, r);
      if (onlyFailed) {
        // 如果某行上一轮已经生成成功（硬盘已有成片），却被误标成了「待重新生成」（且并非因修改描述词/换图/打回而主动标记），点「只重跑失败」时自动恢复为已完成
        const intentionalEditOrReturn =
          Boolean(r.vkReturnState) ||
          /修改描述词|新描述词|已修改|更换.*图片|片段有问题|VideoKit/.test(r.message || '');
        if (r.status === 'pending' && r.forceRegenerate && existingVideo && !intentionalEditOrReturn) {
          r.status = 'done';
          r.outputPath = existingVideo;
          r.forceRegenerate = false;
          r.vkReturnState = undefined;
          r.message = '';
          continue;
        }
        if (r.status !== 'failed') continue;
        r.status = 'pending';
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadTimeoutAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.message = '';
        r.forceRegenerate = false;
        n++;
      } else {
        const isExplicitTarget = Boolean(set && set.size > 0);
        const hasVideo = r.status === 'done' || r.status === 'generated' || !!existingVideo || !!existingRejected || !!r.rejectedOutputPath;
        if (existingRejected && !r.rejectedOutputPath) r.rejectedOutputPath = existingRejected;
        if (!r.lastSuccessAccountId && r.accountId) r.lastSuccessAccountId = r.accountId;
        r.status = 'pending';
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadTimeoutAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.message = hasVideo ? '已标记重新生成（会覆盖已有视频）' : (isExplicitTarget ? '已标记为待重新生成' : '');
        r.forceRegenerate = hasVideo || isExplicitTarget;
        n++;
      }
    }
    this.save();
    this.emit();
    return { reset: n };
  }

  /** 取消「待重新生成」标记：若本地已有成片则直接恢复为「已完成」，若在「不合格」目录则恢复为「有片段但不合格」，否则仅清除强制重跑标记 */
  cancelRegenerate(ids: string[] | null) {
    const set = ids && ids.length ? new Set(ids) : null;
    let restored = 0;
    const outDir = this.getEffectiveOutputDir(false);
    for (const r of this.data.rows) {
      if (set && !set.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') {
        if (r.pendingRegenAfterRun) {
          r.pendingRegenAfterRun = false;
          restored++;
        }
        continue;
      }
      const isMarkedRegen = !!r.forceRegenerate || !!r.vkReturnState || /已标记重新生成|待重新生成|已修改|VideoKit 发回/.test(r.message || '');
      if (!isMarkedRegen) continue;
      const existingVideo =
        (r.outputPath && existsSync(r.outputPath) && !r.outputPath.replace(/\\/g, '/').includes('/不合格/'))
          ? r.outputPath
          : (outDir ? isGenerated(outDir, r.groupName) : null);
      const existingRejected = this.findRejectedClipForRow(outDir, r);
      r.forceRegenerate = false;
      r.pendingRegenAfterRun = false;
      r.vkReturnState = undefined;
      r.vkUpdatedPrompt = undefined;
      r.vkUpdatedImage = undefined;
      r.message = '';
      if (existingVideo) {
        r.status = 'done';
        r.outputPath = existingVideo;
      } else if (existingRejected) {
        r.status = 'generated';
        r.rejectedOutputPath = existingRejected;
        r.reviewStatus = 'reject';
      }
      restored++;
    }
    if (restored > 0) {
      this.save();
      this.emit();
    }
    return { restored };
  }

  /** Bridge returns are updates to original rows, never imports into the active tab. */
  private async returnProblemRowsToOriginalTasks(
    rows: VkReturnRow[], opts: {dryRun?: boolean; autoStart?: boolean; fromStart?: boolean},
  ): Promise<VkReturnReceipt> {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const plan = resolveVkReturnRows(tabs, getHedraSourceId(), rows);
    if (opts.dryRun) return {matchedCount: 0, addedCount: 0, updatedPromptCount: 0, ...plan};
    const matchedIds: string[] = [];
    const matches: VkReturnMatch[] = [];
    const unresolved = [...plan.unresolved];
    const byTab = new Map<string, string[]>();
    let updatedPromptCount = 0;
    let busyCount = 0;
    const returnedAt = Date.now();
    for (const match of plan.matches) {
      const tab = tabs.find(tab => tab.id === match.hedraOrigin.tabId)!;
      const row = tab.rows.find(row => row.id === match.hedraOrigin.rowId)!;
      const p = rows[match.requestIndex];
      // Do not replace the prompt/image of a task currently being generated.
      if (row.status === 'assigned' || row.status === 'running') {
        busyCount++;
        unresolved.push({requestIndex: match.requestIndex, reason: 'busy'});
        continue;
      }
      let rowPromptUpdated = false;
      const prompt = String(p.prompt || '').trim();
      if (prompt && prompt !== row.prompt && (!p.keepExistingPrompt || !row.prompt)) {
        upsertRowPromptVersion(row, prompt, 'VK打回改词');
        updatedPromptCount++;
        rowPromptUpdated = true;
      }
      const nextSpoken = String(p.spokenScript || '').trim();
      if (nextSpoken) {
        row.spokenScript = nextSpoken;
      } else if (rowPromptUpdated) {
        row.spokenScript = undefined;
      }
      let rowImageUpdated = false;
      const image = cleanImageBase(p.imageName || '');
      if (image && /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(image) && image !== row.imageName) {
        row.imageName = image;
        row.imagePath = undefined; row.flippedPath = undefined; row.uploadName = undefined;
        if (tab.materialDir) findAssets([row], tab.materialDir);
        rowImageUpdated = true;
      }
      row.tabId = tab.id;
      if (!row.lastSuccessAccountId && row.accountId) row.lastSuccessAccountId = row.accountId;
      row.status = 'pending'; row.forceRegenerate = true;
      row.vkReturnState = opts.autoStart ? 'running_regen' : 'pending_regen';
      row.vkReturnedAt = returnedAt;
      row.vkUpdatedPrompt = rowPromptUpdated;
      row.vkUpdatedImage = rowImageUpdated;
      row.attempts = 0; row.uploadAttempts = 0;
      row.uploadTimeoutAttempts = 0;
      row.uploadFailedAccountIds = []; row.failedAccountIds = [];
      row.accountId = undefined; row.accountEmail = undefined;
      row.message = '⚠️ VideoKit 发回原任务，待重新生成（会覆盖已有视频）';
      matchedIds.push(row.id); matches.push(match);
      const ids = byTab.get(tab.id) || []; ids.push(row.id); byTab.set(tab.id, ids);
    }
    if (matchedIds.length) {
      this.lastVkReturnReceipt = {
        ts: returnedAt,
        matchedIds: [...matchedIds],
        tabIds: [...byTab.keys()],
        updatedPromptCount,
        autoStart: Boolean(opts.autoStart),
      };
      this.save(true);
      this.emit();
    }
    let startedCount = 0;
    const startErrors: Array<{tabId: string; error: string}> = [];
    if (opts.autoStart) {
      const previousTabId = this.getActiveTab().id;
      let switchedTabId: string | undefined;
      try {
        for (const [tabId, ids] of byTab) {
          this.switchTaskTab(tabId); switchedTabId = tabId;
          try {
            await this.startSelected(ids, 'regenerate', opts.fromStart);
            startedCount += ids.length;
          } catch (error: any) {
            // The mark is durable even when generation cannot start (e.g. no accounts).
            startErrors.push({tabId, error: error?.message || String(error)});
          }
        }
      } finally {
        if (switchedTabId && this.getActiveTab().id === switchedTabId
          && this.ensureTaskTabs().some(tab => tab.id === previousTabId)) this.switchTaskTab(previousTabId);
      }
    }
    return {matchedCount: matchedIds.length, addedCount: 0, updatedPromptCount,
      matchedIds, matches, unresolved, startedCount, startErrors, busyCount};
  }

  /**
   * 粘贴问题片段表格 → 自动匹配当前表格中的任务并标记为「⚠️ 片段有问题，待重新生成」
   * （如果粘贴的数据中修改了图片名字或最终描述词，自动同步更新到对应任务，并支持一键直接开始重跑）
   */
  async markProblemRowsFromPaste(
    pastedRows: Array<{
      imageName?: string;
      endImageName?: string;
      extraImageNames?: string[];
      groupName?: string;
      prompt?: string;
      spokenScript?: string;
      suiteName?: string;
      keepExistingPrompt?: boolean;
    }>,
    opts?: {
      appendUnmatched?: boolean;
      autoStart?: boolean;
      fromStart?: boolean;
      keepOldVideo?: boolean;
      onlyChangedPrompts?: boolean;
      updateOnly?: boolean;
      preserveSpokenScript?: boolean;
      promptNote?: string;
    },
  ) {
    const usedIds = new Set<string>();
    const matchedIds: string[] = [];
    const addedIds: string[] = [];
    const rowsNeedAssetRefresh: FlowRow[] = [];
    let updatedPromptCount = 0;
    let updatedImageCount = 0;
    let unmatchedCount = 0;
    const stamp = now().toString(36);
    const returnedAt = Date.now();
    const isBatchVersionMode = Boolean(opts?.onlyChangedPrompts || opts?.keepOldVideo);

    for (let i = 0; i < pastedRows.length; i++) {
      const p = pastedRows[i] || {};
      const matched = matchPastedRowToExisting(p, this.data.rows, usedIds);
      if (matched) {
        usedIds.add(matched.id);

        const nextImg = cleanImageBase(p.imageName || '');
        const willImgChange = Boolean(
          nextImg && /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(nextImg) && nextImg !== matched.imageName,
        );
        const nextPrompt = String(p.prompt || '').trim();
        const willPromptChange = Boolean(
          nextPrompt && nextPrompt !== matched.prompt && (!p.keepExistingPrompt || !matched.prompt),
        );
        if (opts?.onlyChangedPrompts && !willPromptChange && !willImgChange) {
          continue;
        }

        matchedIds.push(matched.id);

        let rowImgUpdated = false;
        if (willImgChange) {
          matched.imageName = nextImg;
          matched.imagePath = undefined;
          matched.flippedPath = undefined;
          matched.uploadName = undefined;
          rowsNeedAssetRefresh.push(matched);
          updatedImageCount++;
          rowImgUpdated = true;
        }
        if (opts?.updateOnly && (p.endImageName || p.extraImageNames?.length)) {
          const nextEnd = cleanImageBase(p.endImageName || '');
          const nextExtra = (p.extraImageNames || []).map(cleanImageBase).filter(Boolean);
          if (nextEnd !== (matched.endImageName || '') || JSON.stringify(nextExtra) !== JSON.stringify(matched.extraImageNames || [])) {
            matched.endImageName = nextEnd || undefined;
            matched.endImagePath = undefined;
            matched.endFlippedPath = undefined;
            matched.endUploadName = undefined;
            matched.extraImageNames = nextExtra;
            matched.extraImagePaths = undefined;
            matched.extraUploadNames = undefined;
            if (!rowImgUpdated) rowsNeedAssetRefresh.push(matched);
            if (!rowImgUpdated) updatedImageCount++;
          }
        }

        const nextGroup = String(p.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim();
        if (nextGroup && !/^任务_\d+$/.test(nextGroup) && !/\{\{counter\}\}/i.test(nextGroup) && nextGroup !== matched.groupName) {
          matched.groupName = nextGroup;
        }

        let rowPromptUpdated = false;
        if (willPromptChange) {
          const vRes = upsertRowPromptVersion(
            matched,
            nextPrompt,
            opts?.promptNote || (isBatchVersionMode ? '整批换词版本' : '粘贴改词重跑'),
          );
          updatedPromptCount++;
          rowPromptUpdated = vRes.promptChanged || true;
        } else {
          ensureRowPromptVersions(matched);
        }
        if (!opts?.updateOnly && typeof opts?.keepOldVideo === 'boolean') {
          matched.replaceOld = !opts.keepOldVideo;
        }
        const nextSpoken = String(p.spokenScript || '').trim();
        if (nextSpoken) {
          matched.spokenScript = nextSpoken;
        } else if (rowPromptUpdated && !opts?.preserveSpokenScript) {
          matched.spokenScript = undefined;
        }

        if (opts?.updateOnly) {
          matched.updatedAt = returnedAt;
          continue;
        }

        const changeTags = [
          rowPromptUpdated
            ? isBatchVersionMode
              ? `已更新为 V${matched.activePromptVersion || 2} 描述词`
              : '已更新描述词'
            : '',
          rowImgUpdated ? '已更新图片' : '',
        ].filter(Boolean);
        const keepOldLabel = matched.replaceOld === false ? '保留旧版视频对比' : '会覆盖已有视频';
        if (matched.status !== 'assigned' && matched.status !== 'running') {
          if (!matched.lastSuccessAccountId && matched.accountId) matched.lastSuccessAccountId = matched.accountId;
          matched.status = 'pending';
          matched.forceRegenerate = true;
          matched.pendingRegenAfterRun = false;
          if (!isBatchVersionMode) {
            matched.vkReturnState = opts?.autoStart ? 'running_regen' : 'pending_regen';
            matched.vkReturnedAt = returnedAt;
            matched.vkUpdatedPrompt = rowPromptUpdated;
            matched.vkUpdatedImage = rowImgUpdated;
          }
          matched.attempts = 0;
          matched.uploadAttempts = 0;
          matched.uploadTimeoutAttempts = 0;
          matched.uploadFailedAccountIds = [];
          matched.failedAccountIds = [];
          matched.accountId = undefined;
          matched.accountEmail = undefined;
          matched.updatedAt = returnedAt;
          matched.message = isBatchVersionMode
            ? `🧬 ${changeTags.join(' / ') || '已更新新版'}，待重新生成（${keepOldLabel}）`
            : `⚠️ 片段有问题，待重新生成（${keepOldLabel}${changeTags.length ? ` · ${changeTags.join('/')}` : ''}）`;
        } else {
          matched.pendingRegenAfterRun = true;
          if (!isBatchVersionMode) {
            matched.vkReturnState = opts?.autoStart ? 'running_regen' : 'pending_regen';
            matched.vkReturnedAt = returnedAt;
            matched.vkUpdatedPrompt = rowPromptUpdated;
            matched.vkUpdatedImage = rowImgUpdated;
          }
          matched.updatedAt = returnedAt;
          matched.message = `⚠️ 当前批次生成中，结束后自动重新生成${changeTags.length ? `（${changeTags.join('/')}）` : ''}`;
          this.ensureRowInActiveTargets(matched);
        }
      } else {
        unmatchedCount++;
        if (opts?.appendUnmatched && (p.groupName || p.prompt)) {
          const freshRow: FlowRow = {
            id: `${stamp}_prob_${i}_${Math.random().toString(36).slice(2, 6)}`,
            imageName: cleanImageBase(p.imageName || ''),
            groupName: String(p.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim() || `问题片段_${i + 1}`,
            prompt: String(p.prompt || '').trim(),
            status: 'pending',
            attempts: 0,
            forceRegenerate: true,
            vkReturnState: opts?.autoStart ? 'running_regen' : 'pending_regen',
            vkReturnedAt: returnedAt,
            message: '⚠️ 新增问题片段，待生成',
          };
          this.data.rows.push(freshRow);
          addedIds.push(freshRow.id);
          rowsNeedAssetRefresh.push(freshRow);
        }
      }
    }

    if (rowsNeedAssetRefresh.length && this.settings.materialDir) {
      findAssets(rowsNeedAssetRefresh, this.settings.materialDir);
    }

    const allTargetIds = [...matchedIds, ...addedIds];
    if (!opts?.updateOnly && allTargetIds.length > 0) {
      this.lastVkReturnReceipt = {
        ts: returnedAt,
        matchedIds: [...allTargetIds],
        tabIds: [this.getActiveTab().id],
        updatedPromptCount,
        autoStart: Boolean(opts?.autoStart),
      };
    }
    this.save(true);
    this.emit(true);

    this.log(
      (opts?.updateOnly
        ? `🧬 已更新 ${matchedIds.length} 条匹配任务的新版内容（未标记重跑）`
        : `⚠️ 问题片段匹配完成：共匹配 ${matchedIds.length} 条任务标记为「待重新生成」`) +
        (updatedPromptCount ? `（更新描述词 ${updatedPromptCount} 条）` : '') +
        (updatedImageCount ? `（更新图片 ${updatedImageCount} 条）` : '') +
        (addedIds.length ? `，新增 ${addedIds.length} 条` : '') +
        (unmatchedCount && !addedIds.length ? `，未匹配 ${unmatchedCount} 条` : ''),
      matchedIds.length || addedIds.length ? 'warn' : 'info',
    );

    if (!opts?.updateOnly && opts?.autoStart && allTargetIds.length > 0) {
      await this.startSelected(allTargetIds, 'regenerate', opts?.fromStart);
    }

    return {
      matchedIds,
      addedIds,
      matchedCount: matchedIds.length,
      addedCount: addedIds.length,
      updatedPromptCount,
      updatedImageCount,
      unmatchedCount,
    };
  }

  /**
   * 内置「素材快速审核」：扫描当前视频保存目录（outputDir）中的所有视频候选，并合并读取历史审核批次目录中的 review.json 标记
   */
  visualReviewScan(customDir?: string, onlyCurrentTasks = true, includeOldVersions = false) {
    try {
      // 文件归位由用户显式触发。
    } catch { }
    const rawCustom = String(customDir || '').trim();
    if (rawCustom && existsSync(rawCustom)) {
      this.data.linkedMediaRoots = [...new Set([...(this.data.linkedMediaRoots || []), rawCustom])];
    }
    // 当前任务可能关联跨日期、跨批次的有效版本；以保存根目录扫描后按完整任务名过滤。
    const effectiveBatchDir = this.getActiveTab().fixedOutputDir || this.settings.outputDir || this.getEffectiveOutputDir(false);
    const rootDir =
      (!rawCustom || rawCustom === this.settings.outputDir) &&
      onlyCurrentTasks &&
      effectiveBatchDir &&
      existsSync(effectiveBatchDir)
        ? effectiveBatchDir
        : rawCustom && existsSync(rawCustom)
          ? rawCustom
          : effectiveBatchDir && existsSync(effectiveBatchDir)
            ? effectiveBatchDir
            : String(this.settings.outputDir || '').trim();
    if (!rootDir || !existsSync(rootDir)) {
      throw new Error('请先选择有效的「视频保存到」文件夹');
    }

    const isImgTab = this.getTabKind(this.getActiveTab()) === 'image';
    const VIDEO_RE = isImgTab ? /\.(jpe?g|png|webp|gif|bmp|avif)$/i : /\.(mp4|mov|mkv|webm|avi|m4v)$/i;
    const EXCLUDED_DIRS = new Set([
      '_auto_edit',
      'backup_clips',
      '已排除素材',
      '已废除素材',
      '不合格',
      '不合格淘汰',
    ]);

    const normSuite = (s: string) =>
      String(s || '')
        .trim()
        .toLowerCase();

    const activeSuiteFolders = new Set<string>();
    const activeNormSuites = new Set<string>();
    const activeSegKeys = new Set<string>();
    const activeOutputPaths = new Set<string>();
    for (const r of this.data.rows) {
      const folder = groupFolderName(r.groupName);
      if (folder) {
        activeSuiteFolders.add(folder);
        activeNormSuites.add(normSuite(folder));
      }
      if (r.outputPath) {
        activeOutputPaths.add(r.outputPath.normalize('NFC'));
        const outParent = basename(dirname(r.outputPath));
        if (outParent) {
          activeSuiteFolders.add(outParent);
          activeNormSuites.add(normSuite(outParent));
        }
      }
      const sk = normalizeSegmentKey(r.groupName);
      if (sk) activeSegKeys.add(sk);
    }

    // 如果用户直接选择了一个具体的单套子文件夹作为 rootDir，则该文件夹本身就是一套
    const rootBaseName = basename(rootDir);
    const rootIsSingleSuite =
      activeSuiteFolders.has(rootBaseName) || activeNormSuites.has(normSuite(rootBaseName));

    type ScannedItem = {
      path: string;
      name: string;
      relativePath: string;
      suiteName: string;
      segmentKey: string;
      mtimeMs: number;
      size: number;
      inSelectedFolder?: boolean;
      matchesCurrentTask?: boolean;
      regenCount?: number;
      isRegenerated?: boolean;
    };

    const allFiles: ScannedItem[] = [];
    // 扫描「_旧视频回收站」及「不合格」目录里的历史替换/淘汰文件，用于自动识别某个片段是否是重新生成过的（即使软件重启或直接打开文件夹审核也能读取到！）
    const trashedOrRejectedByMediaKey = new Map<string, number>();
    const trashedOrRejectedBySegKey = new Map<string, number>();
    const collectHistoryTrashWalk = (dir: string, inHistoryFolder: boolean, depth: number) => {
      if (depth > 5) return;
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          const isHistDir =
            inHistoryFolder ||
            ent.name === '_旧视频回收站' ||
            ent.name === '不合格' ||
            ent.name === '不合格淘汰';
          collectHistoryTrashWalk(full, isHistDir, depth + 1);
        } else if (inHistoryFolder && VIDEO_RE.test(ent.name)) {
          const mk = mediaKey(ent.name);
          if (mk) {
            trashedOrRejectedByMediaKey.set(mk, (trashedOrRejectedByMediaKey.get(mk) || 0) + 1);
          }
          const sk = normalizeSegmentKey(ent.name);
          if (sk) {
            trashedOrRejectedBySegKey.set(sk, (trashedOrRejectedBySegKey.get(sk) || 0) + 1);
          }
        }
      }
    };
    const historyScanRoots = new Set<string>([rootDir]);
    if (this.settings.outputDir && existsSync(this.settings.outputDir)) {
      historyScanRoots.add(this.settings.outputDir);
    }
    if (effectiveBatchDir && existsSync(effectiveBatchDir)) {
      historyScanRoots.add(effectiveBatchDir);
    }
    for (const hRoot of historyScanRoots) {
      collectHistoryTrashWalk(hRoot, false, 0);
    }

    const walk = (dir: string, depth: number) => {
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        if (ent.isDirectory()) {
          if (ent.name === '_旧视频回收站' && !includeOldVersions) continue;
          if (EXCLUDED_DIRS.has(ent.name) || /^审核批次[_-]/u.test(ent.name)) continue;
          walk(join(dir, ent.name), depth + 1);
        } else if (VIDEO_RE.test(ent.name)) {
          const full = join(dir, ent.name);
          try {
            const st = statSync(full);
            if (!st.isFile() || st.size <= 0) continue;
            const rel = relative(rootDir, full).replace(/\\/g, '/');
            const parts = rel.split('/').filter(Boolean);
            const inSelectedFolder = parts.includes('已选素材');
            const filteredParts = parts.filter(
              (p) =>
                p !== '已选素材' &&
                !/^\d{4}-\d{2}-\d{2}$/.test(p) &&
                !/^第\d+批[_-]/.test(p) &&
                !/^\d{4}-\d{2}-\d{2}[_-]第\d+批/.test(p),
            );
            const suiteName =
              filteredParts.length > 1
                ? filteredParts[0]
                : rootIsSingleSuite
                  ? rootBaseName
                  : groupFolderName(ent.name);
            const segKey = normalizeSegmentKey(ent.name);
            const matchesCurrentTask = activeOutputPaths.has(full.normalize('NFC')) || Boolean(segKey && activeSegKeys.has(segKey));
            allFiles.push({
              path: full,
              name: ent.name,
              relativePath: rel,
              suiteName,
              segmentKey: segKey,
              mtimeMs: st.mtimeMs,
              size: st.size,
              inSelectedFolder,
              matchesCurrentTask,
            });
          } catch { }
        }
      }
    };

    walk(rootDir, 0);

    const taskCatalog = this.getTaskMediaCatalog([rootDir]);
    if (onlyCurrentTasks) {
      allFiles.length = 0;
      if (isImgTab) {
        const seenImg = new Set<string>();
        const tabDir = this.getEffectiveOutputDir(false) || rootDir;
        for (const row of this.data.rows) {
          const candPaths = [
            ...(tabDir ? findGeneratedImagePaths(tabDir, row.groupName) : []),
            ...(row.outputPaths || []),
            ...(row.outputPath ? [row.outputPath] : []),
          ];
          for (const p of candPaths) {
            if (!p || !VIDEO_RE.test(p) || !existsSync(p)) continue;
            const norm = p.replace(/\\/g, '/');
            if (norm.includes('/不合格/') || norm.includes('/不合格淘汰/')) continue;
            const nfc = p.normalize('NFC');
            if (seenImg.has(nfc)) continue;
            seenImg.add(nfc);
            try {
              const st = statSync(p);
              if (!st.isFile() || st.size <= 0) continue;
              const name = basename(p);
              allFiles.push({
                path: p,
                name,
                relativePath: `${groupFolderName(row.groupName)}/${name}`,
                suiteName: groupFolderName(row.groupName),
                segmentKey: normalizeSegmentKey(row.groupName),
                mtimeMs: st.mtimeMs,
                size: st.size,
                inSelectedFolder: norm.includes('/已选素材/'),
                matchesCurrentTask: true,
              });
            } catch { }
          }
        }
        this.reviewPathsByTab.set(this.getActiveTab().id, new Set(allFiles.map((f) => f.path)));
      } else {
        for (const video of taskCatalog.videos) {
          const row = this.data.rows.find((r) => video.rowIds.includes(r.id));
          if (!row) continue;
          const name = basename(video.path);
          allFiles.push({ path: video.path, name, relativePath: `${groupFolderName(row.groupName)}/${name}`, suiteName: groupFolderName(row.groupName), segmentKey: normalizeSegmentKey(name), mtimeMs: video.mtimeMs, size: video.size, inSelectedFolder: video.path.split(/[/\\]/).includes('已选素材'), matchesCurrentTask: true });
        }
      }
    }

    const matchedTaskFiles = allFiles.filter((f) => f.matchesCurrentTask);
    const files = onlyCurrentTasks ? matchedTaskFiles : allFiles;
    const filteredToCurrentTasks = onlyCurrentTasks;

    // 为扫描到的每个视频文件计算重生成标记与重跑次数（融合：任务行 regenCount + 回收站/不合格目录旧版本数 + 文件名副本尾缀）
    const rowBySegKey = new Map<string, FlowRow>();
    const rowByMediaKey = new Map<string, FlowRow>();
    for (const r of this.data.rows) {
      const sk = normalizeSegmentKey(r.groupName);
      if (sk && !rowBySegKey.has(sk)) rowBySegKey.set(sk, r);
      const mk = mediaKey(r.groupName);
      if (mk && !rowByMediaKey.has(mk)) rowByMediaKey.set(mk, r);
    }
    let syncedRegenToRows = false;
    for (const f of files) {
      const mk = mediaKey(f.name);
      const sk = f.segmentKey || normalizeSegmentKey(f.name);
      const matchedRow =
        this.data.rows.find((r) => r.outputPath && r.outputPath.normalize('NFC') === f.path.normalize('NFC')) ||
        (mk ? rowByMediaKey.get(mk) : undefined) ||
        (sk ? rowBySegKey.get(sk) : undefined);
      const histCount = Math.max(
        mk ? trashedOrRejectedByMediaKey.get(mk) || 0 : 0,
        sk ? trashedOrRejectedBySegKey.get(sk) || 0 : 0,
      );
      const stem = f.name.replace(/\.[^.]+$/, '');
      const hasCopySuffix = /(?:[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)$/iu.test(stem);
      const rowRegen = matchedRow?.regenCount || 0;
      const vkSynced = matchedRow?.vkReturnState === 'synced_back' ? 1 : 0;
      const effectiveRegenCount = Math.max(rowRegen, histCount, hasCopySuffix ? 1 : 0, vkSynced);
      if (effectiveRegenCount > 0) {
        f.regenCount = effectiveRegenCount;
        f.isRegenerated = true;
        if (matchedRow && (matchedRow.regenCount || 0) < effectiveRegenCount) {
          matchedRow.regenCount = effectiveRegenCount;
          syncedRegenToRows = true;
        }
      }
    }

    // 读取并按时间从旧到新合并审核批次记录
    const scanReviewCandidates = (dir: string) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^审核批次[_-]/u.test(e.name))
          .map((e) => {
            const reviewPath = join(dir, e.name, 'review.json');
            try {
              const st = statSync(reviewPath);
              return st.isFile() ? { reviewPath, mtimeMs: st.mtimeMs, batchName: e.name } : null;
            } catch {
              return null;
            }
          })
          .filter((x): x is { reviewPath: string; mtimeMs: number; batchName: string } => Boolean(x));
      } catch {
        return [];
      }
    };

    const candidates: ReturnType<typeof scanReviewCandidates> = [];
    const collectReviewCandidates = (dir: string, depth: number) => {
      candidates.push(...scanReviewCandidates(dir));
      try {
        for (const sub of readdirSync(dir, { withFileTypes: true })) {
          if (sub.isDirectory() && !sub.name.startsWith('.') && !/^审核批次[_-]/u.test(sub.name)) {
            collectReviewCandidates(join(dir, sub.name), depth + 1);
          }
        }
      } catch { }
    };
    collectReviewCandidates(rootDir, 0);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const mergedStatuses: Record<string, 'pass' | 'usable' | 'reject'> = {};
    let latestBatchName = '';
    for (const cand of [...candidates].reverse()) {
      try {
        const session = JSON.parse(readFileSync(cand.reviewPath, 'utf-8'));
        if (session && typeof session === 'object') {
          if (session.statuses && typeof session.statuses === 'object') {
            for (const [k, v] of Object.entries(session.statuses)) {
              if (v === 'pass' || v === 'usable' || v === 'reject') {
                mergedStatuses[k] = v;
              }
            }
          }
          if (session.batchName) latestBatchName = String(session.batchName);
          else latestBatchName = cand.batchName;
        }
      } catch { }
    }

    // 文件移动后，仅在完整文件名两侧都唯一时恢复状态，避免同名候选互相覆盖。
    const statusByName = new Map<string, Array<'pass' | 'usable' | 'reject'>>();
    for (const [path, status] of Object.entries(mergedStatuses)) {
      const key = basename(path.replace(/\\/g, '/')).normalize('NFC').toLowerCase();
      statusByName.set(key, [...(statusByName.get(key) || []), status]);
    }
    const fileCounts = new Map<string, number>();
    for (const f of allFiles) {
      const key = f.name.normalize('NFC').toLowerCase();
      fileCounts.set(key, (fileCounts.get(key) || 0) + 1);
    }
    for (const f of files) {
      const key = f.name.normalize('NFC').toLowerCase();
      const matches = statusByName.get(key) || [];
      if (!mergedStatuses[f.path] && fileCounts.get(key) === 1 && matches.length === 1) mergedStatuses[f.path] = matches[0];
    }

    Object.assign(mergedStatuses, taskCatalog.statuses);
    for (const [path, status] of Object.entries(this.data.mediaReviewStatuses || {})) if (status === null) delete mergedStatuses[path];
    // 位于「已选素材」目录中且无显式状态的视频，默认标为 pass
    for (const f of files) {
      if (f.inSelectedFolder && !mergedStatuses[f.path]) {
        mergedStatuses[f.path] = 'pass';
      }
    }

    if (!latestBatchName) {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      latestBatchName = `审核批次_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    }

    if (this.syncRowsReviewStatus(mergedStatuses, rootDir) || syncedRegenToRows) {
      this.save();
      this.emit();
    }

    return {
      rootDir,
      batchName: latestBatchName,
      files,
      statuses: mergedStatuses,
      filteredToCurrentTasks,
      matchedTaskCount: matchedTaskFiles.length,
      totalInDirCount: allFiles.length,
    };
  }

  /** 读取当前批次保存目录下的合并审核记录（statuses + latestBatchName） */
  private loadMergedReviewStatuses(customRootDir?: string): {
    rootDir: string;
    latestBatchName: string;
    statuses: Record<string, 'pass' | 'usable' | 'reject'>;
  } {
    const rootDir = String(customRootDir || this.settings.outputDir || '').trim();
    const catalog = this.getTaskMediaCatalog(customRootDir ? [customRootDir] : []);
    return { rootDir, latestBatchName: '审核批次_统一记录', statuses: catalog.statuses };
  }

  /** 将审核批次中的 statuses 同步回写到任务表每一行的 row.reviewStatus（多候选优先级：pass > usable > reject） */
  private syncRowsReviewStatus(
    overrideStatuses?: Record<string, 'pass' | 'usable' | 'reject'>,
    customRootDir?: string,
    knownPaths?: Set<string>,
  ): boolean {
    const statuses = overrideStatuses ?? this.loadMergedReviewStatuses(customRootDir).statuses;
    const rank = { pass: 3, usable: 2, reject: 1 } as const;
    const bySuiteSeg = new Map<string, 'pass' | 'usable' | 'reject'>();
    const bySeg = new Map<string, 'pass' | 'usable' | 'reject'>();
    const isImgTab = this.getTabKind(this.getActiveTab()) === 'image';
    const validPaths =
      knownPaths ??
      new Set([
        ...this.getTaskMediaCatalog().videos.map((video) => video.path),
        ...(isImgTab
          ? this.data.rows.flatMap((r) => [...(r.outputPaths || []), ...(r.outputPath ? [r.outputPath] : [])])
          : []),
      ]);

    for (const [filePath, st] of Object.entries(statuses)) {
      if (!validPaths.has(filePath)) continue;
      if (st !== 'pass' && st !== 'usable' && st !== 'reject') continue;
      const matchKeyPath = isImgTab ? filePath.replace(/_\d+(?=\.[^./\\]+$)/, '') : filePath;
      const ssk = normalizeSuiteSegmentKey(matchKeyPath);
      if (ssk) {
        const prev = bySuiteSeg.get(ssk);
        if (!prev || rank[st] > rank[prev]) bySuiteSeg.set(ssk, st);
      }
      const sk = normalizeSegmentKey(matchKeyPath);
      if (sk) {
        const prev = bySeg.get(sk);
        if (!prev || rank[st] > rank[prev]) bySeg.set(sk, st);
      }
    }

    let changed = false;
    for (const r of this.data.rows) {
      const rejClip = this.findRejectedClipForRow(customRootDir, r);
      const hasActiveVideo = Boolean(r.outputPath && !r.outputPath.replace(/\\/g, '/').includes('/不合格/') && existsSync(r.outputPath));
      const hasVideo = hasActiveVideo || !!rejClip || r.status === 'done' || r.status === 'generated';
      if (!hasVideo) {
        if (r.reviewStatus !== undefined) {
          r.reviewStatus = undefined;
          changed = true;
        }
        continue;
      }
      if (!hasActiveVideo && rejClip) {
        if (r.rejectedOutputPath !== rejClip) {
          r.rejectedOutputPath = rejClip;
          changed = true;
        }
        if (r.reviewStatus !== 'reject') {
          r.reviewStatus = 'reject';
          changed = true;
        }
        if (r.status === 'pending' && !r.forceRegenerate) {
          r.status = 'generated';
          changed = true;
        }
        continue;
      }
      const direct = r.outputPath && validPaths.has(r.outputPath) ? statuses[r.outputPath] : undefined;
      const ssk = normalizeSuiteSegmentKey(r.groupName);
      const sk = normalizeSegmentKey(r.groupName);
      const byGroup = (ssk ? bySuiteSeg.get(ssk) : undefined) || (sk ? bySeg.get(sk) : undefined);
      let next: 'pass' | 'usable' | 'reject' | undefined;
      if (direct && byGroup) {
        next = rank[direct] >= rank[byGroup] ? direct : byGroup;
      } else {
        next = direct || byGroup;
      }
      if (!next && r.outputPath && r.outputPath.replace(/\\/g, '/').includes('/已选素材/')) {
        next = 'pass';
      }
      if (r.reviewStatus !== next) {
        r.reviewStatus = next;
        changed = true;
      }
    }
    return changed;
  }

  /** 在主任务表格中直接设置指定任务行的审核状态（pass/usable/reject/清除），若从「不合格」目录救回合格则自动移回套文件夹，并实时双向同步写入 review.json */
  setRowReviewStatus(rowIds: string[], status?: 'pass' | 'usable' | 'reject') {
    const idSet = new Set(rowIds.filter(Boolean));
    if (!idSet.size) return { updated: 0 };
    const { rootDir, latestBatchName, statuses } = this.loadMergedReviewStatuses();
    const activeBatchDir = this.ensureActiveBatchDir();
    let updated = 0;

    for (const r of this.data.rows) {
      if (!idSet.has(r.id)) continue;
      // 若原视频位于「不合格」目录，且用户将其改为 pass / usable（救回合格），自动把文件从「不合格」目录移回原套文件夹
      const rejClip = this.findRejectedClipForRow(activeBatchDir || rootDir, r);
      if ((status === 'pass' || status === 'usable') && !r.outputPath && rejClip && existsSync(rejClip)) {
        try {
          const targetDir = join(activeBatchDir || rootDir, groupFolderName(r.groupName));
          mkdirSync(targetDir, { recursive: true });
          const dst = join(targetDir, basename(rejClip));
          if (dst !== rejClip && !existsSync(dst)) {
            try { renameSync(rejClip, dst); } catch { copyFileSync(rejClip, dst); try { unlinkSync(rejClip); } catch { } }
            r.outputPath = dst;
            r.rejectedOutputPath = undefined;
            if (r.status === 'pending' && !r.forceRegenerate) r.status = 'generated';
            delete statuses[rejClip];
          }
        } catch { }
      }
      r.reviewStatus = status;
      updated++;
      if (r.outputPath) {
        if (status) statuses[r.outputPath] = status;
        else delete statuses[r.outputPath];
      }
    }

    if (rootDir && existsSync(rootDir)) {
      this.visualReviewSave({
        rootDir,
        batchName: latestBatchName || undefined,
        statuses,
      });
    } else {
      this.save();
      this.emit();
    }
    return { updated };
  }

  /**
   * 内置「素材快速审核」：保存审核状态到 `<outputDir>/审核批次_<batchName>/review.json`（与 VideoKit 完全兼容）
   */
  visualReviewSave(payload: {
    rootDir?: string;
    batchName?: string;
    statuses: Record<string, string>;
  }) {
    const rootDir = this.ensureActiveBatchDir();
    if (!rootDir || !existsSync(rootDir)) {
      throw new Error('保存目录不存在');
    }
    const rawBatch = '审核批次_统一记录';
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const safeBatch = (
      rawBatch ||
      `审核批次_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    ).replace(/[\\/:*?"<>|]/g, '_');

    const reviewDir = join(rootDir, safeBatch);
    const reviewPath = join(reviewDir, 'review.json');
    const cleanStatuses: Record<string, 'pass' | 'usable' | 'reject'> = {};
    for (const [k, v] of Object.entries(payload?.statuses || {})) {
      if (v === 'pass' || v === 'usable' || v === 'reject') {
        cleanStatuses[k] = v;
      }
    }
    const hasStatus = Object.keys(cleanStatuses).length > 0;
    this.data.mediaReviewStatuses ||= {};
    const associatedPaths = this.reviewPathsByTab.get(this.getActiveTab().id)
      ?? new Set(this.data.rows.flatMap((row) => [...(row.outputPaths || []), ...(row.outputPath ? [row.outputPath] : [])]));
    let previousSession: Record<string, unknown> = {};
    if (existsSync(reviewPath)) {
      // 保留归位时合并的历史和未能唯一关联的旧记录。
      previousSession = JSON.parse(readFileSync(reviewPath, 'utf-8'));
    }
    for (const path of new Set([...Object.keys(this.data.mediaReviewStatuses), ...Object.keys((previousSession.statuses || {}) as object)])) {
      if ((path.startsWith(rootDir + '/') || associatedPaths.has(path)) && !cleanStatuses[path]) this.data.mediaReviewStatuses[path] = null;
    }
    Object.assign(this.data.mediaReviewStatuses, cleanStatuses);
    if (!hasStatus && !existsSync(reviewPath)) {
      if (this.syncRowsReviewStatus(cleanStatuses, rootDir, associatedPaths)) {
        this.save();
        this.emit();
      }
      this.save();
      return { reviewPath, batchName: safeBatch, skipped: true };
    }
    mkdirSync(reviewDir, { recursive: true });
    const session = {
      ...previousSession,
      root: rootDir,
      batchName: safeBatch,
      updatedAt: new Date().toISOString(),
      statuses: cleanStatuses,
    };
    writeFileSync(reviewPath, JSON.stringify(session, null, 2), 'utf-8');
    this.syncRowsReviewStatus(cleanStatuses, rootDir, associatedPaths);
    this.save();
    this.emit();
    return { reviewPath, batchName: safeBatch };
  }

  /**
   * 内置「素材快速审核」：整理归档已选素材（合格+勉强 → 已选素材）或淘汰素材（不合格 → 审核批次_xxx/不合格）
   */
  visualReviewMove(payload: {
    rootDir?: string;
    batchName?: string;
    statuses: Record<string, string>;
    mode: 'selected' | 'reject';
    preserveHierarchy?: boolean;
    groupKey?: string;
  }) {
    const rootDir = String(payload?.rootDir || this.getEffectiveOutputDir(false) || this.settings.outputDir || '').trim();
    if (!rootDir || !existsSync(rootDir)) {
      throw new Error('保存目录不存在');
    }
    const nextStatuses: Record<string, 'pass' | 'usable' | 'reject'> = {};
    for (const [k, v] of Object.entries(payload?.statuses || {})) {
      if (v === 'pass' || v === 'usable' || v === 'reject') {
        nextStatuses[k] = v;
      }
    }

    // 若从主表格直接点击「合格移入已选」或「未标合格移入不合格」（未传 statuses 映射），自动从当前任务表行构建
    if (Object.keys(nextStatuses).length === 0) {
      const merged = this.loadMergedReviewStatuses(rootDir).statuses;
      Object.assign(nextStatuses, merged);
      for (const r of this.data.rows) {
        if (payload?.groupKey && groupFolderName(r.groupName) !== payload.groupKey) continue;
        if (!r.outputPath || !existsSync(r.outputPath)) continue;
        if (payload.mode === 'selected') {
          if (r.reviewStatus === 'pass' || r.reviewStatus === 'usable') {
            nextStatuses[r.outputPath] = r.reviewStatus;
          }
        } else if (payload.mode === 'reject') {
          if (r.reviewStatus !== 'pass' && r.reviewStatus !== 'usable') {
            r.reviewStatus = 'reject';
            nextStatuses[r.outputPath] = 'reject';
          }
        }
      }
    }

    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const safeBatch = String(
      payload?.batchName ||
        `审核批次_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
    ).replace(/[\\/:*?"<>|]/g, '_');

    const safeMove = (src: string, targetDir: string): string => {
      mkdirSync(targetDir, { recursive: true });
      const ext = extname(src);
      const base = basename(src, ext);
      let dst = join(targetDir, `${base}${ext}`);
      if (dst === src) return src;
      for (let i = 1; existsSync(dst) && dst !== src; i++) {
        dst = join(targetDir, `${base} (${i})${ext}`);
      }
      try {
        renameSync(src, dst);
      } catch {
        copyFileSync(src, dst);
        try { unlinkSync(src); } catch { }
      }
      return dst;
    };

    let movedCount = 0;
    const movedPairs: Array<{ from: string; to: string }> = [];

    const isImgTab = this.getTabKind(this.getActiveTab()) === 'image';
    const findTaskForFile = (fp: string) =>
      this.data.rows.find(
        (r) =>
          r.outputPath === fp ||
          (Array.isArray(r.outputPaths) && r.outputPaths.includes(fp)) ||
          mediaKey(r.groupName) === mediaKey(fp) ||
          (isImgTab && mediaKey(r.groupName) === mediaKey(fp.replace(/_\d+(?=\.[^./\\]+$)/, ''))),
      );
    for (const [filePath, st] of Object.entries({ ...nextStatuses })) {
      if (!existsSync(filePath)) continue;
      if (payload.mode === 'selected') {
        if (st !== 'pass' && st !== 'usable') continue;
        const rel = relative(rootDir, filePath).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        if (parts.includes('已选素材')) continue;
        const task = findTaskForFile(filePath);
        if (!task) continue;
        if (payload?.groupKey && groupFolderName(task.groupName) !== payload.groupKey) continue;
        const targetDir = join(this.ensureActiveBatchDir(), groupFolderName(task.groupName), '已选素材');
        const dst = safeMove(filePath, targetDir);
        if (dst !== filePath) {
          delete nextStatuses[filePath];
          nextStatuses[dst] = st;
          movedPairs.push({ from: filePath, to: dst });
          this.remapMediaPath(filePath, dst, st);
          task.rejectedOutputPath = undefined;
          movedCount++;
        }
      } else if (payload.mode === 'reject') {
        if (st !== 'reject') continue;
        const rel = relative(rootDir, filePath).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        if (parts.includes('不合格')) continue;
        const task = findTaskForFile(filePath);
        if (!task) continue;
        if (payload?.groupKey && groupFolderName(task.groupName) !== payload.groupKey) continue;
        const targetDir = join(this.ensureActiveBatchDir(), '审核批次_统一记录', '不合格', groupFolderName(task.groupName));
        const dst = safeMove(filePath, targetDir);
        if (dst !== filePath) {
          delete nextStatuses[filePath];
          nextStatuses[dst] = st;
          movedPairs.push({ from: filePath, to: dst });
          this.data.mediaReviewStatuses ||= {};
          this.data.mediaReviewStatuses[filePath] = null;
          this.data.mediaReviewStatuses[dst] = 'reject';
          for (const set of this.reviewPathsByTab.values()) {
            set.delete(filePath);
          }
          if (task.outputPaths) {
            task.outputPaths = task.outputPaths.filter((p) => p !== filePath);
          }
          migrateVideoPromptPath(task, filePath, dst);
          task.rejectedOutputPath = dst;
          const alt = isImgTab ? isGeneratedImage(rootDir, task.groupName) : isGenerated(rootDir, task.groupName);
          task.outputPath = alt || undefined;
          if (!task.outputPath) {
            task.reviewStatus = 'reject';
            if (!task.forceRegenerate && task.status === 'pending') {
              task.status = 'generated';
            }
          }
          movedCount++;
        }
      }
    }

    // 同步更新表格中引用了被移动文件的 row.outputPath
    if (movedPairs.length > 0) {
      const moveMap = new Map(movedPairs.map((m) => [m.from, m.to]));
      for (const r of this.data.rows) {
        if (r.outputPath && moveMap.has(r.outputPath)) {
          if (payload.mode === 'selected') {
            r.outputPath = moveMap.get(r.outputPath);
            r.rejectedOutputPath = undefined;
          } else {
            r.rejectedOutputPath = moveMap.get(r.outputPath);
            const alt = isGenerated(rootDir, r.groupName);
            r.outputPath = alt || undefined;
            if (!r.outputPath) {
              r.reviewStatus = 'reject';
            }
          }
        }
      }
      this.save();
      this.emit();
    }

    this.visualReviewSave({ rootDir, batchName: safeBatch, statuses: nextStatuses });
    this.log(
      payload.mode === 'selected'
        ? `📦 素材快速审核：已将 ${movedCount} 个合格/勉强视频移入「已选素材」文件夹`
        : `🗑️ 素材快速审核：已将 ${movedCount} 个淘汰视频移入「${safeBatch}/不合格」文件夹`,
      'success',
    );
    return { movedCount, statuses: nextStatuses, batchName: safeBatch };
  }

  /**
   * 组装与 VideoKit「文案自动剪辑」联动的完整数据包：
   * - folders: 当前批次（或指定套/选中行所属套）的成片套文件夹列表
   * - generationTableText: 5列 TSV（图片名 | 空列 | 生成命名 | 完整描述词 | 提取的分段文案，前4列供导出，第5列供精准匹配）
   * - scriptsBySuite: 按套汇总的分段口播台词（供未粘贴文案的套兜底自动填入）
   */
  buildVkPushPayload(opts?: {
    scope?: 'all' | 'suite' | 'selected' | 'approved';
    suiteName?: string;
    rowIds?: string[];
    sourceRows?: FlowRow[];
    folderMode?: 'suite' | 'selected_assets';
    autoAnalyze?: boolean;
    replace?: boolean;
    fillMissingScripts?: boolean;
    targetInstanceId?: string;
    targetMode?: 'dev' | 'packaged' | 'all';
    targetPort?: number;
    scriptOverrides?: Record<string, string>;
  }): VkPushPayload {
    const sourceRows = opts?.sourceRows ?? this.data.rows;
    const outputDir = String(this.getEffectiveOutputDir(false) || this.settings.outputDir || '').trim();
    const scope = opts?.scope || 'all';
    const selectedIdSet = new Set(opts?.rowIds || []);

    let targetSuiteSet = new Set<string>();
    if (scope === 'suite' && opts?.suiteName) {
      targetSuiteSet.add(opts.suiteName);
    } else if (scope === 'selected' && selectedIdSet.size > 0) {
      for (const r of sourceRows) {
        if (selectedIdSet.has(r.id)) {
          targetSuiteSet.add(groupFolderName(r.groupName));
        }
      }
    } else {
      for (const r of sourceRows) {
        const sName = groupFolderName(r.groupName);
        if (sName) targetSuiteSet.add(sName);
      }
      if (!targetSuiteSet.size && !opts?.sourceRows && outputDir && existsSync(outputDir)) {
        try {
          for (const ent of readdirSync(outputDir, { withFileTypes: true })) {
            if (
              ent.isDirectory() &&
              !ent.name.startsWith('.') &&
              !ent.name.startsWith('_') &&
              !ent.name.startsWith('审核批次_') &&
              ent.name !== '已选素材' &&
              ent.name !== '不合格'
            ) {
              targetSuiteSet.add(ent.name);
            }
          }
        } catch { }
      }
    }

    if (scope === 'approved') {
      const archivedGroups = new Set(this.getVkBatchGroups());
      for (const suite of targetSuiteSet) {
        const members = sourceRows.filter((r) => groupFolderName(r.groupName) === suite);
        if (!members.length || members.some((r) => !['done', 'generated'].includes(r.status) || !['pass', 'usable'].includes(r.reviewStatus || '') || r.vkDeliveredAt) || archivedGroups.has(suite)) targetSuiteSet.delete(suite);
      }
      if (!targetSuiteSet.size) throw new Error('没有全部审核通过且尚未推送的任务组');
    }
    const suiteNames = [...targetSuiteSet].sort((a, b) =>
      a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' }),
    );

    const videoExt = /\.(mp4|mov|mkv|avi|wmv|flv|webm|m4v)$/i;
    const countVideosInDir = (dir: string, depth = 3): number => {
      if (!dir || !existsSync(dir) || depth < 0) return 0;
      let count = 0;
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (ent.name.startsWith('.')) continue;
          if (ent.isDirectory()) {
            if (
              ['_auto_edit', '_autoedit', 'backup_clips', '已排除素材', '已排除', '不合格', '_旧视频回收站'].includes(ent.name) ||
              ent.name.startsWith('审核批次_')
            ) {
              continue;
            }
            count += countVideosInDir(join(dir, ent.name), depth - 1);
          } else if (videoExt.test(ent.name)) {
            count++;
          }
        }
      } catch { }
      return count;
    };

    const folders: string[] = [];
    let clipCount = 0;
    const associatedVideos = opts?.sourceRows ? [] : this.getTaskMediaCatalog().videos;
    for (const sName of suiteNames) {
      if (!outputDir) continue;
      let suiteDir = join(outputDir, sName);
      if (!existsSync(suiteDir)) {
        const candidates = new Set<string>();
        for (const video of associatedVideos) {
          const marker = `/${sName}/`;
          const position = video.path.lastIndexOf(marker);
          if (position >= 0) candidates.add(video.path.slice(0, position + marker.length - 1));
        }
        if (candidates.size === 1) suiteDir = [...candidates][0];
      }
      if (!existsSync(suiteDir)) continue;
      if (opts?.folderMode === 'selected_assets') {
        const selDir = join(suiteDir, '已选素材');
        const selClips = countVideosInDir(selDir, 2);
        if (selClips > 0) {
          folders.push(selDir);
          clipCount += selClips;
          continue;
        }
      }
      const nClips = countVideosInDir(suiteDir, 3);
      if (nClips > 0 || existsSync(suiteDir)) {
        folders.push(suiteDir);
        clipCount += nClips;
      }
    }

    const escapeTsvCell = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const targetRows =
      scope === 'suite' && opts?.suiteName
        ? sourceRows.filter((r) => groupFolderName(r.groupName) === opts.suiteName)
        : scope === 'selected' && selectedIdSet.size > 0
          ? sourceRows.filter((r) => targetSuiteSet.has(groupFolderName(r.groupName)))
          : scope === 'approved' ? sourceRows.filter((r) => targetSuiteSet.has(groupFolderName(r.groupName))) : sourceRows;

    const tsvLines: string[] = [];
    const suiteSegmentsMap = new Map<string, Array<{ row: FlowRow; rowIdx: number; segNum: number; script: string }>>();

    for (let rowIdx = 0; rowIdx < targetRows.length; rowIdx++) {
      const r = targetRows[rowIdx];
      const sName = groupFolderName(r.groupName);
      const imgCell = r.imageName || (r.imagePath ? basename(r.imagePath) : sName);
      const namingCell = outputFileName(r.groupName);
      const promptCell = String(r.prompt || '').trim();
      const overrideScript = String(opts?.scriptOverrides?.[r.id] || '').trim();
      const spokenScript = overrideScript || String(r.spokenScript || '').trim() || extractSpokenScriptFromPrompt(promptCell);
      if (promptCell) {
        const tab = this.getTabOfRow(r.id) || this.getActiveTab();
        const origin = {sourceId: getHedraSourceId(), tabId: tab.id, rowId: r.id, tabName: tab.name};
        const cols = [imgCell, '', namingCell, promptCell, spokenScript || '', JSON.stringify({hedraOrigin: origin})];
        tsvLines.push(cols.map(escapeTsvCell).join('\t'));
      }
      if (spokenScript && sName) {
        const segMatch = String(r.groupName || '').match(/片段\s*(\d+)(?:[(（](\d+)[)）])?/i);
        const segNum = segMatch
          ? Number(segMatch[1]) + (segMatch[2] ? Number(segMatch[2]) / 1000 : 0)
          : rowIdx + 1;
        let arr = suiteSegmentsMap.get(sName);
        if (!arr) {
          arr = [];
          suiteSegmentsMap.set(sName, arr);
        }
        arr.push({ row: r, rowIdx, segNum, script: spokenScript });
      }
    }

    const scriptsBySuite: Record<string, string> = {};
    for (const [sName, items] of suiteSegmentsMap.entries()) {
      items.sort((a, b) => a.segNum - b.segNum || a.rowIdx - b.rowIdx);
      const fullText = items.map((x) => x.script.trim()).filter(Boolean).join('\n');
      if (fullText) {
        scriptsBySuite[sName] = fullText;
      }
    }

    return {
      id: `vkpush_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      folders,
      suiteNames,
      generationTableText: tsvLines.join('\n'),
      scriptsBySuite,
      autoAnalyze: Boolean(opts?.autoAnalyze),
      replace: opts?.replace !== false,
      fillMissingScripts: opts?.fillMissingScripts !== false,
      outputDir,
      rowCount: tsvLines.length,
      suiteCount: folders.length,
      clipCount,
      targetInstanceId: opts?.targetInstanceId,
      targetMode: opts?.targetMode,
      targetPort: opts?.targetPort,
    };
  }

  /**
   * 一键将当前批次的成片套文件夹 + 4列生成资料表格推送到 VideoKit「文案自动剪辑」
   * 支持开发版与打包版双向直连，支持多开 VK 时手动指定目标窗口
   */
  async pushToVideoKit(opts?: {
    vkBatchPath?: string;
    scope?: 'all' | 'suite' | 'selected' | 'approved';
    suiteName?: string;
    rowIds?: string[];
    folderMode?: 'suite' | 'selected_assets';
    autoAnalyze?: boolean;
    replace?: boolean;
    fillMissingScripts?: boolean;
    targetInstanceId?: string;
    targetMode?: 'dev' | 'packaged' | 'all';
    targetPort?: number;
    scriptOverrides?: Record<string, string>;
  }) {
    if (this.vkPushBusy) throw new Error('正在推送到 VK，请等待本次推送完成，勿重复点击');
    this.vkPushBusy = true;
    try {
    const resendBatch = opts?.vkBatchPath
      ? this.getVkBatches().find((batch) => resolve(batch.path) === resolve(opts.vkBatchPath!))
      : undefined;
    if (opts?.vkBatchPath && !resendBatch) throw new Error('原 VK 推送批次不存在，请刷新批次列表后重试');
    let resendOwnerTab: FlowTaskTab | undefined;
    if (resendBatch) {
      const resolvedBatchPath = resolve(resendBatch.path);
      const batchParentDir = dirname(dirname(resolvedBatchPath));
      resendOwnerTab = this.ensureTaskTabs().find((tab) => {
        const hasDedicated = Boolean(tab.fixedOutputDir || tab.currentBatchSubdir || this.getBatchMode() === 'none');
        const effDir = hasDedicated ? this.getEffectiveOutputDirForTab(tab, false) : '';
        if (effDir && resolve(effDir) === batchParentDir) return true;
        return tab.rows.some((row) =>
          [row.outputPath, ...(row.outputPaths || [])].some((p) => {
            const clean = String(p || '').trim();
            return Boolean(clean && resolve(clean).startsWith(resolvedBatchPath + sep));
          }),
        );
      });
    }
    const batchRows = resendBatch && resendOwnerTab
      ? resendOwnerTab.rows.filter((row) => resendBatch.groups.includes(groupFolderName(row.groupName)))
      : [];
    const pushOpts = resendBatch
      ? {
          ...opts,
          sourceRows: batchRows,
          scope: batchRows.length ? ('selected' as const) : ('all' as const),
          rowIds: batchRows.length ? batchRows.map((row) => row.id) : undefined,
        }
      : opts;
    this.refreshGenerated();
    let payload = this.buildVkPushPayload(pushOpts);
    if (!resendBatch) {
      this.organizeTaskMedia(true, payload.suiteNames);
      payload = this.buildVkPushPayload(pushOpts);
    } else {
      const suiteList = payload.suiteNames.length ? payload.suiteNames : resendBatch.groups;
      payload.suiteNames = suiteList;
      payload.folders = suiteList.map((suite) => join(resendBatch.path, suite)).filter((folder) => existsSync(folder));
      payload.suiteCount = payload.folders.length;
      payload.clipCount = scanMediaCatalog(payload.folders, batchRows).videos.length;
      payload.outputDir = resendBatch.path;
      payload.replace = false;
    }
    if (!payload.folders.length && !payload.rowCount) {
      throw new Error('当前没有可推送的成片文件夹或任务资料，请先导入任务或设置保存目录');
    }
    if (!resendBatch) {
      const activeTab = this.getActiveTab();
      const base = String(this.settings.outputDir || '').trim();
      const hasDedicated = Boolean(activeTab.fixedOutputDir || activeTab.currentBatchSubdir || this.settings.currentBatchSubdir || this.getBatchMode() === 'none');
      const previewBatchDir = hasDedicated ? (activeTab.fixedOutputDir || this.getEffectiveOutputDir(false)) : '';
      const batchKey = activeTab.currentBatchSubdir || this.settings.currentBatchSubdir || `无批次:${previewBatchDir || base}`;
      const expectedParent = previewBatchDir ? resolve(previewBatchDir, 'VK推送批次') : '';
      let existingParentDirs: string[] = [];
      if (expectedParent && existsSync(expectedParent)) {
        try {
          existingParentDirs = readdirSync(expectedParent, { withFileTypes: true })
            .filter((ent) => ent.isDirectory() && !ent.name.startsWith('.'))
            .map((ent) => join(expectedParent, ent.name));
        } catch { }
      }
      const knownDirs = [
        this.settings.vkPushBatchDirs?.[batchKey],
        ...existingParentDirs,
        ...payload.folders.filter((p) => p.split(/[/\\]/).includes('VK推送批次')).map((p) => basename(p) === '已选素材' ? dirname(dirname(p)) : dirname(p)),
      ].filter((dir): dir is string => Boolean(dir && expectedParent && dirname(resolve(dir)) === expectedParent));
      const matchingDirs = [...new Set(knownDirs.map((dir) => resolve(dir)))].filter((dir) => payload.suiteNames.some((suite) => existsSync(join(dir, suite))));
      if (matchingDirs.length > 1) {
        throw new Error('所选任务属于多个已有 VK 推送批次，请分批选择后推送，避免混入不同批次');
      }
      // 仅所选任务本来就在该批次时复用；尚未推送的新组每次建立独立批次。
      const rememberedDir = matchingDirs[0];
      if (payload.folders.length || rememberedDir) {
        if (!base && !activeTab.fixedOutputDir) throw new Error('请先选择视频保存文件夹，以便建立 VK 推送批次');
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        const parent = join(this.ensureActiveBatchDir(), 'VK推送批次');
        let batchDir = rememberedDir;
        if (!batchDir) {
          mkdirSync(parent, { recursive: true });
          const label = `${day}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
          batchDir = join(parent, label);
          for (let suffix = 2; existsSync(batchDir); suffix++) batchDir = join(parent, `${label}_${suffix}`);
          mkdirSync(batchDir);
          this.invalidateVkBatchesCache();
          this.settings.vkPushBatchDirs = { ...this.settings.vkPushBatchDirs, [batchKey]: batchDir };
          this.save(true);
        } else if (!existsSync(batchDir)) {
          throw new Error(`上次 VK 推送目录不存在：${batchDir}；请恢复该目录后重试`);
        }
        if (this.settings.vkPushBatchDirs?.[batchKey] !== batchDir) {
          this.settings.vkPushBatchDirs = { ...this.settings.vkPushBatchDirs, [batchKey]: batchDir };
          this.save(true);
        }
        const moves = payload.folders.map((source) => {
          const isSelected = basename(source) === '已选素材';
          const name = isSelected ? basename(dirname(source)) : basename(source);
          return { source, dest: isSelected ? join(batchDir!, name, '已选素材') : join(batchDir!, name) };
        });
        for (const move of moves) {
          if (move.source !== move.dest && existsSync(move.dest)) {
            throw new Error(`VK 推送目录已有同名文件夹，请先核对：${move.dest}`);
          }
        }
        const folders: string[] = [];
        for (const { source, dest } of moves) {
          if (source !== dest) {
            mkdirSync(dirname(dest), { recursive: true });
            const sourceCatalog = this.getTaskMediaCatalog();
            const movingVideos = sourceCatalog.videos.filter((video) => video.path.startsWith(source + '/'));
            renameSync(source, dest);
            for (const video of movingVideos) this.remapMediaPath(video.path, dest + video.path.slice(source.length), sourceCatalog.statuses[video.path]);
            for (const row of this.data.rows) {
              if (row.outputPath === source || row.outputPath?.startsWith(source + '/')) {
                row.outputPath = dest + row.outputPath.slice(source.length);
              }
            }
            this.save(true);
          }
          folders.push(dest);
        }
        // 重新推送时复用已经移动到该批次中的对应组。
        for (const suite of payload.suiteNames) {
          const moved = join(batchDir, suite);
          const target = opts?.folderMode === 'selected_assets' && existsSync(join(moved, '已选素材')) ? join(moved, '已选素材') : moved;
          if (existsSync(target) && !folders.includes(target)) folders.push(target);
        }
        payload.folders = folders;
        payload.suiteCount = folders.length;
        payload.clipCount = scanMediaCatalog(folders, this.data.rows).videos.length;
        payload.outputDir = batchDir;
        payload.replace = false;
        this.emit();
        this.log(`📁 VK 推送使用批次目录：${batchDir}`, 'info');
      }
    }
    const res = await this.vkBridge.pushToVideoKit(payload, true);
    if (res.received) {
      const sentSuites = new Set(payload.suiteNames);
      const folderSuites = new Set(payload.folders.map((p) => basename(p) === '已选素材' ? basename(dirname(p)) : basename(p)));
      const sentAt = Date.now();
      const targetRows = resendBatch ? batchRows : this.data.rows;
      for (const row of targetRows) {
        const suite = groupFolderName(row.groupName);
        if (sentSuites.has(suite) && (folderSuites.has(suite) || Boolean(row.prompt?.trim()))) row.vkDeliveredAt = sentAt;
      }
      this.save();
      this.emit();
    }
    this.log(
      `🔗 [VK联动] VideoKit 已确认载入 ${res.suiteCount} 套文件夹（${payload.clipCount} 个视频）及 ${payload.rowCount} 条生成资料到 VideoKit 文案自动剪辑${res.launched ? '（已自动拉起 VideoKit）' : ''}`,
      'success',
    );
    return {
      ...res,
      outputDir: payload.outputDir,
      folders: payload.folders,
    };
    } finally { this.vkPushBusy = false; }
  }

  async getVkBridgeStatus() {
    return this.vkBridge.getVkStatus();
  }

  /** 若任务所在标签正在限定子集运行，确保该行加入执行范围，防止运行期间改词重跑被子集过滤漏掉 */
  private ensureRowInActiveTargets(row: FlowRow) {
    const ownerTab = this.getTabOfRow(row.id) || this.getActiveTab();
    if (Array.isArray(ownerTab.activeTargetRowIds) && ownerTab.activeTargetRowIds.length > 0) {
      if (!ownerTab.activeTargetRowIds.includes(row.id)) {
        ownerTab.activeTargetRowIds = [...ownerTab.activeTargetRowIds, row.id];
      }
      if (ownerTab.id === this.getActiveTab().id) {
        this.activeTargetRowIds = new Set(ownerTab.activeTargetRowIds);
      }
    }
  }

  /**
   * 统一处理修改描述词/更换图片后的任务状态流转：
   * - 若当前正在 assigned / running：登记 pendingRegenAfterRun，等当前批次跑完后自动用新词/新图重跑（避免插件继续跑旧词却误标完成）；
   * - 若当前已完成（done / generated）或失败（failed）且修改了描述词/图片，或显式传了 markRegen / autoStart：自动转为 pending + forceRegenerate（覆盖旧片），杜绝保存修改后仍停留在「已完成」导致跳过生成。
   */
  private applyRowContentEditState(
    row: FlowRow,
    opts: { promptChanged?: boolean; imgChanged?: boolean; markRegen?: boolean; autoStart?: boolean },
  ) {
    const contentChanged = Boolean(opts.promptChanged || opts.imgChanged);
    const explicitRegen = Boolean(opts.markRegen || opts.autoStart);
    if (!contentChanged && !explicitRegen) return;

    const ownerTab = this.getTabOfRow(row.id) || this.getActiveTab();
    const outDir = this.getEffectiveOutputDirForTab(ownerTab, false);

    if (row.status === 'assigned' || row.status === 'running') {
      row.pendingRegenAfterRun = true;
      row.updatedAt = Date.now();
      row.message = '✏️ 已保存新描述词/素材，等当前批次结束后自动按新内容重新生成…';
      this.ensureRowInActiveTargets(row);
      return;
    }

    const existingVideo =
      (row.outputPath && existsSync(row.outputPath))
        ? row.outputPath
        : (outDir ? isGenerated(outDir, row.groupName) : null);
    const existingRejected = this.findRejectedClipForRow(outDir, row);
    const hasVideo =
      row.status === 'done' ||
      row.status === 'generated' ||
      Boolean(existingVideo) ||
      Boolean(existingRejected) ||
      Boolean(row.rejectedOutputPath);

    const shouldTransitionToPending =
      explicitRegen ||
      (contentChanged && (hasVideo || row.status === 'failed' || row.status === 'pending'));

    if (!shouldTransitionToPending) return;

    if (existingRejected && !row.rejectedOutputPath) row.rejectedOutputPath = existingRejected;
    if (!row.lastSuccessAccountId && row.accountId) row.lastSuccessAccountId = row.accountId;

    row.status = 'pending';
    row.forceRegenerate = Boolean(hasVideo || explicitRegen || row.forceRegenerate);
    row.pendingRegenAfterRun = false;
    row.attempts = 0;
    row.uploadAttempts = 0;
      row.uploadTimeoutAttempts = 0;
    row.uploadFailedAccountIds = [];
    row.failedAccountIds = [];
    row.accountId = undefined;
    row.accountEmail = undefined;
    row.updatedAt = Date.now();

    if (hasVideo) {
      row.message = explicitRegen
        ? '⚠️ 审核修改描述词/标记重跑，待重新生成（会覆盖已有视频）'
        : '✏️ 已修改描述词/素材，待重新生成（会覆盖已有视频）';
    } else if (explicitRegen) {
      row.message = '⚠️ 已标记为待重新生成';
    } else if (contentChanged && row.message && /失败|未找到|没找到|停止/.test(row.message)) {
      row.message = '✏️ 已保存新修改，待生成';
    }
  }

  /**
   * 内置「素材快速审核」/ 任务指令弹窗：修改某个片段任务的描述词/图片名，并可选标记重跑或立即重跑
   */
  async updateRowFromReview(payload: {
    rowId: string;
    prompt?: string;
    imageName?: string;
    imagePath?: string;
    endImageName?: string;
    endImagePath?: string;
    clearEndImage?: boolean;
    mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES' | '';
    groupName?: string;
    sourceRowId?: string;
    sourcePrompt?: string;
    markRegen?: boolean;
    autoStart?: boolean;
    fromStart?: boolean;
    keepOldVideo?: boolean;
    targetVersion?: number;
  }) {
    const row = this.rowById(payload.rowId);
    if (!row) throw new Error('未找到对应的任务行');

    if (payload.sourceRowId && payload.sourcePrompt !== undefined) {
      const srcRow = this.rowById(payload.sourceRowId);
      const nextSrcPrompt = String(payload.sourcePrompt).trim();
      if (srcRow && nextSrcPrompt && nextSrcPrompt !== srcRow.prompt) {
        const res = upsertRowPromptVersion(srcRow, nextSrcPrompt, '拆分改词');
        this.applyRowContentEditState(srcRow, { promptChanged: res.promptChanged });
      }
    }

    const prevImgDir = row.imagePath ? dirname(row.imagePath) : (row.endImagePath ? dirname(row.endImagePath) : '');
    const prevImagePath = String(row.imagePath || '').trim();
    const prevImageName = String(row.imageName || '').trim();
    const prevEndImagePath = String(row.endImagePath || '').trim();
    const prevEndImageName = String(row.endImageName || '').trim();
    const prevPrompt = String(row.prompt || '').trim();

    let needsImgResolve = false;
    let imgChanged = false;
    const directPath = String(payload.imagePath || '').trim();
    if (directPath && existsSync(directPath)) {
      const nextBase = basename(directPath);
      if (directPath !== prevImagePath || nextBase !== prevImageName) {
        imgChanged = true;
      }
      row.imagePath = directPath;
      row.imageName = nextBase;
      if (imgChanged) row.flippedPath = undefined;
      refreshRowImageMeta(row, imgChanged);
      row.updatedAt = Date.now();
    } else if (payload.imageName !== undefined) {
      const nextImg = cleanImageBase(payload.imageName);
      if (nextImg && nextImg !== row.imageName) {
        row.imageName = nextImg;
        row.imagePath = undefined;
        row.flippedPath = undefined;
        row.uploadName = undefined;
        needsImgResolve = true;
        imgChanged = true;
      }
    }

    const directEndPath = String(payload.endImagePath || '').trim();
    if (payload.clearEndImage || (payload.endImageName !== undefined && !String(payload.endImageName).trim() && !directEndPath)) {
      if (row.endImageName || row.endImagePath) {
        imgChanged = true;
      }
      row.endImageName = undefined;
      row.endImagePath = undefined;
      row.endFlippedPath = undefined;
      row.endUploadName = undefined;
      row.updatedAt = Date.now();
    } else if (directEndPath && existsSync(directEndPath)) {
      const nextEndBase = basename(directEndPath);
      if (directEndPath !== prevEndImagePath || nextEndBase !== prevEndImageName) {
        imgChanged = true;
      }
      row.endImagePath = directEndPath;
      row.endImageName = nextEndBase;
      if (directEndPath !== prevEndImagePath) row.endFlippedPath = undefined;
      refreshRowImageMeta(row, imgChanged);
      row.updatedAt = Date.now();
    } else if (payload.endImageName !== undefined) {
      const nextEndImg = cleanImageBase(payload.endImageName);
      if (nextEndImg !== prevEndImageName) {
        row.endImageName = nextEndImg || undefined;
        row.endImagePath = undefined;
        row.endFlippedPath = undefined;
        row.endUploadName = undefined;
        if (nextEndImg) needsImgResolve = true;
        imgChanged = true;
      }
    }

    if (payload.mode !== undefined) {
      const nextMode = payload.mode === 'VIDEO_FRAMES' || payload.mode === 'VIDEO_REFERENCES' ? payload.mode : undefined;
      if (row.mode !== nextMode) {
        row.mode = nextMode;
        row.updatedAt = Date.now();
      }
    }

    if (payload.groupName !== undefined) {
      const nextGroup = String(payload.groupName).replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim();
      if (nextGroup && nextGroup !== row.groupName) {
        row.groupName = nextGroup;
      }
    }
    let promptChanged = false;
    if (payload.prompt !== undefined) {
      const nextPrompt = String(payload.prompt).trim();
      if (nextPrompt && nextPrompt !== prevPrompt) {
        const res = upsertRowPromptVersion(
          row,
          nextPrompt,
          payload.markRegen || payload.autoStart ? '改词重跑' : '修改描述词',
        );
        promptChanged = res.promptChanged;
      } else if (payload.targetVersion !== undefined) {
        const sel = selectRowPromptVersion(row, payload.targetVersion);
        if (sel) promptChanged = sel.promptChanged;
      } else {
        ensureRowPromptVersions(row);
      }
    } else if (payload.targetVersion !== undefined) {
      const sel = selectRowPromptVersion(row, payload.targetVersion);
      if (sel) promptChanged = sel.promptChanged;
    }

    if (typeof payload.keepOldVideo === 'boolean') {
      row.replaceOld = !payload.keepOldVideo;
    }
    if (needsImgResolve) {
      const searchDir = prevImgDir || (row.imagePath ? dirname(row.imagePath) : '');
      if (row.imageName && !row.imagePath && searchDir) {
        const siblingCandidate = join(searchDir, row.imageName);
        if (existsSync(siblingCandidate)) {
          row.imagePath = siblingCandidate;
        }
      }
      if (row.endImageName && !row.endImagePath && searchDir) {
        const siblingEnd = join(searchDir, row.endImageName);
        if (existsSync(siblingEnd)) {
          row.endImagePath = siblingEnd;
        }
      }
      if (
        (row.imageName && !row.imagePath) ||
        (row.endImageName && !row.endImagePath)
      ) {
        if (this.settings.materialDir || searchDir) {
          findAssets([row], this.settings.materialDir || searchDir);
        }
      }
      refreshRowImageMeta(row, true);
      row.updatedAt = Date.now();
    }

    this.applyRowContentEditState(row, {
      promptChanged,
      imgChanged,
      markRegen: payload.markRegen,
      autoStart: payload.autoStart,
    });

    this.save(true);
    this.emit(true);

    if (payload.autoStart) {
      await this.startSelected([row.id], 'regenerate', payload.fromStart);
    }

    return { ok: true, row };
  }

  /** 切换任务行当前激活的描述词历史版本（V1 / V2 / V3...），可选标记重跑或立即重跑 */
  async switchPromptVersion(payload: {
    rowId: string;
    version: number;
    markRegen?: boolean;
    autoStart?: boolean;
    keepOldVideo?: boolean;
  }) {
    const row = this.rowById(payload.rowId);
    if (!row) throw new Error('未找到对应的任务行');
    const sel = selectRowPromptVersion(row, Number(payload.version) || 1);
    if (!sel) throw new Error(`未找到描述词版本 V${payload.version}`);
    if (typeof payload.keepOldVideo === 'boolean') {
      row.replaceOld = !payload.keepOldVideo;
    }
    this.applyRowContentEditState(row, {
      promptChanged: sel.promptChanged,
      markRegen: payload.markRegen,
      autoStart: payload.autoStart,
    });
    this.save(true);
    this.emit(true);
    if (payload.autoStart) {
      await this.startSelected([row.id], 'regenerate');
    }
    return { ok: true, row };
  }

  /** 直接为指定行更换主图或第二张图（尾帧/图2），并自动同步更新图片名字 */
  setRowImage(rowId: string, imagePath: string, slot: 'primary' | 'end' = 'primary') {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应的任务行');
    const cleanPath = String(imagePath || '').trim();
    if (!cleanPath || !existsSync(cleanPath)) throw new Error('所选图片文件不存在');
    if (slot === 'end') {
      const imgChanged =
        cleanPath !== String(row.endImagePath || '').trim() ||
        basename(cleanPath) !== String(row.endImageName || '').trim();
      row.endImagePath = cleanPath;
      row.endImageName = basename(cleanPath);
      row.endFlippedPath = undefined;
      refreshRowImageMeta(row, true);
      row.updatedAt = Date.now();
      this.applyRowContentEditState(row, { imgChanged: imgChanged || true });
      this.save(true);
      this.emit(true);
      this.log(`🖼 已设置任务「${row.groupName}」的第 2 张图为：${row.endImageName}`, 'success');
      return { imagePath: row.endImagePath, imageName: row.endImageName, uploadName: row.endUploadName, slot: 'end' as const };
    }
    const imgChanged = cleanPath !== String(row.imagePath || '').trim() || basename(cleanPath) !== String(row.imageName || '').trim();
    row.imagePath = cleanPath;
    row.imageName = basename(cleanPath);
    row.flippedPath = undefined;
    refreshRowImageMeta(row, true);
    row.updatedAt = Date.now();
    this.applyRowContentEditState(row, { imgChanged: imgChanged || true });
    this.save(true);
    this.emit(true);
    this.log(`🖼 已更换任务「${row.groupName}」的图片为：${row.imageName}`, 'success');
    return { imagePath: row.imagePath, imageName: row.imageName, uploadName: row.uploadName, slot: 'primary' as const };
  }

  /** 通过名字设置（或清空）指定行的第二张图，并自动在同目录/素材文件夹查找匹配 */
  setRowEndImageByName(rowId: string, endImageName: string) {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应的任务行');
    const clean = cleanImageBase(endImageName);
    if (!clean) {
      return this.clearRowEndImage(rowId);
    }
    const prevDir = row.imagePath && existsSync(row.imagePath) ? dirname(row.imagePath) : '';
    row.endImageName = clean;
    row.endImagePath = undefined;
    row.endFlippedPath = undefined;
    row.endUploadName = undefined;
    const sibling = prevDir ? join(prevDir, clean) : '';
    if (sibling && existsSync(sibling)) {
      row.endImagePath = sibling;
      refreshRowImageMeta(row, true);
    } else {
      const ownerTab = this.getTabOfRow(row.id);
      const mDir = ownerTab?.materialDir || this.settings.materialDir || prevDir;
      if (mDir) findAssets([row], mDir);
    }
    row.updatedAt = Date.now();
    this.applyRowContentEditState(row, { imgChanged: true });
    this.save(true);
    this.emit(true);
    return {
      endImageName: row.endImageName,
      endImagePath: row.endImagePath,
      endUploadName: row.endUploadName,
      matched: Boolean(row.endImagePath),
    };
  }

  /** 移除指定行的第二张图，退回单图任务 */
  clearRowEndImage(rowId: string) {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应的任务行');
    const had = Boolean(row.endImageName || row.endImagePath);
    row.endImageName = undefined;
    row.endImagePath = undefined;
    row.endFlippedPath = undefined;
    row.endUploadName = undefined;
    row.updatedAt = Date.now();
    if (had) this.applyRowContentEditState(row, { imgChanged: true });
    this.save(true);
    this.emit(true);
    return { ok: true };
  }

  /** 互换指定行的第 1 张图（首帧）与第 2 张图（尾帧） */
  swapRowImages(rowId: string) {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应的任务行');
    if (!row.endImageName && !row.endImagePath) return { ok: false };
    const [n1, p1, f1, u1] = [row.imageName, row.imagePath, row.flippedPath, row.uploadName];
    row.imageName = row.endImageName || '';
    row.imagePath = row.endImagePath;
    row.flippedPath = row.endFlippedPath;
    row.uploadName = row.endUploadName;
    row.endImageName = n1 || undefined;
    row.endImagePath = p1;
    row.endFlippedPath = f1;
    row.endUploadName = u1;
    refreshRowImageMeta(row, true);
    row.updatedAt = Date.now();
    this.applyRowContentEditState(row, { imgChanged: true });
    this.save(true);
    this.emit(true);
    this.log(`⇄ 已互换任务「${row.groupName}」的两张图片顺序`, 'info');
    return { ok: true };
  }

  /** 批量设置指定行的生成模式覆盖（undefined 表示跟随全局设置） */
  setRowsMode(ids: string[], mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES') {
    const set = new Set(ids);
    const nextMode = mode === 'VIDEO_FRAMES' || mode === 'VIDEO_REFERENCES' ? mode : undefined;
    let count = 0;
    for (const r of this.data.rows) {
      if (!set.has(r.id)) continue;
      if (r.mode !== nextMode) {
        r.mode = nextMode;
        r.updatedAt = Date.now();
        count++;
      }
    }
    this.save(true);
    this.emit(true);
    return { count };
  }

  /** 列出当前图片所在文件夹（或同套文件夹）下的全部图片，供拆分/换图弹窗内一键点选 */
  listSiblingImages(payload?: { imagePath?: string; groupName?: string }): Array<{ path: string; name: string }> {
    let dir = '';
    const refPath = String(payload?.imagePath || '').trim();
    if (refPath && existsSync(refPath)) {
      dir = dirname(refPath);
    }
    if (!dir && payload?.groupName) {
      const targetSuite = groupFolderName(payload.groupName);
      const sameSuiteRow = this.data.rows.find(
        (r) => r.imagePath && existsSync(r.imagePath) && groupFolderName(r.groupName) === targetSuite,
      );
      if (sameSuiteRow?.imagePath) {
        dir = dirname(sameSuiteRow.imagePath);
      }
    }
    if (!dir && this.settings.materialDir && existsSync(this.settings.materialDir)) {
      dir = this.settings.materialDir;
    }
    if (!dir || !existsSync(dir)) return [];

    const IMG_RE = /\.(png|jpe?g|webp|bmp|gif|avif|heic)$/i;
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith('.') && IMG_RE.test(e.name))
        .map((e) => ({ path: join(dir, e.name), name: e.name }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
        .slice(0, 300);
    } catch {
      return [];
    }
  }

  /**
   * 拆分任务：基于当前任务复制插入一条新的子任务行（紧挨在当前任务下方）
   * - 默认图片组名字为「原组名(2)」（若已有 (2) 则自动递增为 (3)、(4)…）
   * - 支持更换图片（图片名字自动同步为新图片的文件名）与修改描述词
   */
  async splitRow(payload: {
    sourceRowId: string;
    imagePath?: string;
    imageName?: string;
    groupName?: string;
    prompt?: string;
    sourcePrompt?: string;
    autoStart?: boolean;
    fromStart?: boolean;
  }) {
    const srcIdx = this.data.rows.findIndex((r) => r.id === payload.sourceRowId);
    if (srcIdx < 0) throw new Error('未找到要拆分的原任务行');
    const srcRow = this.data.rows[srcIdx];

    if (payload.sourcePrompt !== undefined) {
      const nextSrcPrompt = String(payload.sourcePrompt).trim();
      if (nextSrcPrompt && nextSrcPrompt !== srcRow.prompt) {
        srcRow.prompt = nextSrcPrompt;
        this.applyRowContentEditState(srcRow, { promptChanged: true });
      }
    }

    const baseGroup = String(srcRow.groupName || '')
      .replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '')
      .replace(/[(（]\d+[)）]$/, '')
      .trim();
    const existingGroups = new Set(
      this.data.rows.map((r) => String(r.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim()),
    );
    let suffixNum = 2;
    while (existingGroups.has(`${baseGroup}(${suffixNum})`)) {
      suffixNum++;
    }
    const finalGroupName =
      String(payload.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim() ||
      `${baseGroup}(${suffixNum})`;

    const stamp = now().toString(36);
    const newRow: FlowRow = {
      id: `${stamp}_split_${Math.random().toString(36).slice(2, 6)}`,
      imageName: srcRow.imageName,
      imagePath: srcRow.imagePath,
      uploadName: srcRow.uploadName,
      ...(srcRow.endImageName ? { endImageName: srcRow.endImageName } : {}),
      ...(srcRow.endImagePath ? { endImagePath: srcRow.endImagePath } : {}),
      ...(srcRow.endUploadName ? { endUploadName: srcRow.endUploadName } : {}),
      ...(srcRow.mode ? { mode: srcRow.mode } : {}),
      groupName: finalGroupName,
      prompt: payload.prompt !== undefined ? String(payload.prompt).trim() : srcRow.prompt,
      status: 'pending',
      attempts: 0,
      replaceOld: srcRow.replaceOld,
      updatedAt: Date.now(),
      message: `✂️ 拆分自「${srcRow.groupName}」`,
    };

    const pickedPath = String(payload.imagePath || '').trim();
    if (pickedPath && existsSync(pickedPath)) {
      newRow.imagePath = pickedPath;
      newRow.imageName = basename(pickedPath);
      newRow.flippedPath = undefined;
      refreshRowImageMeta(newRow, true);
    } else if (payload.imageName !== undefined) {
      const nextImg = cleanImageBase(payload.imageName);
      if (nextImg && nextImg !== srcRow.imageName) {
        newRow.imageName = nextImg;
        newRow.imagePath = undefined;
        newRow.flippedPath = undefined;
        newRow.uploadName = undefined;
        const srcImgDir = srcRow.imagePath ? dirname(srcRow.imagePath) : '';
        const siblingCandidate = srcImgDir ? join(srcImgDir, nextImg) : '';
        if (siblingCandidate && existsSync(siblingCandidate)) {
          newRow.imagePath = siblingCandidate;
          refreshRowImageMeta(newRow, true);
        } else {
          findAssets([newRow], this.settings.materialDir || srcImgDir);
        }
      }
    }

    let insertAt = srcIdx + 1;
    while (
      insertAt < this.data.rows.length &&
      String(this.data.rows[insertAt].groupName || '')
        .replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '')
        .replace(/[(（]\d+[)）]$/, '')
        .trim() === baseGroup
    ) {
      insertAt++;
    }
    this.data.rows.splice(insertAt, 0, newRow);

    this.save(true);
    this.emit(true);
    this.log(`✂️ 已拆分新增任务：「${newRow.groupName}」（图片：${newRow.imageName || '待选'}）`, 'success');

    if (payload.autoStart) {
      await this.startSelected([newRow.id], 'supplement', payload.fromStart);
    }

    return { ok: true, newRow, sourceRow: srcRow };
  }

  /** 手动切换指定行的图片水平翻转（flip=true 水平翻转，flip=false 恢复原图），可选 target 指定主图/第二张图/两张 */
  async flipRows(ids: string[], flip = true, rerun = false, target: 'primary' | 'end' | 'both' = 'primary') {
    const set = new Set(ids);
    let count = 0;
    for (const r of this.data.rows) {
      if (!set.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') continue;
      const doPrimary = (target === 'primary' || target === 'both') && Boolean(r.imagePath && existsSync(r.imagePath));
      const doEnd = (target === 'end' || target === 'both') && Boolean(r.endImagePath && existsSync(r.endImagePath));
      if (!doPrimary && !doEnd) continue;
      if (flip) {
        if (doPrimary && r.imagePath) {
          const flipped = await flipImage(r.imagePath, getFlowPoolDir());
          r.flippedPath = flipped;
          r.uploadName = basename(flipped);
        }
        if (doEnd && r.endImagePath) {
          const flippedEnd = await flipImage(r.endImagePath, getFlowPoolDir());
          r.endFlippedPath = flippedEnd;
          r.endUploadName = basename(flippedEnd);
        }
        if (rerun) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = '已手动水平翻转，待重新生成';
        }
        r.updatedAt = Date.now();
        count++;
      } else {
        if (doPrimary && r.imagePath) {
          r.flippedPath = undefined;
          try { r.uploadName = uploadNameFor(r.imagePath); } catch { r.uploadName = undefined; }
        }
        if (doEnd && r.endImagePath) {
          r.endFlippedPath = undefined;
          try { r.endUploadName = uploadNameFor(r.endImagePath); } catch { r.endUploadName = undefined; }
        }
        if (rerun) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = '已恢复原图，待重新生成';
        }
        r.updatedAt = Date.now();
        count++;
      }
    }
    this.save();
    this.emit();
    return { count };
  }

  // ───────────────────────────── 运行控制

  /**
   * 针对已勾选的任务直接启动生成（没勾选的任务绝不生成）：
   * - mode='supplement'（补生成选中的任务）：只生成选中任务里「未完成（待生成 + 失败）」的，已完成的保持已完成不重跑；
   * - mode='regenerate'（重新生成选中的任务）：将选中的任务全部重新生成（包括覆盖已完成视频）。
   */
  async startSelected(ids: string[], mode: 'supplement' | 'regenerate', fromStart?: boolean) {
    const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!cleanIds.length) throw new Error('请先勾选要生成的任务（默认全选）');
    const targetSet = new Set(cleanIds);
    const activeOutDir = this.ensureActiveBatchDir();
    const activeKind = this.getTabKind(this.getActiveTab());
    const isImageTab = this.isImageOutputKind(activeKind);
    // regenerate 模式只需要检查目标行自身是否已有成片，无需全盘扫描所有目录
    const todayVideos = !isImageTab && mode === 'supplement' ? this.indexTodayVideos() : null;

    let count = 0;
    for (const r of this.data.rows) {
      if (!targetSet.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') {
        if (mode === 'regenerate') {
          r.pendingRegenAfterRun = true;
          r.updatedAt = Date.now();
          r.message = '⏳ 当前批次生成中，结束后自动重新生成…';
        }
        count++;
        continue;
      }
      const todayMatches = todayVideos?.get(outputFileName(r.groupName).normalize('NFC').toLowerCase()) || [];
      const existingVideo =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (todayMatches.length === 1
            ? todayMatches[0]
            : (activeOutDir ? (isImageTab ? isGeneratedImage(activeOutDir, r.groupName) : isGenerated(activeOutDir, r.groupName)) : null));

      if (mode === 'supplement') {
        const targetRounds = Math.max(1, Math.min(10, Math.floor(Number(this.settings.generateRounds) || 1)));
        const validPaths = isImageTab
          ? (activeOutDir ? findGeneratedImagePaths(activeOutDir, r.groupName) : [])
          : this.getValidRowOutputPaths(r, activeOutDir);
        const doneRounds = isImageTab ? (validPaths.length > 0 ? 1 : 0) : validPaths.length;
        // 补生成：只要已经有足够遍数的成片（且当前不是失败态、也未被标记强制重新生成），就恢复/保持为已完成
        if (!r.forceRegenerate && existingVideo && r.status !== 'failed' && doneRounds >= targetRounds) {
          if (r.status !== 'done') r.status = 'generated';
          r.outputPath = existingVideo;
          r.outputPaths = validPaths;
          r.roundTarget = targetRounds;
          r.roundDone = doneRounds;
          r.forceRegenerate = false;
          r.message = '';
          continue;
        }
        r.outputPaths = validPaths;
        r.roundTarget = targetRounds;
        r.roundDone = r.forceRegenerate && r.replaceOld !== false ? 0 : doneRounds;
        const wasFailed = r.status === 'failed';
        r.status = 'pending';
        r.forceRegenerate = Boolean(r.forceRegenerate);
        if (wasFailed) {
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.message = '';
        } else if (!r.forceRegenerate && (r.message === '已手动停止' || /已标记重新生成/.test(r.message || ''))) {
          r.message = '';
        }
        r.accountId = undefined;
        r.accountEmail = undefined;
        count++;
      } else {
        // 重新生成选中的任务：选中的全部重跑（标记 forceRegenerate，完成后自动累加 regenCount）
        const existingRejected = this.findRejectedClipForRow(activeOutDir, r);
        const hasVideo = r.status === 'done' || r.status === 'generated' || !!existingVideo || !!existingRejected || !!r.rejectedOutputPath;
        if (existingRejected && !r.rejectedOutputPath) r.rejectedOutputPath = existingRejected;
        if (!r.lastSuccessAccountId && r.accountId) r.lastSuccessAccountId = r.accountId;
        r.status = 'pending';
        r.forceRegenerate = true;
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadTimeoutAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.message = hasVideo ? '已标记重新生成（会覆盖已有视频）' : '已标记重新生成';
        count++;
      }
    }

    const activeTab = this.getActiveTab();
    if (activeTab.running && activeTab.activeTargetRowIds) {
      const merged = new Set([...activeTab.activeTargetRowIds, ...cleanIds]);
      activeTab.activeTargetRowIds = [...merged];
      this.activeTargetRowIds = merged;
    } else {
      activeTab.activeTargetRowIds = [...targetSet];
      this.activeTargetRowIds = targetSet;
    }
    this.save();
    this.emit();

    if (count === 0) {
      throw new Error(mode === 'supplement' ? '选中的任务已全部生成完成，没有需要补生成的任务' : '选中的任务中没有可重新生成的行');
    }

    if (activeTab.running) {
      if (activeTab.paused) this.resume();
      this.log(
        `🚀 【${activeTab.name}】${mode === 'supplement' ? '补生成选中任务' : '重新生成选中任务'}：已加入执行队列（当前待执行 ${this.dispatchable(undefined, activeTab.id).length} 条）`,
        'success',
      );
      this.tick();
      return { ok: true, count: this.dispatchable(undefined, activeTab.id).length };
    }

    await this.start(fromStart, cleanIds);
    return { ok: true, count: this.dispatchable(undefined, activeTab.id).length };
  }

  async start(fromStart?: boolean, targetRowIds?: string[] | null) {
    this.syncToActiveTab();
    const activeTab = this.getActiveTab();
    if (activeTab.running) {
      if (activeTab.paused) this.resume();
      return { ok: true };
    }
    const wasAnyTabRunning = this.ensureTaskTabs().some((t) => Boolean(t.running));
    const activeKind = this.getTabKind(activeTab);
    const isImageTab = this.isImageOutputKind(activeKind);
    const s = this.settings;
    const kindPool = this.getPoolForKind(activeKind);
    const kindAccountIds = kindPool.accountIds;
    if (!this.data.rows.length) throw new Error('当前任务标签表格是空的，请先粘贴任务');
    if (!s.outputDir) throw new Error(isImageTab ? '请先选择图片保存文件夹' : '请先选择视频保存文件夹');
    if (!kindAccountIds.length) throw new Error(`请先为「${this.getTabKindLabelPrefix(activeKind)}」勾选参与轮换的账号`);
    const settings = await db.Settings.getSettings().catch(() => null as any);
    const chrome = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
    if (!chrome) throw new Error('没有找到 Chrome，请在「设置」里配置浏览器路径');

    const targetList = Array.isArray(targetRowIds) && targetRowIds.length > 0 ? targetRowIds : null;
    activeTab.activeTargetRowIds = targetList;
    this.activeTargetRowIds = targetList ? new Set(targetList) : null;
    const activeOutDir = this.ensureActiveBatchDir();
    activeTab.currentBatchSubdir = this.settings.currentBatchSubdir || '';

    refreshExistingImages(this.data.rows);
    const missingRows = this.data.rows.filter((r) => this.isRowMissingAssets(r, activeKind));
    if (missingRows.length && s.materialDir) findAssets(missingRows, s.materialDir, this.allowsZeroRefKind(activeKind));
    for (const r of this.data.rows) {
      r.tabId = activeTab.id;
      if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
    }
    this.refreshGenerated();
    const versionMap = isImageTab ? new Map<string, string[]>() : this.syncTabMultiRoundVersions(activeTab, activeOutDir);
    const targetRounds = Math.max(1, Math.min(10, Math.floor(Number(s.generateRounds) || 1)));
    const roundMode = s.multiRoundMode === 'by_clip' ? 'by_clip' : 'by_round';
    activeTab.targetRounds = targetRounds;
    activeTab.multiRoundMode = roundMode;

    for (const r of this.data.rows) {
      if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
      if (r.status === 'generated' || r.status === 'done') {
        r.forceRegenerate = false;
      }
      const validPaths = isImageTab
        ? findGeneratedImagePaths(activeOutDir, r.groupName)
        : (versionMap.get(r.id) || this.getValidRowOutputPaths(r, activeOutDir));
      r.outputPaths = validPaths;
      if (!r.forceRegenerate) {
        const p =
          (r.outputPath && existsSync(r.outputPath) && !r.outputPath.split(/[/\\]/).some((part) => excludedMediaDirs.has(part)))
            ? r.outputPath
            : validPaths[0] || (isImageTab ? isGeneratedImage(activeOutDir, r.groupName) : isGenerated(activeOutDir, r.groupName));
        if (p && r.status !== 'done') {
          r.status = 'generated';
          r.outputPath = p;
        }
      }
      const inScope = !this.activeTargetRowIds || this.activeTargetRowIds.has(r.id);
      if (!inScope) continue;
      r.roundTarget = targetRounds;
      r.roundDone = r.forceRegenerate && r.replaceOld !== false ? 0 : (isImageTab ? (validPaths.length > 0 ? 1 : 0) : validPaths.length);
    }

    if (targetRounds <= 1) {
      activeTab.currentRound = 1;
    } else if (roundMode === 'by_clip') {
      activeTab.currentRound = 1;
      for (const r of this.data.rows) {
        const inScope = !this.activeTargetRowIds || this.activeTargetRowIds.has(r.id);
        if (!inScope || r.forceRegenerate || r.status === 'failed') continue;
        if (!this.isRowMissingAssets(r, activeKind) && r.prompt && r.groupName && (r.roundDone || 0) < targetRounds) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.failedAccountIds = [];
          r.uploadFailedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = (r.roundDone || 0) > 0 ? `已完成 ${r.roundDone}/${targetRounds} 遍，待继续生成…` : '';
        }
      }
    } else {
      const scopedCandidates = this.data.rows.filter((r) => {
        const inScope = !this.activeTargetRowIds || this.activeTargetRowIds.has(r.id);
        return inScope && r.status !== 'failed' && Boolean(!this.isRowMissingAssets(r, activeKind) && r.prompt && r.groupName) && (r.forceRegenerate || (r.roundDone || 0) < targetRounds);
      });
      const minDone = scopedCandidates.length > 0
        ? Math.min(...scopedCandidates.map((r) => (r.forceRegenerate ? 0 : (r.roundDone || 0))))
        : targetRounds;
      const initialRound = scopedCandidates.length > 0 ? Math.min(targetRounds, minDone + 1) : targetRounds;
      activeTab.currentRound = initialRound;
      for (const r of scopedCandidates) {
        if (r.forceRegenerate) continue;
        if ((r.roundDone || 0) < initialRound) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadTimeoutAttempts = 0;
          r.failedAccountIds = [];
          r.uploadFailedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = initialRound > 1 ? `等待第 ${initialRound}/${targetRounds} 轮生成…` : '';
        }
      }
    }

    activeTab.running = true;
    activeTab.paused = false;
    activeTab.startedAt = now();
    this.recomputeGlobalRunFlags();

    const ready = this.dispatchable(undefined, activeTab.id).length;
    if (!ready) {
      activeTab.running = false;
      this.recomputeGlobalRunFlags();
      throw new Error('选中的任务中没有可生成的行（都已生成 / 失败 / 未找到素材）');
    }

    // 仅 Google Flow 视频标签依赖 FlowCue 插件 18188 端口；Flow生图 / GPT生图 / Dola视频 / RH视频 均走原生 CDP 直控
    if (activeKind === 'video') {
      const res = await this.server.start();
      if (!res.ok) {
        activeTab.running = false;
        this.recomputeGlobalRunFlags();
        this.serverError = res.error;
        this.emit();
        throw new Error(res.error);
      }
      this.serverError = undefined;
    }

    const resetToStart = fromStart !== undefined ? fromStart : s.startOrderMode === 'from_start';
    if (resetToStart) {
      kindPool.lastLaunchedAccountId = 0;
      if (this.normalizeKind(this.data.settings.workbenchKind) === activeKind) {
        this.lastLaunchedAccountId = 0;
        this.data.settings.lastLaunchedAccountId = 0;
      }
    } else if (this.normalizeKind(this.data.settings.workbenchKind) === activeKind) {
      this.lastLaunchedAccountId = kindPool.lastLaunchedAccountId || this.data.settings.lastLaunchedAccountId || 0;
    }
    if (!wasAnyTabRunning) {
      this.accountStates = {};
    }

    for (const id of kindAccountIds) {
      if (this.slots.has(id)) continue;
      if (wasAnyTabRunning && (this.accountStates[id]?.state === 'error' || this.accountStates[id]?.state === 'exhausted')) continue;
      const cd = this.getAccountCooldownStatus(id, activeKind);
      if (cd.refreshedSinceExhausted) {
        if (activeKind === 'image') this.record(id).imageExhaustedAt = undefined;
        else if (activeKind === 'gpt_image') { this.record(id).gptQuotaResetAt = undefined; this.record(id).gptQuotaResetHint = undefined; }
        else if (activeKind === 'dola_video') { this.record(id).dolaExhaustedUtcDay = undefined; this.record(id).dolaPoints = null; }
        else if (activeKind === 'rh_video') this.record(id).rhExhaustedAt = undefined;
        else this.record(id).exhaustedAt = undefined;
      }
      if (cd.inCooldown) {
        this.accountStates[id] = { state: 'cooldown', message: cd.message };
      } else {
        this.accountStates[id] = { state: 'queued' };
      }
    }
    this.consecutiveFailures = 0;
    this.alert = null;
    this.recomputeGlobalRunFlags();
    if (!wasAnyTabRunning) {
      this.lastBatchLaunchAt = 0;
    }
    this.save(true);
    const missing = this.data.rows.filter((r) => r.status === 'pending' && this.isRowMissingAssets(r, isImageTab)).length;
    const modeLabel = resetToStart || !kindPool.lastLaunchedAccountId ? '从第 1 个账号开始' : '接着上次选号进度继续';
    const roundLabel =
      targetRounds > 1
        ? `，多轮生成：共 ${targetRounds} 遍（${roundMode === 'by_clip' ? '单片完成直接下一遍' : `整批按轮 · 当前第 ${activeTab.currentRound || 1}/${targetRounds} 轮`}）`
        : '';
    const imgSummary = isImageTab
      ? ` · 🖼生图(${s.imageModel || 'nano_banana_2_1'} / ${s.imageAspectRatio || '9:16'} / x${s.imageCount || 2} / ${s.imageDownloadRes || '2K'} / 单号并发${s.imagePerAccountConcurrency || 3})`
      : '';
    const activeMaxConc = this.getMaxConcurrentForKind(activeKind);
    const activeSlotUnit = activeKind === 'image' && s.imageBrowserEngine === 'firefox' ? '个火狐容器' : '个浏览器';
    this.log(`🚀 【${activeTab.name}】开始（${modeLabel}${roundLabel}${imgSummary}）：${ready} 行待生成${missing ? `（另有 ${missing} 行没找到素材，会跳过）` : ''}，共 ${kindAccountIds.length} 个【${this.getTabKindLabelPrefix(activeKind)}】专属账号参与轮换（同时运行上限 ${activeMaxConc} ${activeSlotUnit}）`, 'success');
    if (!this.tickTimer) this.tickTimer = setInterval(() => this.tick(), 2000);
    this.tick();
    return { ok: true };
  }

  pause() {
    const activeTab = this.getActiveTab();
    if (!activeTab.running) return;
    activeTab.paused = true;
    this.recomputeGlobalRunFlags();
    this.save();
    this.log(`⏸ 已暂停【${activeTab.name}】：该标签不再分配新任务（正在生成的会继续完成）`, 'warn');
  }

  resume() {
    const activeTab = this.getActiveTab();
    if (!activeTab.running && !this.running) return;
    activeTab.paused = false;
    this.alert = null;
    this.consecutiveFailures = 0;
    this.recomputeGlobalRunFlags();
    this.save();
    this.log(`▶️ 已继续运行【${activeTab.name}】`, 'success');
    this.tick();
  }

  ackAlert() {
    this.alert = null;
    this.recomputeGlobalRunFlags();
    this.emit();
  }

  private restoreCompletedMultiRoundRowsOnStop(rows: FlowRow[]) {
    for (const r of rows) {
      if (
        r.status === 'pending' &&
        !r.forceRegenerate &&
        r.outputPath &&
        existsSync(r.outputPath) &&
        !r.outputPath.split(/[/\\]/).some((part) => excludedMediaDirs.has(part))
      ) {
        r.status = 'done';
        r.message = '';
      }
    }
  }

  async stop(stopAll = false) {
    const tabs = this.ensureTaskTabs();
    const runningTabs = tabs.filter((t) => Boolean(t.running));
    const activeTab = this.getActiveTab();

    // 若当前有多个任务标签同时在跑，且用户只点停止当前标签（stopAll=false），则只停止当前标签，不打断其它标签的浏览器
    if (!stopAll && runningTabs.length > 1 && activeTab.running) {
      activeTab.running = false;
      activeTab.paused = false;
      activeTab.activeTargetRowIds = null;
      this.activeTargetRowIds = null;
      this.recomputeGlobalRunFlags();
      const activeRowIdSet = new Set(activeTab.rows.map((r) => r.id));
      const slotsForThisTab = [...this.slots.values()].filter((s) =>
        s.chunkRowIds.some((id) => activeRowIdSet.has(id)),
      );
      this.log(`⏹ 正在停止【${activeTab.name}】（释放该标签占用的 ${slotsForThisTab.length} 个浏览器，其余运行中标签继续执行）…`, 'warn');
      for (const s of slotsForThisTab) {
        if (s.clientId) this.server.notify(s.clientId, 'stop_tasks', {});
        this.releaseChunk(s, '已手动停止当前标签', false);
      }
      this.restoreCompletedMultiRoundRowsOnStop(activeTab.rows);
      await Promise.all(slotsForThisTab.map((s) => this.closeSlot(s, 'finished', `已停止【${activeTab.name}】`)));
      this.save(true);
      this.emit();
      return;
    }

    if (!this.running && !this.slots.size) {
      for (const t of tabs) {
        t.running = false;
        t.paused = false;
        t.activeTargetRowIds = null;
        this.restoreCompletedMultiRoundRowsOnStop(t.rows);
      }
      this.recomputeGlobalRunFlags();
      this.server.stop();
      this.emit();
      return;
    }
    for (const t of tabs) {
      t.running = false;
      t.paused = false;
      t.activeTargetRowIds = null;
    }
    this.running = false;
    this.paused = false;
    this.activeTargetRowIds = null;
    this.log('⏹ 正在停止：通知插件停止并关闭轮换池打开的浏览器…', 'warn');
    const slots = [...this.slots.values()];
    for (const s of slots) {
      if (s.clientId) this.server.notify(s.clientId, 'stop_tasks', {});
      this.releaseChunk(s, '已手动停止', false);
    }
    for (const t of tabs) {
      this.restoreCompletedMultiRoundRowsOnStop(t.rows);
    }
    await Promise.all(slots.map((s) => this.closeSlot(s, 'finished', '已停止')));
    this.server.stop();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.save(true);
    this.log('⏹ 已停止', 'warn');
  }

  async skipAccount(accountId: number, reasonMsg = '已手动跳过', finalState: FlowAccountRunState = 'skipped') {
    const slot = this.slots.get(accountId);
    const email = slot?.email || `#${accountId}`;
    if (slot) {
      if (slot.clientId) this.server.notify(slot.clientId, 'stop_tasks', {});
      this.releaseChunk(slot, '账号被跳过，未完成任务已退回队列', false);
      await this.closeSlot(slot, finalState, reasonMsg);
    } else if (this.accountStates[accountId]) {
      this.accountStates[accountId] = { state: finalState, message: reasonMsg };
    }
    this.log(`⏭ 已跳过账号 ${email}（${reasonMsg}）`);
    if (this.running && !this.paused && !this.alert) {
      this.lastBatchLaunchAt = 0;
      void this.tick();
    }
  }

  /**
   * 供悬浮窗 / 插件 / 账号池调用：一键跳过某浏览器账号，标记为「🚨异常账号」并关闭当前账号（当天不再被打开使用，次日自动恢复复测）
   */
  async skipAndMarkAccount(
    target: { accountId?: number; pid?: number; email?: string },
    opts?: { markAbnormal?: boolean; uncheckFromPool?: boolean; reason?: string },
  ): Promise<{ ok: boolean; email?: string; accountId?: number; abnormalCount?: number; unchecked?: boolean; message: string }> {
    let accountId = target.accountId;
    let email = String(target.email || '').trim().toLowerCase();
    let pid = target.pid;

    if (accountId == null && pid) {
      for (const s of this.slots.values()) {
        if (s.pid === pid) {
          accountId = s.accountId;
          email = s.email;
          break;
        }
      }
      if (accountId == null && !email) {
        const hitEmail = [...emailToPidMap.entries()].find(([, p]) => p === pid)?.[0];
        if (hitEmail) email = hitEmail.trim().toLowerCase();
      }
    }

    if (accountId == null && email) {
      for (const s of this.slots.values()) {
        if (s.email.toLowerCase() === email) {
          accountId = s.accountId;
          if (!pid) pid = s.pid;
          break;
        }
      }
    }

    if (accountId == null || !email) {
      const all = await db.Account.getAllAccounts().catch(() => [] as any[]);
      if (accountId != null) {
        const hit = all.find((a: any) => a.id === accountId);
        if (hit) email = String(hit.email || '').trim();
      } else if (email) {
        const hit = all.find((a: any) => String(a.email || '').trim().toLowerCase() === email);
        if (hit) {
          accountId = hit.id;
          email = String(hit.email || '').trim();
        }
      }
    }

    const markAbn = opts?.markAbnormal !== false;
    const uncheck = opts?.uncheckFromPool === true;
    const reasonText = opts?.reason || (markAbn ? '🚨 触发异常限制，已关闭（今日不再打开使用）' : '⏭ 从悬浮窗手动跳过换号');

    let abnormalCount = 0;
    let unchecked = false;

    if (accountId != null) {
      if (markAbn) {
        this.markAbnormal(accountId, 'inc', 0);
        const rec = this.record(accountId);
        rec.lastError = reasonText;
        abnormalCount = rec.abnormalCount || 1;
      }
      if (uncheck) {
        const targetKind = this.slots.get(accountId)?.kind || this.normalizeKind(this.data.settings.workbenchKind);
        const targetPool = this.getPoolForKind(targetKind);
        const prevLen = targetPool.accountIds.length;
        targetPool.accountIds = targetPool.accountIds.filter((id) => id !== accountId);
        targetPool.accountBatches = targetPool.accountBatches.map((b) =>
          b.id === targetPool.activeBatchId ? { ...b, accountIds: (b.accountIds || []).filter((id) => id !== accountId) } : b,
        );
        unchecked = targetPool.accountIds.length < prevLen;
        if (this.normalizeKind(this.data.settings.workbenchKind) === targetKind) {
          this.loadKindPoolToTopLevel(targetKind);
        }
      }
      const targetState: FlowAccountRunState = markAbn ? 'cooldown' : 'skipped';
      if (this.slots.has(accountId)) {
        await this.skipAccount(accountId, reasonText, targetState);
      } else {
        this.accountStates[accountId] = { state: targetState, message: reasonText };
        if (pid && isPidAlive(pid)) {
          try { await Promise.race([closeChromeProcess(pid), new Promise((r) => setTimeout(r, 10000))]); } catch { }
          try { taskManager.unregisterExternalBrowser(accountId, pid); } catch { }
          try { if (email && emailToPidMap.get(email) === pid) emailToPidMap.delete(email); } catch { }
        }
      }
      this.save(true);
      this.emit();
      const msg = markAbn
        ? `已将 ${email || `#${accountId}`} 标记为【🚨异常 ×${abnormalCount}】，已直接关闭浏览器换下一个号（今日不再打开使用）`
        : `已跳过并关闭 ${email || `#${accountId}`}，换下一个号`;
      this.log(`🚫 ${msg}`, markAbn ? 'warn' : 'info');
      return { ok: true, email, accountId, abnormalCount, unchecked, message: msg };
    }

    // 兜底：没找到对应账号 ID，但有 pid 时直接关闭该浏览器
    if (pid && isPidAlive(pid)) {
      try { await Promise.race([closeChromeProcess(pid), new Promise((r) => setTimeout(r, 10000))]); } catch { }
      return { ok: true, email, message: '已关闭该浏览器窗口' };
    }
    return { ok: false, message: '未找到该窗口对应的账号' };
  }

  /** 清除某个（或一批）账号记住的项目链接（下次会重新新建项目） */
  clearAccountProject(accountId: number | number[]) {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    for (const id of ids) {
      const rec = this.record(Number(id));
      rec.lastProjectUrl = undefined;
      rec.projectGenerated = 0;
      rec.projectUploadedImages = [];
    }
    this.save();
    this.emit();
  }

  clearCooldown(accountId: number | number[]) {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    const tk = todayKey();
    for (const id of ids) {
      const numId = Number(id);
      if (!Number.isFinite(numId)) continue;
      const rec = this.record(numId);
      rec.exhaustedAt = undefined;
      rec.imageExhaustedAt = undefined;
      rec.gptQuotaResetAt = undefined;
      rec.gptQuotaResetHint = undefined;
      rec.gptUploadLimitUntil = undefined;
      rec.dolaExhaustedUtcDay = undefined;
      rec.rhExhaustedAt = undefined;
      // 同步放行当日异常冷却（保留历史 abnormalCount 不抹除）
      rec.abnormalForceBypassDay = tk;
      const cd = this.getAccountCooldownStatus(numId);
      if (!this.slots.has(numId) && (this.accountStates[numId]?.state === 'cooldown' || this.accountStates[numId]?.state === 'exhausted')) {
        this.accountStates[numId] = cd.inCooldown
          ? { state: 'cooldown', message: cd.message }
          : { state: 'queued' };
      }
    }
    this.save();
    this.emit(true);
    if (this.running && !this.paused) {
      setTimeout(() => this.tick(), 50);
    }
  }

  /** 单号或批量「强制使用」：清空各类额度冷却 + 当日强制放行异常拦截（不抹除历史异常次数）+ 立刻入队，运行中秒拉起 */
  forceUseAccounts(accountId: number | number[]): { count: number } {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    const tk = todayKey();
    let count = 0;
    for (const id of ids) {
      const numId = Number(id);
      if (!Number.isFinite(numId)) continue;
      const rec = this.record(numId);
      rec.exhaustedAt = undefined;
      rec.imageExhaustedAt = undefined;
      rec.gptQuotaResetAt = undefined;
      rec.gptQuotaResetHint = undefined;
      rec.gptUploadLimitUntil = undefined;
      rec.dolaExhaustedUtcDay = undefined;
      rec.rhExhaustedAt = undefined;
      rec.abnormalForceBypassDay = tk;
      if (!this.slots.has(numId)) {
        this.accountStates[numId] = { state: 'queued', message: '⚡ 已强制启用，等待启动' };
      }
      count++;
    }
    if (count > 0) {
      this.log(`⚡ 已强制启用 ${count} 个账号（已解除今日异常与额度冷却，保留历史异常计数）`, 'info');
    }
    this.save();
    this.emit(true);
    if (this.running && !this.paused) {
      setTimeout(() => this.tick(), 50);
    }
    return { count };
  }

  /** 将账号当前的异常状态同步到全局账号标签（🚨异常账号 / 🟢异常暂时缓解） */
  private syncAbnormalMetaTag(numId: number, rec: FlowAccountRecord, baseTags?: string[]) {
    try {
      const curTags = Array.isArray(baseTags)
        ? baseTags
        : (Array.isArray(getAccountMeta([numId])[numId]?.tags) ? getAccountMeta([numId])[numId].tags : []);
      const cleaned = curTags.filter(
        (t) => t !== '异常账号' && t !== '🚨异常账号' && t !== '🟢异常暂时缓解' && !/^🚨异常×\d+$/.test(t),
      );
      if ((rec.abnormalCount || 0) > 0) {
        if (rec.abnormalRelieved) {
          cleaned.push('🟢异常暂时缓解');
        } else {
          cleaned.push('🚨异常账号');
        }
      }
      setAccountMeta(numId, { tags: cleaned });
      try { IPC.send('accountMetaChange', numId); } catch { }
    } catch { }
  }

  /** 标记（或清除）账号的「异常账号」累计次数（同一自然日内不论触发或标记多少次只记 1 次），并同步到全局账号标签 */
  markAbnormal(accountId: number | number[], mode: 'inc' | 'clear' = 'inc', _debounceMs = 0): { count: number; alreadyToday?: boolean } {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    let updated = 0;
    let anyAlreadyToday = false;
    const tk = todayKey();
    const metaMap = getAccountMeta(ids.map(Number));
    for (const rawId of ids) {
      const numId = Number(rawId);
      if (!Number.isFinite(numId)) continue;
      const rec = this.record(numId);
      if (mode === 'inc') {
        const sameDay =
          (rec.lastAbnormalDay === tk || (rec.lastAbnormalAt != null && todayKey(rec.lastAbnormalAt) === tk)) &&
          (rec.abnormalCount || 0) > 0;
        rec.abnormalRelieved = false;
        rec.abnormalRelievedAt = undefined;
        rec.abnormalForceBypassDay = undefined;
        if (sameDay) {
          anyAlreadyToday = true;
          rec.lastAbnormalAt = now();
          rec.lastAbnormalDay = tk;
        } else {
          rec.abnormalCount = (rec.abnormalCount || 0) + 1;
          rec.lastAbnormalAt = now();
          rec.lastAbnormalDay = tk;
          updated++;
        }
      } else {
        rec.abnormalCount = 0;
        rec.lastAbnormalAt = undefined;
        rec.lastAbnormalDay = undefined;
        rec.abnormalRelieved = undefined;
        rec.abnormalRelievedAt = undefined;
        rec.abnormalForceBypassDay = undefined;
        if (!this.slots.has(numId) && this.accountStates[numId]?.state === 'cooldown') {
          const cd = this.getAccountCooldownStatus(numId);
          if (!cd.inCooldown) this.accountStates[numId] = { state: 'queued' };
        }
        updated++;
      }
      this.syncAbnormalMetaTag(numId, rec, metaMap[numId]?.tags);
    }
    this.save();
    this.emit(true);
    if (mode === 'clear' && this.running && !this.paused) {
      setTimeout(() => this.tick(), 50);
    }
    return { count: updated, alreadyToday: anyAlreadyToday };
  }

  // ───────────────────────────── 行状态

  /** 获取当前所有正在任意浏览器中执行或正在落盘保存的行 ID 集合，严防自动重试行被重复分配 */
  private getInFlightRowIds(): Set<string> {
    const ids = new Set<string>();
    for (const s of this.slots.values()) {
      for (const id of s.chunkRowIds) ids.add(id);
      for (const id of s.finalizing.keys()) ids.add(id);
    }
    return ids;
  }

  /** 判断某一行是否已在该账号上测试失败过（上传失败或生成失败均需换不同账号重试） */
  private isRowBlockedForAccount(r: FlowRow, accountId: number): boolean {
    const uploadFailed = Array.isArray(r.uploadFailedAccountIds) && r.uploadFailedAccountIds.includes(accountId);
    const genFailed = Array.isArray(r.failedAccountIds) && r.failedAccountIds.includes(accountId);
    if (!uploadFailed && !genFailed) return false;
    // 若用户勾选的账号池里还有其他未测过该行的账号，严格禁止重复分配给已失败过的同一账号
    const rowKind = this.getTabKind(this.getTabOfRow(r.id));
    const poolIds = this.getAccountIdsForKind(rowKind);
    const hasUntestedInPool = poolIds.some(
      (id) => !r.uploadFailedAccountIds?.includes(id) && !r.failedAccountIds?.includes(id),
    );
    if (hasUntestedInPool) return true;
    // 若勾选的账号总数较少（如不足 5 个）且池内所有账号都已测过一轮，则至少避免连续分配给刚失败的同一个账号
    if (poolIds.length > 1) {
      const lastUp = r.uploadFailedAccountIds?.[r.uploadFailedAccountIds.length - 1];
      const lastGen = r.failedAccountIds?.[r.failedAccountIds.length - 1];
      if (lastUp === accountId || lastGen === accountId) return true;
    }
    return false;
  }

  private dispatchable(forAccountId?: number, onlyTabId?: string): FlowRow[] {
    this.syncToActiveTab();
    const inFlight = this.getInFlightRowIds();
    const tabs = this.ensureTaskTabs()
      .filter((t) => t.running && !t.paused && (!onlyTabId || t.id === onlyTabId));
    const out: FlowRow[] = [];
    for (const t of tabs) {
      const targetSet =
        Array.isArray(t.activeTargetRowIds) && t.activeTargetRowIds.length > 0
          ? new Set(t.activeTargetRowIds)
          : null;
      const startedMultiPass: FlowRow[] = [];
      const normalPending: FlowRow[] = [];
      const preferInProgress = t.multiRoundMode === 'by_clip';
      const tabKind = this.getTabKind(t);
      if (forAccountId != null && !this.getAccountIdsForKind(tabKind).includes(forAccountId)) continue;
      const recForAcc = forAccountId != null ? this.record(forAccountId) : null;
      const gptUploadLimited = Boolean(
        tabKind === 'gpt_image' && recForAcc?.gptUploadLimitUntil && recForAcc.gptUploadLimitUntil > now(),
      );
      for (const r of t.rows) {
        r.tabId = t.id;
        if (r.status !== 'pending' || this.isRowMissingAssets(r, tabKind) || !r.groupName) continue;
        // Inf 数字人提示词选填，其他平台均需非空提示词
        if (!(tabKind === 'rh_video' && (this.settings.rhModule || 'multi') === 'inf') && !r.prompt) continue;
        if (targetSet && !targetSet.has(r.id)) continue;
        if (inFlight.has(r.id)) continue;
        if (forAccountId != null && this.isRowBlockedForAccount(r, forAccountId)) continue;
        // GPT 上传受限时，跳过带参考图任务，仍可承接 0 参考图纯文生图任务
        if (gptUploadLimited) {
          const hasRefs = Boolean(
            (r.imagePath && existsSync(r.imagePath)) ||
            (r.endImagePath && existsSync(r.endImagePath)) ||
            (Array.isArray(r.extraImagePaths) && r.extraImagePaths.some((p) => p && existsSync(p))),
          );
          if (hasRefs) continue;
        }
        // RH 防重复扣费：已产生远端 taskId 的行优先回原账号查询/下载，绝不发给其他号重提
        if (tabKind === 'rh_video' && r.rhRemoteTaskId && r.rhRemoteAccountId && forAccountId != null && r.rhRemoteAccountId !== forAccountId) {
          continue;
        }
        // Dola 已有会话 ID 的行优先回原账号续查
        if (tabKind === 'dola_video' && r.dolaConversationId && r.dolaAccountId && forAccountId != null && r.dolaAccountId !== forAccountId) {
          continue;
        }
        if (preferInProgress && (r.roundDone || 0) > 0 && (r.roundDone || 0) < (r.roundTarget || 1)) {
          startedMultiPass.push(r);
        } else {
          normalPending.push(r);
        }
      }
      out.push(...startedMultiPass, ...normalPending);
    }
    return out;
  }

  private rowById(id: string): FlowRow | undefined {
    const direct = this.data.rows.find((r) => r.id === id);
    if (direct) return direct;
    for (const t of this.ensureTaskTabs()) {
      const hit = t.rows.find((r) => r.id === id);
      if (hit) return hit;
    }
    return undefined;
  }

  /** 获取单张图片的标准上传标识（小写文件名） */
  private getSingleImageKey(imgPath?: string, flippedPath?: string, uploadName?: string, fallback?: string): string {
    if (flippedPath && existsSync(flippedPath)) {
      return basename(flippedPath).trim().toLowerCase();
    }
    if (uploadName) {
      return String(uploadName).trim().toLowerCase();
    }
    if (imgPath && existsSync(imgPath)) {
      try {
        return uploadNameFor(imgPath).trim().toLowerCase();
      } catch {
        return basename(imgPath).trim().toLowerCase();
      }
    }
    return String(imgPath || fallback || '').trim().toLowerCase();
  }

  /** 获取某一行需要上传的全部图片标识列表（支持单图、双图及生图多参考图 extraImagePaths，自动去重） */
  private getRowUploadKeys(r: FlowRow): string[] {
    if (r.imagePath && existsSync(r.imagePath) && !r.flippedPath && !r.uploadName) {
      try { r.uploadName = uploadNameFor(r.imagePath); } catch { }
    }
    if (r.endImagePath && existsSync(r.endImagePath) && !r.endFlippedPath && !r.endUploadName) {
      try { r.endUploadName = uploadNameFor(r.endImagePath); } catch { }
    }
    const keys: string[] = [];
    const k1 = this.getSingleImageKey(r.imagePath, r.flippedPath, r.uploadName, r.imageName || r.groupName || r.id);
    if (k1) keys.push(k1);
    if (r.endImagePath || r.endImageName) {
      const k2 = this.getSingleImageKey(r.endImagePath, r.endFlippedPath, r.endUploadName, r.endImageName);
      if (k2 && !keys.includes(k2)) keys.push(k2);
    }
    if (Array.isArray(r.extraImagePaths) && r.extraImagePaths.length) {
      for (let i = 0; i < r.extraImagePaths.length; i++) {
        const ep = r.extraImagePaths[i];
        const eName = Array.isArray(r.extraUploadNames) ? r.extraUploadNames[i] : undefined;
        const ke = this.getSingleImageKey(ep, undefined, eName, ep);
        if (ke && !keys.includes(ke)) keys.push(ke);
      }
    }
    return keys;
  }

  /** 获取某一行所对应的标准上传图片组合标识（单图返回主图 key，多图返回组合 key） */
  private getRowImageKey(r: FlowRow): string {
    const keys = this.getRowUploadKeys(r);
    if (keys.length > 0) return keys.join('+');
    return String(r.imageName || r.groupName || r.id || '').trim().toLowerCase();
  }

  /** 记录某账号当前 Flow 项目已成功上传的图片标识（最多保留 60 条） */
  private recordAccountUploadedImages(accountId: number, keys: string[]) {
    const rec = this.record(accountId);
    const cur = Array.isArray(rec.projectUploadedImages) ? [...rec.projectUploadedImages] : [];
    for (const raw of keys) {
      const k = String(raw || '').trim().toLowerCase();
      if (!k) continue;
      const idx = cur.indexOf(k);
      if (idx >= 0) cur.splice(idx, 1);
      cur.push(k);
    }
    rec.projectUploadedImages = cur.slice(-60);
  }

  private clearAccountUploadedImages(accountId: number) {
    const rec = this.record(accountId);
    rec.projectUploadedImages = [];
  }

  /**
   * 为指定浏览器槽位智能分包领取最多 want 条任务：
   * 1. 同一浏览器单批任务保持在同一任务标签（Tab）内，方便清晰落盘与统计；
   * 2. 按图片（imageKey）预先归类分包：
   *    - 第一优先级：当前账号项目里已经存有的图片（或启动时指定的 preferredImageKey），直接0上传复用；
   *    - 第二优先级：同图片段数 >= want 的完整单图包（实现「传 1 张图连跑 4 个同图片段」）；
   *    - 第三优先级：同图片段数较多的图片组 + 尾数拼包（避免只剩零散片段时浪费单号配额）。
   */
  private selectChunkForSlot(slot: Slot, want: number): FlowRow[] {
    if (want <= 0) return [];
    const allAvail = this.dispatchable(slot.accountId);
    if (!allAvail.length) return [];

    const rec = this.record(slot.accountId);
    const uploadedSet = new Set(
      (rec.lastProjectUrl && Array.isArray(rec.projectUploadedImages) ? rec.projectUploadedImages : [])
        .map((k) => String(k || '').trim().toLowerCase())
        .filter(Boolean),
    );

    // 先按标签顺序选择该账号可执行的最高优先级任务，再在标签内复用图片。
    const targetTabId = allAvail[0].tabId;

    const tabRows = targetTabId ? allAvail.filter((r) => r.tabId === targetTabId) : allAvail;
    if (!tabRows.length) return allAvail.slice(0, want);

    // 按 imageKey 分组（保持原表格顺序）
    const groups = new Map<string, FlowRow[]>();
    for (const r of tabRows) {
      const k = this.getRowImageKey(r);
      const list = groups.get(k);
      if (list) list.push(r);
      else groups.set(k, [r]);
    }

    // 1) 若启动该槽位时预绑定了 preferredImageKey 且仍有待跑行，优先取该图
    if (slot.preferredImageKey && groups.has(slot.preferredImageKey)) {
      const g = groups.get(slot.preferredImageKey)!;
      slot.preferredImageKey = undefined;
      const allKeysUploaded = this.getRowUploadKeys(g[0]).every((k) => uploadedSet.has(k));
      if (g.length >= want || allKeysUploaded) {
        return g.slice(0, want);
      }
      // 如果预绑定图不足 want 条且并非已存在旧图，则把该图放在最前并允许后续同标签尾数拼包
      const picked = [...g];
      groups.delete(this.getRowImageKey(g[0]));
      for (const [, otherRows] of groups) {
        if (picked.length >= want) break;
        const need = want - picked.length;
        if (otherRows.length <= need) {
          picked.push(...otherRows);
        }
      }
      return picked.slice(0, want);
    }

    // 2) 若当前账号项目里已经存有某张（或某几张）待跑图片，优先只取已存图片对应的行（跳过清空直接 0 上传复用！）
    const reusableRows: FlowRow[] = [];
    for (const [, rowsOfImg] of groups) {
      if (rowsOfImg.length && this.getRowUploadKeys(rowsOfImg[0]).every((k) => uploadedSet.has(k))) {
        reusableRows.push(...rowsOfImg);
        if (reusableRows.length >= want) break;
      }
    }
    if (reusableRows.length > 0) {
      return reusableRows.slice(0, want);
    }

    // 3) 优先挑能够凑满一整包（>= want）的单图片段组（实现 1 张图跑满 4 条）
    for (const [, rowsOfImg] of groups) {
      if (rowsOfImg.length >= want) {
        return rowsOfImg.slice(0, want);
      }
    }

    // 4) 剩余图片组均不足 want 条时，按片段数从多到少拼包凑满 want 条
    const sortedGroups = [...groups.values()].sort((a, b) => b.length - a.length);
    const packed: FlowRow[] = [];
    for (const g of sortedGroups) {
      if (packed.length >= want) break;
      const take = g.slice(0, want - packed.length);
      packed.push(...take);
    }
    return packed;
  }

  /**
   * 为生图槽位按「同参考图尽量归给同一个账号」分包领取最多 want 条任务（例如默认每轮领 100 条）：
   * 1. 优先复用当前账号项目里已经上传过的参考图（0 重复上传，直接复用素材库）；
   * 2. 其次优先领取其他正在运行的生图账号尚未认领的参考图整组（避免 4 个并发号都去重复上传同一张参考图）；
   * 3. 尽量整组吃下同一张参考图，剩余名额优先用能完整放进的小组补齐，最后才拆分大组或协助其他号正在跑的参考图。
   */
  private selectImageChunkForSlot(slot: Slot, sameTabPending: FlowRow[], want: number): FlowRow[] {
    if (want <= 0 || !sameTabPending.length) return [];
    const rec = this.record(slot.accountId);
    const uploadedSet = new Set(
      (rec.lastImageProjectUrl && Array.isArray(rec.imageProjectUploadedImages) ? rec.imageProjectUploadedImages : [])
        .map((k) => String(k || '').trim().toLowerCase())
        .filter(Boolean),
    );

    // 收集其他正在运行的生图账号当前正在跑的参考图 key，避免多号同时抢同一张参考图重复上传
    const claimedByOtherSlots = new Set<string>();
    for (const other of this.slots.values()) {
      if (other.accountId === slot.accountId || other.kind !== 'image' || other.phase === 'closing' || (other as any)._closing) continue;
      for (const rid of other.chunkRowIds) {
        const r = this.rowById(rid);
        if (r) claimedByOtherSlots.add(this.getRowImageKey(r));
      }
    }

    // 按参考图组合 key 归组（保持每张参考图内部的原始顺序）
    const groups = new Map<string, FlowRow[]>();
    for (const r of sameTabPending) {
      const k = this.getRowImageKey(r);
      const list = groups.get(k);
      if (list) list.push(r);
      else groups.set(k, [r]);
    }

    const picked: FlowRow[] = [];
    const usedKeys = new Set<string>();

    const takeFromGroup = (k: string, limit?: number) => {
      const list = groups.get(k);
      if (!list || !list.length || usedKeys.has(k)) return;
      const need = Math.min(want - picked.length, limit ?? list.length);
      if (need <= 0) return;
      picked.push(...list.slice(0, need));
      usedKeys.add(k);
    };

    // 1) 预绑定 preferredImageKey 优先
    if (slot.preferredImageKey && groups.has(slot.preferredImageKey)) {
      takeFromGroup(slot.preferredImageKey);
      slot.preferredImageKey = undefined;
    }

    // 2) 当前账号项目里已经存有该参考图（0 重复上传），优先整组续领
    if (picked.length < want && uploadedSet.size > 0) {
      for (const [k, list] of groups) {
        if (picked.length >= want) break;
        if (usedKeys.has(k) || !list.length) continue;
        const reqKeys = this.getRowUploadKeys(list[0]);
        if (reqKeys.length > 0 && reqKeys.every((uk) => uploadedSet.has(uk))) {
          takeFromGroup(k);
        }
      }
    }

    // 3) 优先领取「未被其他并发账号占用」的参考图组：先尽量整组吃下，剩余尾数优先用能放得下的整组拼满
    const unclaimedKeys = [...groups.keys()].filter((k) => !usedKeys.has(k) && !claimedByOtherSlots.has(k));
    const claimedKeys = [...groups.keys()].filter((k) => !usedKeys.has(k) && claimedByOtherSlots.has(k));

    const packPool = (keyPool: string[]) => {
      const remaining = [...keyPool];
      while (picked.length < want && remaining.length > 0) {
        const need = want - picked.length;
        // 如果本槽位还没领任何任务，直接拿第一组（整组或吃满 want 条）；
        // 如果已经领了一部分，优先找「整组能装进 need」的参考图组，避免把新参考图拦腰拆给两个账号！
        let pickIdx = 0;
        if (picked.length > 0) {
          const fitIdx = remaining.findIndex((k) => (groups.get(k)?.length || 0) <= need);
          if (fitIdx >= 0) pickIdx = fitIdx;
        }
        const [chosenKey] = remaining.splice(pickIdx, 1);
        takeFromGroup(chosenKey);
      }
    };

    packPool(unclaimedKeys);
    // 4) 仅当没有未认领的参考图了，才协助其他账号一起跑同一张参考图剩下的任务
    if (picked.length < want) {
      packPool(claimedKeys);
    }

    return picked.slice(0, want);
  }

  /**
   * 按最大并发窗口平分当前剩余待生成任务：
   * 例如最大并发 4 时：4 条 → 4 个号各 1 条；8 条 → 4 个号各 2 条；12 条 → 4 个号各 3 条；
   * 超过并发×单号上限（如 20 条）时每个号先各领满上限（4 条），空出名额后再补开新号接力。
   */
  private computeFairChunkLimit(slot: Slot, baseWant: number): number {
    if (baseWant <= 1) return Math.max(0, baseWant);
    const availForSlot = this.dispatchable(slot.accountId);
    if (!availForSlot.length) return 0;
    const targetTabId = availForSlot[0].tabId;
    const allTabPending = this.dispatchable(undefined, targetTabId).length;
    if (allTabPending <= 1) return 1;

    const slotKind = slot.kind || 'video';
    const maxConc = this.getMaxConcurrentForKind(slotKind);
    const slotPoolIds = this.getAccountIdsForKind(slotKind);
    const activeSlots = [...this.slots.values()].filter((x) => x.phase !== 'closing' && (x.kind || 'video') === slotKind);
    const unassignedSlots = activeSlots.filter(
      (x) => x.accountId === slot.accountId || (x.chunkRowIds.length === 0 && this.dispatchable(x.accountId, targetTabId).length > 0),
    ).length;
    const capacity = Math.max(0, maxConc - activeSlots.length);
    const queuedCount = capacity > 0
      ? slotPoolIds.filter(
          (id) =>
            !this.slots.has(id) &&
            (this.accountStates[id]?.state === 'queued' ||
              (this.accountStates[id]?.state === 'finished' &&
                !this.getAccountCooldownStatus(id, slotKind).inCooldown &&
                this.hasAccountEnoughPoints(id, slotKind))) &&
            this.dispatchable(id, targetTabId).length > 0,
        ).length
      : 0;
    const sharers = Math.max(1, Math.min(allTabPending, unassignedSlots + Math.min(capacity, queuedCount)));
    const fairShare = Math.ceil(allTabPending / sharers);
    return Math.min(baseWant, Math.max(1, fairShare));
  }

  /** 生成失败：记录失败账号并换其他账号重新生成，最低重试 3 次才标记为 failed */
  private failRow(row: FlowRow, reason: string, countAttempt = true, failedAccountId?: number) {
    const editedWhileInFlight =
      Boolean(row.pendingRegenAfterRun) ||
      (row.dispatchedPrompt !== undefined && String(row.prompt || '').trim() !== String(row.dispatchedPrompt || '').trim()) ||
      (row.dispatchedImageKey !== undefined && this.getRowImageKey(row) !== row.dispatchedImageKey);
    row.pendingRegenAfterRun = false;
    row.dispatchedPrompt = undefined;
    row.dispatchedPromptVersion = undefined;
    row.dispatchedImageKey = undefined;
    row.preSubmitOutputPaths = undefined;

    if (editedWhileInFlight) {
      row.status = 'pending';
      row.forceRegenerate = Boolean(row.forceRegenerate || row.outputPath || row.rejectedOutputPath);
      row.attempts = 0;
      row.uploadAttempts = 0;
      row.uploadTimeoutAttempts = 0;
      row.failedAccountIds = [];
      row.uploadFailedAccountIds = [];
      row.accountId = undefined;
      row.accountEmail = undefined;
      row.updatedAt = now();
      row.message = '🔁 上一批已中断/结束，正按修改后的新描述词/素材重新生成…';
      this.ensureRowInActiveTargets(row);
      return;
    }

    if (countAttempt) {
      row.attempts = (row.attempts || 0) + 1;
      if (failedAccountId != null) {
        if (!Array.isArray(row.failedAccountIds)) row.failedAccountIds = [];
        if (!row.failedAccountIds.includes(failedAccountId)) {
          row.failedAccountIds.push(failedAccountId);
        }
      }
    }
    row.updatedAt = now();
    const minRetries = Math.max(3, this.settings.maxRetries || 3);
    if (countAttempt && (row.attempts || 0) > minRetries) {
      row.status = 'failed';
      row.message = `${reason}（已换号重试 ${minRetries} 次仍失败）`;
    } else {
      row.status = 'pending';
      row.accountId = undefined;
      row.accountEmail = undefined;
      row.message = countAttempt
        ? `${reason}（第 ${row.attempts} 次失败，正换账号重试 ${row.attempts}/${minRetries}）`
        : reason;
    }
  }

  /** 图片上传失败/被拒：保持原图换不同账号重试，必须在 5 个不同账号测试均失败后才标记为上传失败 */
  private failUploadRow(row: FlowRow, accountId: number, reason: string) {
    row.dispatchedPrompt = undefined;
    row.dispatchedPromptVersion = undefined;
    row.dispatchedImageKey = undefined;
    row.preSubmitOutputPaths = undefined;
    if (row.pendingRegenAfterRun) {
      row.pendingRegenAfterRun = false;
      row.status = 'pending';
      row.forceRegenerate = Boolean(row.forceRegenerate || row.outputPath || row.rejectedOutputPath);
      row.attempts = 0;
      row.uploadAttempts = 0;
      row.uploadTimeoutAttempts = 0;
      row.failedAccountIds = [];
      row.uploadFailedAccountIds = [];
      row.accountId = undefined;
      row.accountEmail = undefined;
      row.updatedAt = now();
      row.message = '🔁 已换用新修改的素材/描述词，正重新排队生成…';
      this.ensureRowInActiveTargets(row);
      return;
    }
    if (!Array.isArray(row.uploadFailedAccountIds)) row.uploadFailedAccountIds = [];
    if (accountId != null && !row.uploadFailedAccountIds.includes(accountId)) {
      row.uploadFailedAccountIds.push(accountId);
    }
    row.uploadAttempts = Math.max((row.uploadAttempts || 0) + 1, row.uploadFailedAccountIds.length);
    row.updatedAt = now();
    const requiredAccounts = 5;
    const testedCount = Math.max(row.uploadFailedAccountIds.length, row.uploadAttempts || 0);
    if (testedCount >= requiredAccounts) {
      row.status = 'failed';
      row.message = `${reason}（已用原图在 ${testedCount} 个不同账号测试均失败）`;
    } else {
      row.status = 'pending';
      row.accountId = undefined;
      row.accountEmail = undefined;
      row.message = `图片上传失败/被拒（已用原图测 ${testedCount}/${requiredAccounts} 个不同账号，正换号重试）`;
    }
  }

  private addSlotFailReason(slot: Slot, text: string) {
    const clean = String(text || '').trim();
    if (!clean) return;
    if (!slot.failReasons.includes(clean)) slot.failReasons.push(clean);
  }

  private notifySlotPluginStatus(
    slot: Slot,
    phase: string,
    label: string,
    detail: string,
    extra?: { countdownSec?: number; maxSec?: number },
  ) {
    if (!slot.clientId) return;
    this.server.notify(slot.clientId, 'host_status', {
      phase,
      label,
      detail,
      ...(extra || {}),
    });
  }

  private syncSlotProgress(slot: Slot) {
    if (slot.phase === 'running') {
      const total = slot.assignedTotal || slot.chunkRowIds.length;
      const done = slot.doneCount;
      const fail = slot.failCount;
      const ret = slot.returnedCount;
      let runningNow = 0;
      let queuedNow = 0;
      for (const rid of slot.chunkRowIds) {
        const r = this.rowById(rid);
        if (!r) continue;
        if (r.status === 'running') runningNow++;
        else if (r.status === 'assigned') queuedNow++;
      }
      const rem = Math.max(0, total - done - fail - ret);
      const parts = [`分配 ${total} 条：已完成 ${done}`];
      if (runningNow > 0) parts.push(`生成中 ${runningNow}`);
      if (queuedNow > 0) parts.push(`排队 ${queuedNow}`);
      else if (runningNow === 0 && rem > 0) parts.push(`剩余 ${rem}`);
      if (fail > 0) parts.push(`失败 ${fail}`);
      if (ret > 0) parts.push(`未完成退回 ${ret}`);
      slot.message = parts.join('，');
    }
    this.accountStates[slot.accountId] = {
      state: 'active',
      message: slot.message,
      assignedCount: slot.assignedTotal,
      doneCount: slot.doneCount,
      failCount: slot.failCount,
      returnedCount: slot.returnedCount,
      failReasons: [...slot.failReasons],
      points: slot.points,
    };
  }

  /** 把 slot 当前批次里还没完成的行退回队列 */
  private releaseChunk(slot: Slot, reason: string, countAttempt: boolean, reclaimQuota = false) {
    let runningReleased = 0;
    for (const id of slot.chunkRowIds) {
      const r = this.rowById(id);
      if (r && (r.status === 'assigned' || r.status === 'running') && !slot.finalizing.has(r.id)) {
        if (r.status === 'running') runningReleased++;
        this.failRow(r, reason, countAttempt, countAttempt ? slot.accountId : undefined);
      }
    }
    if (runningReleased > 0) {
      if (reclaimQuota) {
        slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - runningReleased);
      } else {
        slot.returnedCount += runningReleased;
        this.addSlotFailReason(slot, `${runningReleased} 条未完成退回（${reason}）`);
      }
    }
    slot.chunkRowIds = [];
    slot.chunkPaths = {};
    slot.chunkEndPaths = {};
    slot.chunkId = undefined;
    this.syncSlotProgress(slot);
    this.save();
  }

  // ───────────────────────────── 插件连接 → 账号

  private onClient(c: FlowPluginClient) {
    if (this.clientAccount.has(c.id)) {
      const slot = this.slots.get(this.clientAccount.get(c.id)!);
      if (slot && c.url) this.preferClient(slot, c);
      this.emit();
      return;
    }
    if (this.resolving.has(c.id)) return;
    this.resolving.add(c.id);
    this.resolveClient(c).finally(() => this.resolving.delete(c.id));
  }

  private async resolveClient(c: FlowPluginClient) {
    let accountId: number | null = null;
    // 1) 按进程归属：插件连接所在进程的父进程 = 轮换池启动的浏览器主进程
    try {
      let pid = await pidForRemotePort(c.remotePort);
      const pidToAccount = new Map<number, number>();
      for (const s of this.slots.values()) if (s.pid) pidToAccount.set(s.pid, s.accountId);
      for (let i = 0; pid && i < 6 && accountId == null; i++) {
        if (pidToAccount.has(pid)) {
          accountId = pidToAccount.get(pid)!;
          break;
        }
        // 1b) 按浏览器主进程的 --user-data-dir 匹配（PID 记录不准时也能认出来）
        const cmd = await commandOf(pid);
        const dir = extractUserDataDirFromCommand(cmd);
        if (dir) {
          const normDir = normalizePathForCompare(dir);
          for (const s of this.slots.values()) {
            if (normalizePathForCompare(s.profileRoot) === normDir) {
              accountId = s.accountId;
              if (!s.pid || !isPidAlive(s.pid)) s.pid = pid;
              break;
            }
          }
          if (accountId != null) break;
        }
        pid = await parentPid(pid);
      }
    } catch { }
    // 2) 兜底：按插件读到的谷歌邮箱
    if (accountId == null && c.email) {
      for (const s of this.slots.values()) {
        if (s.email.toLowerCase() === c.email.toLowerCase()) accountId = s.accountId;
      }
    }
    if (accountId == null || !this.server.clients.has(c.id)) {
      this.emit();
      return;
    }
    this.clientAccount.set(c.id, accountId);
    const slot = this.slots.get(accountId);
    if (slot) {
      const first = !slot.clientId;
      this.preferClient(slot, c);
      if (first) this.log(`🔌 ${slot.email} 插件已连接`);
    }
    this.emit();
  }

  /** 同一浏览器可能有多个连接（多个标签页/iframe），优先使用 Flow 项目页那个 */
  private preferClient(slot: Slot, c: FlowPluginClient) {
    if (!slot.clientId || !this.server.clients.has(slot.clientId)) {
      slot.clientId = c.id;
      return;
    }
    if (slot.clientId === c.id) return;
    const cur = this.server.clients.get(slot.clientId);
    if (!cur?.url.includes('/project/') && c.url.includes('/project/') && slot.phase !== 'running' && slot.phase !== 'uploading') {
      slot.clientId = c.id;
    }
  }

  private onClientGone(c: FlowPluginClient) {
    const accountId = this.clientAccount.get(c.id);
    this.clientAccount.delete(c.id);
    if (accountId == null) {
      this.emit();
      return;
    }
    const slot = this.slots.get(accountId);
    if (!slot || slot.clientId !== c.id) {
      this.emit();
      return;
    }
    // 换成同一浏览器的其他连接
    const other = [...this.clientAccount.entries()].find(([cid, aid]) => aid === accountId && this.server.clients.has(cid));
    slot.clientId = other ? other[0] : undefined;
    if (!slot.clientId && (slot.phase === 'running' || slot.phase === 'uploading')) {
      const lostChunkId = slot.chunkId;
      this.log(`⚠️ ${slot.email} 插件连接暂时断开，等待 5 秒确认是否自动重连…`, 'warn');
      setTimeout(() => {
        const curSlot = this.slots.get(accountId);
        if (!curSlot || curSlot.clientId || curSlot.chunkId !== lostChunkId) return;
        if (curSlot.phase === 'running' || curSlot.phase === 'uploading') {
          const wasRunning = curSlot.phase === 'running';
          this.log(`⚠️ ${curSlot.email} 插件连接断开超过 5 秒（页面刷新或被关闭），未完成的任务退回队列`, 'warn');
          this.releaseChunk(curSlot, '页面刷新重连中，已退回队列', false, true);
          curSlot.phase = 'waiting_plugin';
          // 仅在 running 阶段手动重置 busy；uploading 阶段由正在执行的 advance() finally 块统一复位，防止并发重入导致图与任务错位
          if (wasRunning) curSlot.busy = false;
          this.emit();
        }
      }, 5000);
    }
    this.emit();
  }

  private slotOfClient(c: FlowPluginClient) {
    const id = this.clientAccount.get(c.id);
    return id == null ? undefined : this.slots.get(id);
  }

  // ───────────────────────────── 插件事件

  private onHosted(c: FlowPluginClient, type: string, msg: any) {
    const slot = this.slotOfClient(c);
    if (!slot || !slot.chunkId || msg?.batch_id !== slot.chunkId) return;
    slot.lastProgressAt = now();

    if (type === 'hosted_task_status') {
      const rowId = slot.chunkRowIds[Number(msg.row)];
      const row = rowId ? this.rowById(rowId) : undefined;
      if (!row || row.status !== 'running' || slot.finalizing.has(row.id)) return;
      if (msg.status === 'success') this.startFinalize(slot, row, String(msg.download_path || ''));
      else if (msg.status === 'generating') {
        const cleanProgress = String(msg.message || '').trim();
        if (cleanProgress) {
          row.message = `${cleanProgress}（${slot.email}）`;
          this.emit();
        }
      } else if (msg.status === 'failed') {
        // 插件内部可能还会自动重试这一条，以本批结束时的汇总结果为准，这里只做提示
        const cleanMsg = String(msg.message || '未知原因').replace(/^(提交失败:\s*|未提交生成：\s*)/, '');
        row.message = `插件报告失败（等本批结束确认）：${cleanMsg}`;
        this.log(`⚠️ ${row.groupName} 插件报告失败（${slot.email}）：${cleanMsg}`, 'warn');
        this.emit();
      }
      return;
    }

    // hosted_batch_finished
    void (async () => {
      const results: any[] = Array.isArray(msg.results) ? msg.results : [];
      const isPtsErr = (m: any) => /积分不足|点数不足|點數不足|生成按钮尚未就绪/.test(String(m || ''));
      const batchExhausted = results.some((r) => r.status !== 'success' && isPtsErr(r.message));
      let returnedCount = 0;
      const resultMap = new Map<string, any>();
      for (const r of results) {
        const rowId = slot.chunkRowIds[Number(r.row)];
        const row = rowId ? this.rowById(rowId) : undefined;
        if (!row) continue;
        resultMap.set(row.id, r);
        if (row.status !== 'running' || slot.finalizing.has(row.id)) continue;
        if (r.status === 'success') this.startFinalize(slot, row, String(r.download_path || ''));
      }
      // 先等待所有成功视频落盘保存完成，再统一处理失败/退回并清空 chunkRowIds，杜绝等待期间被其他浏览器重复分配
      await Promise.all([...slot.finalizing.values()]);
      for (const id of slot.chunkRowIds) {
        const row = this.rowById(id);
        if (!row || row.status !== 'running') continue;
        const r = resultMap.get(id);
        if (r) {
          if (batchExhausted && (isPtsErr(r.message) || !r.message || r.message === '未完成')) {
            returnedCount++;
            slot.returnedCount++;
            this.failRow(row, '账号积分不足，已退回队列换下一个账号', false);
          } else {
            slot.chunkFail++;
            slot.failCount++;
            const cleanReason = String(r.message || '未完成').replace(/^(提交失败:\s*|未提交生成：\s*)/, '');
            this.addSlotFailReason(slot, `${row.groupName}：${cleanReason}`);
            this.failRow(row, `生成失败：${cleanReason}`, true, slot.accountId);
          }
        } else {
          // 插件没有汇报到的行
          if (batchExhausted) {
            returnedCount++;
            slot.returnedCount++;
            this.failRow(row, '账号积分不足，已退回队列换下一个账号', false);
          } else {
            slot.chunkFail++;
            slot.failCount++;
            this.addSlotFailReason(slot, `${row.groupName}：插件未汇报结果`);
            this.failRow(row, '生成失败：插件未汇报结果', true, slot.accountId);
          }
        }
      }
      if (returnedCount > 0) {
        this.addSlotFailReason(slot, `${returnedCount} 条因积分不足未生成（已退回队列换下一个账号）`);
      }
      if (!this.slots.has(slot.accountId)) return;
      const ok = slot.chunkSuccess;
      const bad = slot.chunkFail;
      this.log(
        `🏁 ${slot.email} 本批完成（分配 ${slot.assignedTotal} 条）：✅ 成功 ${ok} 条，❌ 失败 ${bad} 条${returnedCount ? `，↩️ 积分不足退回 ${returnedCount} 条` : ''}${slot.failReasons.length ? `（原因：${slot.failReasons.join('；')}）` : ''}${msg.stopped ? '（插件被手动停止）' : ''}`,
        ok ? 'success' : 'warn',
      );
      slot.chunkRowIds = [];
      slot.chunkPaths = {};
      slot.chunkEndPaths = {};
      slot.chunkId = undefined;
      slot.phase = 'idle';
      slot.busy = false;
      const rec = this.record(slot.accountId);
      const cost = Math.max(1, this.settings.costPerTask);
      if (slot.points != null && ok > 0) {
        slot.points = Math.max(0, slot.points - ok * cost);
        rec.lastPoints = slot.points;
      }
      this.syncSlotProgress(slot);
      this.save();
      const cap = Math.max(1, this.settings.maxPerAccount || 4);
      if (batchExhausted) {
        rec.exhaustedAt = now();
        if (ok > 0) this.consecutiveFailures = 0;
        this.log(`🪫 ${slot.email} 页面显示积分不足，已将未完成任务退回队列，关闭浏览器换下一个账号`, 'warn');
        await this.closeSlot(slot, 'exhausted', '积分不足');
      } else if (bad >= 2 && ok === 0 && !msg.stopped) {
        // 一批里 2 条以上全部失败，大概率是账号本身有问题（单条失败多半是描述词/图片问题，不算账号失败）
        await this.failAccount(slot, `本批 ${bad} 条全部失败`);
      } else {
        if (ok > 0) this.consecutiveFailures = 0;
        if (!msg.stopped) {
          if (slot.assignedTotal + slot.failCount >= cap) {
            this.log(`✅ ${slot.email} 本次已完成 ${slot.doneCount}/${slot.assignedTotal} 条（达单号上限 ${cap}），立即关闭浏览器切换下一账号`);
            await this.closeSlot(slot, 'finished', `已达本次上限 ${cap} 条`);
          } else if (slot.points != null && slot.points < cost) {
            rec.exhaustedAt = now();
            this.save();
            this.log(`🪫 ${slot.email} 本批后预计剩余积分 ${slot.points}（不足 1 条所需 ${cost}），立即关闭浏览器切换下一账号`, 'warn');
            await this.closeSlot(slot, 'exhausted', `积分不足（剩 ${slot.points}）`);
          } else {
            this.tryAdvanceMultiRoundTabs();
            if (!this.dispatchable(slot.accountId).length) {
              const allRem = this.dispatchable().length;
              this.log(`✅ ${slot.email} 当前无更多可分配任务，立即关闭浏览器${allRem ? '切换其他账号测试剩余任务' : ''}`);
              await this.closeSlot(
                slot,
                slot.doneCount > 0 ? 'finished' : 'skipped',
                allRem ? '剩余重试任务需换其他账号' : '任务已全部完成',
              );
            }
          }
        }
      }
      this.emit();
    })();
  }

  private startFinalize(slot: Slot, row: FlowRow, downloadPath: string) {
    const p = this.finishRowSuccess(slot, row, downloadPath).finally(() => slot.finalizing.delete(row.id));
    slot.finalizing.set(row.id, p);
  }

  private async finishRowSuccess(slot: Slot, row: FlowRow, downloadPath: string) {
    if (row.status !== 'running') return;
    row.message = '下载完成，正在保存视频…';
    const rel = downloadPath || `HedraFlow/${groupFolderName(row.groupName)}/${outputFileName(row.groupName)}`;
    const ownerTab = this.getTabOfRow(row.id) || this.getActiveTab();
    const targetOutDir = this.getEffectiveOutputDirForTab(ownerTab, true);
    const existingValidFiles = this.getValidRowOutputPaths(row, targetOutDir);
    const isMultiRoundKeep = (row.roundTarget || 1) > 1 && existingValidFiles.length > 0;
    const keepOld = isMultiRoundKeep || (!!row.forceRegenerate && row.replaceOld === false);
    const submittedMs = Number(row.taskSubmittedAt) || 0;
    const excludeSet = new Set<string>(keepOld ? existingValidFiles : []);
    for (const p of row.preSubmitOutputPaths || []) {
      if (p) excludeSet.add(p);
    }
    if (submittedMs > 0) {
      for (const p of [row.outputPath, row.rejectedOutputPath, ...(row.outputPaths || []), ...existingValidFiles]) {
        if (!p) continue;
        try {
          if (existsSync(p) && statSync(p).mtimeMs < submittedMs - 2000) {
            excludeSet.add(p);
          }
        } catch { }
      }
    }
    const excludeExisting = excludeSet.size > 0 ? excludeSet : undefined;
    const minMtimeMs = submittedMs > 0
      ? Math.max(0, submittedMs - 2000)
      : ((slot.startedAt || 0) > 0 ? slot.startedAt - 60_000 : 0);
    let src: string | null = null;
    for (let i = 0; i < 45 && !src; i++) {
      const dirs = getProfileDownloadDirs(slot.profileRoot, targetOutDir);
      src = locateDownloaded(dirs, rel, minMtimeMs, excludeExisting);
      if (!src && i >= 2 && !row.forceRegenerate && !keepOld && excludeSet.size === 0 && submittedMs <= 0 && !hasActiveCrdownload(dirs)) {
        src = locateDownloaded(dirs, rel, 0);
      }
      if (!src) await new Promise((r) => setTimeout(r, 2000));
    }
    if (!src) {
      slot.chunkFail++;
      slot.failCount++;
      const relTail = rel.split('/').filter(Boolean).slice(1);
      const expectedPath = join(targetOutDir || slot.downloadDir, ...(relTail.length ? relTail : [rel]));
      this.addSlotFailReason(slot, `${row.groupName}：下载目录未找到视频`);
      this.failRow(row, `插件报告成功，但在下载目录里没找到视频：${expectedPath}`, true, slot.accountId);
      this.log(`⚠️ ${row.groupName} 下载文件没找到（${expectedPath}）`, 'warn');
      this.syncSlotProgress(slot);
      this.save();
      this.emit();
      return;
    }
    try {
      const suiteName = groupFolderName(row.groupName);
      const vkPaths = [row.outputPath, ...(row.outputPaths || [])].filter((path): path is string => Boolean(path && path.split(/[/\\]/).includes('VK推送批次') && existsSync(dirname(path))));
      let vkTarget = vkPaths[0];
      if (!vkTarget) {
        const batchFolders = this.getVkBatches().filter((batch) => batch.path.startsWith(targetOutDir + '/') && batch.groups.includes(suiteName));
        if (batchFolders.length > 1) throw new Error('该任务组关联多个 VK 批次，无法确定重跑保存位置，请先核对');
        if (batchFolders.length === 1) vkTarget = join(batchFolders[0].path, suiteName, outputFileName(row.groupName));
      }
      const dst = moveToOutput(src, targetOutDir, row.groupName, keepOld ? 'keep' : 'replace', vkTarget);
      // 同一路径的新内容必须重新审核，不能继承已替换视频的合格状态。
      this.data.mediaReviewStatuses ||= {};
      this.data.mediaReviewStatuses[dst] = null;
      const usedVersion = row.dispatchedPromptVersion || ensureRowPromptVersions(row);
      const usedPrompt = row.dispatchedPrompt !== undefined ? row.dispatchedPrompt : row.prompt;
      recordVideoPromptVersion(row, dst, usedVersion, usedPrompt);
      row.outputPath = dst;
      row.rejectedOutputPath = undefined;
      row.outputPaths = [
        ...new Set([
          dst,
          ...(keepOld ? existingValidFiles : (row.outputPaths || [])).filter((path) => path !== dst && existsSync(path)),
        ]),
      ];
      row.roundDone = keepOld ? Math.max((row.roundDone || 0) + 1, row.outputPaths.length) : Math.max(1, row.outputPaths.length);
      const promptChangedDuringRun =
        row.dispatchedPrompt !== undefined &&
        String(row.prompt || '').trim() !== String(row.dispatchedPrompt || '').trim();
      const imageChangedDuringRun =
        row.dispatchedImageKey !== undefined &&
        this.getRowImageKey(row) !== row.dispatchedImageKey;
      const needRerunEdited = Boolean(row.pendingRegenAfterRun || promptChangedDuringRun || imageChangedDuringRun);
      row.pendingRegenAfterRun = false;
      row.dispatchedPrompt = undefined;
      row.dispatchedPromptVersion = undefined;
      row.dispatchedImageKey = undefined;
      row.preSubmitOutputPaths = undefined;

      row.lastSuccessAccountId = slot.accountId;
      row.uploadAttempts = 0;
      row.uploadTimeoutAttempts = 0;
      row.uploadFailedAccountIds = [];
      row.failedAccountIds = [];
      row.updatedAt = now();
      if (row.forceRegenerate) row.regenCount = (row.regenCount || 0) + 1;
      row.reviewStatus = undefined;

      if (needRerunEdited) {
        row.status = 'pending';
        row.forceRegenerate = true;
        row.attempts = 0;
        row.accountId = undefined;
        row.accountEmail = undefined;
        row.message = ownerTab.running
          ? '🔁 上一批旧词任务已结束，正按修改后的新描述词/素材自动重新生成…'
          : '✏️ 运行期间修改了描述词/素材，待重新生成（会覆盖上一批旧词视频）';
        this.ensureRowInActiveTargets(row);
      } else {
        if (row.vkReturnState === 'pending_regen' || row.vkReturnState === 'running_regen') {
          row.vkReturnState = 'synced_back';
        }
        row.forceRegenerate = false;

        const continueByClip =
          Boolean(ownerTab.running) &&
          ownerTab.multiRoundMode === 'by_clip' &&
          (row.roundTarget || 1) > 1 &&
          row.roundDone < (row.roundTarget || 1) &&
          !row.vkReturnState;

        if (continueByClip) {
          row.status = 'pending';
          row.attempts = 0;
          row.accountId = undefined;
          row.accountEmail = undefined;
          row.message = `已完成 ${row.roundDone}/${row.roundTarget} 遍，继续第 ${row.roundDone + 1}/${row.roundTarget} 遍…`;
        } else {
          row.status = 'done';
          row.message = '';
        }
      }

      slot.chunkSuccess++;
      slot.doneCount++;
      const rec = this.record(slot.accountId);
      rec.projectGenerated = (rec.projectGenerated || 0) + 1;
      rec.totalGenerated = (rec.totalGenerated || 0) + 1;
      if (!imageChangedDuringRun) {
        this.recordAccountUploadedImages(slot.accountId, this.getRowUploadKeys(row));
      }
      const tk = todayKey();
      if (rec.dayKey !== tk) { rec.dayKey = tk; rec.dayGenerated = 0; }
      rec.dayGenerated = (rec.dayGenerated || 0) + 1;
      rec.lastUsedAt = now();
      // 如果该账号之前有异常记录（非今天触发），且今天正常生成了视频而未触发异常，则自动转为「🟢异常暂时缓解」
      const isAbnToday = rec.lastAbnormalDay === tk || (rec.lastAbnormalAt != null && todayKey(rec.lastAbnormalAt) === tk);
      if ((rec.abnormalCount || 0) > 0 && !rec.abnormalRelieved && !isAbnToday) {
        rec.abnormalRelieved = true;
        rec.abnormalRelievedAt = now();
        this.syncAbnormalMetaTag(slot.accountId, rec);
        this.log(`🟢 ${slot.email} 跨日运行正常且未再发现异常，已自动转为「🟢异常暂时缓解」（历史曾异常 ×${rec.abnormalCount}）`, 'success');
      }
      this.consecutiveFailures = 0;
      this.syncSlotProgress(slot);
      if (needRerunEdited) {
        this.log(`🔁 ${row.groupName} 运行期间修改了描述词/素材，已自动重新排入队列按新内容重新生成`, 'warn');
      } else {
        const continueMore = row.status === 'pending' && (row.roundTarget || 1) > 1;
        const roundTag = (row.roundTarget || 1) > 1 ? `第 ${row.roundDone}/${row.roundTarget} 遍${continueMore ? '，继续下一遍' : ''} · ` : '';
        this.log(`🎬 ${basename(dst)} 已保存（${roundTag}${slot.email}，已完成 ${slot.doneCount}/${slot.assignedTotal || slot.doneCount}）`, 'success');
        void this.vkBridge.notifyClipUpdated({
          id: `clip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          timestamp: Date.now(),
          groupName: row.groupName,
          suiteName,
          suiteFolder: basename(dirname(dst)) === '已选素材' ? dirname(dirname(dst)) : dirname(dst),
          outputPath: dst,
          imageName: row.imageName,
        });
      }
    } catch (e: any) {
      slot.chunkFail++;
      slot.failCount++;
      this.addSlotFailReason(slot, `${row.groupName}：移动视频失败（${e?.message || e}）`);
      this.failRow(row, `移动视频失败：${e?.message || e}`, true, slot.accountId);
      this.syncSlotProgress(slot);
    }
    this.save();
    this.emit();
  }

  private async onAlarm(c: FlowPluginClient, message: string, msg?: any) {
    const slot = this.slotOfClient(c);
    // 如果不是轮换池打开的 slot（例如用户点击「🌐 仅打开」手动查看的浏览器），且不是用户主动点击标记按钮，不自动关闭浏览器
    if (!slot && !msg?.manual_mark) {
      return;
    }
    let accountId = slot?.accountId;
    let email = slot?.email || c.email || String(msg?.email || '').trim().toLowerCase();
    if (accountId == null && email) {
      const all = await db.Account.getAllAccounts().catch(() => [] as any[]);
      const hit = all.find((a: any) => String(a.email || '').trim().toLowerCase() === email);
      if (hit) accountId = hit.id;
    }
    // 无论是网页自动检测到「异常活动」拦截，还是手动点击跳过/标异常，都直接标记异常并关闭当前账号浏览器，且今日不再打开使用
    const shouldMark = msg?.manual_mark !== false && msg?.auto_mark !== false;
    await this.skipAndMarkAccount(
      { accountId, email, pid: slot?.pid },
      {
        markAbnormal: shouldMark,
        uncheckFromPool: false,
        reason: message || '🚨 检测到异常活动安全拦截，已关闭（今日不再打开使用）',
      },
    );
  }

  // ───────────────────────────── 失败熔断

  private async failAccount(slot: Slot, reason: string) {
    const rec = this.record(slot.accountId);
    rec.lastError = reason;
    this.releaseChunk(slot, `账号出错退回：${reason}`, false);
    this.consecutiveFailures++;
    this.log(`❌ 账号 ${slot.email} 出错：${reason}（连续失败 ${this.consecutiveFailures}/${this.settings.alertThreshold}）`, 'error');
    await this.closeSlot(slot, 'error', `出错：${reason}`);
    if (this.consecutiveFailures >= Math.max(1, this.settings.alertThreshold) && this.running && !this.alert) {
      this.raiseAlert('连续账号报错，轮换池已暂停', `已经连续 ${this.consecutiveFailures} 个账号运行出错，最后一个：${slot.email}\n原因：${reason}\n\n请检查网络 / 账号 / 插件后，点击「继续」恢复运行。`);
    }
  }

  /**
   * 账号因「验证账号 / 登录失效 / 未注册 Flow / 超时未能进入主界面」而自动回收关闭：
   * - 退回已分配但未完成的任务（不消耗任务重试次数）
   * - 立即关闭该浏览器释放并发名额，自动唤醒下一排队账号
   * - 标记当前轮次该账号为 error（本轮不再重复捞起），但不累计全局熔断报警次数，防止个别需验证/未注册号暂停整池
   */
  private async closeInvalidOrTimeoutEntrySlot(
    slot: Slot,
    reason: string,
    category: 'invalid_account' | 'entry_timeout',
  ) {
    if (!this.slots.has(slot.accountId) || (slot as any)._closing) return;
    if (slot.clientId) {
      this.server.notify(slot.clientId, 'stop_tasks', {});
    }
    this.releaseChunk(slot, `账号无法进入 Flow 主界面，任务已退回队列：${reason}`, false);
    const rec = this.record(slot.accountId);
    rec.lastError = reason;
    const tag = category === 'invalid_account' ? '🚫 识别关闭' : '⏱ 进主界面超时关闭';
    this.log(`${tag}：${slot.email} ${reason}，已自动关闭浏览器释放名额`, 'warn');
    await this.closeSlot(slot, 'error', reason);
  }

  private raiseAlert(title: string, message: string) {
    this.paused = true;
    this.alert = { title, message, ts: now() };
    this.log(`🔔 ${title}`, 'error');
    try { shell.beep(); } catch { }
    try {
      if (Notification.isSupported()) new Notification({ title: `Flow 批量：${title}`, body: message.slice(0, 200), silent: false }).show();
    } catch { }
    try {
      void import('@main/helpers/petWindowManager')
        .then((mod) => {
          mod.pushExternalPetAlert({
            source: 'flow_alert',
            severity: 'urgent',
            title: `Flow 报警：${title}`,
            detail: message.slice(0, 140),
          });
        })
        .catch(() => { });
    } catch { }
    try { IPC.send('flowPoolAlert', this.alert!); } catch { }
    this.emit();
  }

  // ───────────────────────────── 浏览器启动 / 关闭

  /**
   * 单纯打开指定账号的浏览器（纯查看模式）：
   * - 直接打开该账号上次的 Flow 项目页面（若有）
   * - 绝不加入轮换池 slots、绝不触发「清空 Flow 项目 (clear_project_media)」、绝不自动上传/生成或自动关闭浏览器
   */
  async openAccountManualOnly(payload: {
    accountId?: number;
    email?: string;
  }): Promise<{ ok: boolean; email: string; alreadyOpen?: boolean; message: string }> {
    const all = await db.Account.getAllAccounts().catch(() => [] as any[]);
    let acc: any = null;
    if (payload?.accountId != null) {
      acc = all.find((a: any) => Number(a.id) === Number(payload.accountId));
    }
    if (!acc && payload?.email) {
      const targetEmail = String(payload.email).trim().toLowerCase();
      acc = all.find((a: any) => String(a.email || '').trim().toLowerCase() === targetEmail);
    }
    if (!acc || !acc.email) {
      throw new Error(`未在账号库中找到对应账号（${payload?.email || payload?.accountId || ''}）`);
    }

    const accountId = Number(acc.id);
    const email = String(acc.email).trim();
    const curSlot = this.slots.get(accountId);
    const isFfOpen =
      curSlot?.browserEngine === 'firefox' ||
      (this.getTabKind(this.getActiveTab()) === 'image' && this.settings.imageBrowserEngine === 'firefox');
    if (isFfOpen) {
      if (curSlot?.browserEngine === 'firefox' && curSlot.ffTabId && firefoxFlowBridge.isTabConnected(curSlot.ffTabId)) {
        await firefoxFlowBridge.focusTab(curSlot.ffTabId);
        const msg = `已切到火狐多容器中的 ${email}（容器：${curSlot.ffContainerName || email}）`;
        this.log(`🦊 ${msg}`, 'success');
        return { ok: true, email, alreadyOpen: true, message: msg };
      }
      const res = await this.firefoxFlowOpenAccount(accountId);
      return {
        ok: true,
        email: res.email,
        alreadyOpen: false,
        message: `已在火狐多容器中打开 ${res.email}（容器：${res.containerName}，不会清空项目内容）`,
      };
    }

    const profileRoot = getStableProfilePath(email);
    if (!existsSync(join(profileRoot, 'Default', 'Preferences'))) {
      throw new Error(`账号 ${email} 尚未创建本地浏览器配置，请先在账号管理中登录一次`);
    }

    // 如果该账号碰巧正在轮换池 slot 中但尚未进入生成阶段，立即从轮换池脱离，严防触发 clearBeforeBatch 删除项目内容
    const activeSlot = this.slots.get(accountId);
    if (activeSlot && activeSlot.phase !== 'running' && activeSlot.phase !== 'uploading') {
      if (activeSlot.clientId) {
        this.server.notify(activeSlot.clientId, 'stop_tasks', {});
      }
      this.releaseChunk(activeSlot, '已转为手动单纯查看模式', false);
      for (const [cid, aid] of [...this.clientAccount.entries()]) {
        if (aid === accountId) this.clientAccount.delete(cid);
      }
      this.slots.delete(accountId);
      this.accountStates[accountId] = { state: 'skipped', message: '已手动打开查看（脱离自动轮换）' };
      this.emit();
    }

    const existingPid = process.platform === 'win32'
      ? await findWindowsChromePidByUserDataDir(profileRoot, true)
      : singletonPid(profileRoot);
    if (existingPid) {
      if (process.platform === 'darwin') {
        await execText('/usr/bin/osascript', [
          '-e',
          `tell application "System Events" to set frontmost of (every process whose unix id is ${existingPid}) to true`,
        ]).catch(() => {});
      } else if (process.platform === 'win32') {
        await runBrowserWindowNative(['activate-app', String(existingPid)]).catch(() => {});
      }
      const msg = `账号 ${email} 的浏览器已在运行，已为您切到前台（纯查看模式，不执行任何删除或生成操作）`;
      this.log(`👀 ${msg}`);
      return { ok: true, email, alreadyOpen: true, message: msg };
    }

    const settings = await db.Settings.getSettings().catch(() => null as any);
    const chrome = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
    if (!chrome) throw new Error('没有找到 Chrome，请在「设置」里配置浏览器路径');

    const rec = this.record(accountId);
    const url = toChineseFlowUrl(rec.lastProjectUrl);
    const port = await getPort();
    const autoPopups = Boolean(this.settings.autoDismissPopups);
    ensureSilentDownloadPrefs(profileRoot, autoPopups);

    const pid = await launchChromeWithExtensions(chrome, profileRoot, url, 'Default', port, undefined, {
      background: false,
      extraArgs: ['--lang=zh-CN'],
    });
    if (!pid) {
      throw new Error(`启动账号 ${email} 的浏览器失败`);
    }

    try { taskManager.registerExternalBrowser(acc, pid); } catch { }
    try { emailToPidMap.set(email, pid); } catch { }
    try { await db.Account.updateAccount(accountId, { lastOpenedTimestamp: Date.now() } as any); } catch { }
    if (settings?.enableNoteWidget !== false) {
      import('@main/helpers/noteWidgetManager').then((m) => m.createNoteWidget(pid, { email }, { noFocus: false })).catch(() => { });
    }
    if (this.settings.showSwitcher === true) {
      import('@main/helpers/browserSwitcherManager').then((m) => m.openBrowserSwitcher()).catch(() => { });
    }

    const msg = `已单纯打开 ${email}（进入上次 Flow 项目页，不执行任何自动操作、不会清空或删除任何内容）`;
    this.log(`👀 ${msg}`, 'success');
    return { ok: true, email, alreadyOpen: false, message: msg };
  }

  // ───────────────────────────── 火狐多容器控制（Flow 生图专用，独立于 MusePool）

  firefoxFlowStatus() {
    return firefoxFlowBridge.getStatus();
  }

  async firefoxFlowLaunch(focus = true) {
    await firefoxFlowBridge.ensureRunning({ background: !focus });
    if (focus) await firefoxFlowBridge.focusTab().catch(() => {});
    this.emit();
    return { ok: true, status: firefoxFlowBridge.getStatus() };
  }

  async firefoxFlowClose() {
    const ffSlots = [...this.slots.values()].filter((s) => s.browserEngine === 'firefox');
    await Promise.all(ffSlots.map((s) => this.closeSlot(s, 'skipped', '手动关闭火狐多容器浏览器')));
    await firefoxFlowBridge.closeBrowser();
    this.emit();
    return { ok: true, status: firefoxFlowBridge.getStatus() };
  }

  async firefoxFlowOpenAccount(accountId: number) {
    const acc = await db.Account.getAccountById(accountId).catch(() => null);
    const email = acc?.email || '';
    if (!email) throw new Error('账号不存在');
    await firefoxFlowBridge.ensureAccountReady(accountId, { background: false });
    const rec = this.record(accountId);
    // 严格隔离：生图模式只打开生图专属项目，绝不复用视频模式的 lastProjectUrl！
    const url = toChineseFlowUrl(rec.lastImageProjectUrl);
    const tab = await firefoxFlowBridge.openAccountFlowTab(accountId, email, url, {
      active: true,
      focusWindow: true,
      forceNavigate: false,
    });
    await firefoxFlowBridge.armLoginHelper({
      accountId,
      email,
      password: acc?.password || '',
      hasTotp: Boolean(acc?.twoFactorCode),
      containerName: tab.containerName,
      cookieStoreId: tab.cookieStoreId,
      targetFlowUrl: url,
      tabId: tab.tabId,
      ffInstanceId: tab.ffInstanceId,
    });
    const instTag = tab.instanceName ? `${tab.instanceName} / ` : '';
    this.log(`🦊 已在火狐实例 [${instTag}${tab.containerName}] 中打开 ${email}（复用该容器已有 Google 登录态）`, 'success');
    this.emit();
    return { ok: true, email, containerName: tab.containerName, tabId: tab.tabId, ffInstanceId: tab.ffInstanceId };
  }

  private async launchAccount(accountId: number, forcedKind?: FlowWorkbenchKind): Promise<boolean> {
    const acc = await db.Account.getAccountById(accountId).catch(() => null);
    const email = acc?.email || '';
    if (!email) {
      this.accountStates[accountId] = { state: 'skipped', message: '账号不存在' };
      return false;
    }

    const rec = this.record(accountId);
    const firstPending = this.dispatchable(accountId)[0];
    const slotKind: FlowWorkbenchKind =
      forcedKind ||
      (firstPending ? this.getTabKind(this.getTabOfRow(firstPending.id)) : (this.settings.workbenchKind || 'video'));

    const tkCheck = todayKey();
    const isAbnormalToday =
      this.settings.forceUseAccounts !== true &&
      this.isFlowKind(slotKind) &&
      (rec.abnormalCount || 0) > 0 &&
      !rec.abnormalRelieved &&
      rec.abnormalForceBypassDay !== tkCheck &&
      (rec.lastAbnormalDay === tkCheck || (rec.lastAbnormalAt != null && todayKey(rec.lastAbnormalAt) === tkCheck));
    if (isAbnormalToday) {
      this.accountStates[accountId] = { state: 'cooldown', message: '🚨 今日已触发异常限制，当天暂停使用（次日自动复测）' };
      return false;
    }
    const useFirefoxImage = slotKind === 'image' && this.settings.imageBrowserEngine === 'firefox';

    // 🦊 火狐多容器生图分支：优先自动复用账号在 FirefoxPool 中已绑定的火狐实例与容器（如 Firefox 23），且严格只用生图专属项目 lastImageProjectUrl
    if (useFirefoxImage) {
      const url = toChineseFlowUrl(rec.lastImageProjectUrl);
      const bgLaunch = Boolean(this.settings.backgroundLaunch);
      try {
        await firefoxFlowBridge.ensureAccountReady(accountId, { background: bgLaunch });
      } catch (e: any) {
        await this.failAccountNoSlot(accountId, email, e?.message || '火狐多容器浏览器启动失败');
        return false;
      }
      let tab: Awaited<ReturnType<typeof firefoxFlowBridge.openAccountFlowTab>>;
      try {
        tab = await firefoxFlowBridge.openAccountFlowTab(accountId, email, url, {
          active: false,
          focusWindow: false,
          forceNavigate: true,
        });
      } catch (e: any) {
        await this.failAccountNoSlot(accountId, email, e?.message || '火狐打开容器标签页失败');
        return false;
      }
      await firefoxFlowBridge.armLoginHelper({
        accountId,
        email,
        password: acc?.password || '',
        hasTotp: Boolean(acc?.twoFactorCode),
        containerName: tab.containerName,
        cookieStoreId: tab.cookieStoreId,
        targetFlowUrl: url,
        tabId: tab.tabId,
        ffInstanceId: tab.ffInstanceId,
      });

      const instLabel = tab.instanceName ? `${tab.instanceName} / ${tab.containerName}` : tab.containerName;
      const slot: Slot = {
        accountId,
        email,
        kind: 'image',
        browserEngine: 'firefox',
        ffTabId: tab.tabId,
        ffCookieStoreId: tab.cookieStoreId,
        ffContainerName: instLabel,
        ffInstanceId: tab.ffInstanceId,
        ffLoginArmed: true,
        phase: 'probing',
        port: 0,
        profileRoot: tab.profileDir || firefoxFlowBridge.getStatus().profileDir,
        downloadDir: tab.downloadDir || getFlowFirefoxDownloadDir(),
        currentUrl: tab.url,
        points: null,
        doneCount: 0,
        failCount: 0,
        returnedCount: 0,
        failReasons: [],
        assignedTotal: 0,
        chunkRowIds: [],
        chunkPaths: {},
        chunkEndPaths: {},
        chunkSuccess: 0,
        chunkFail: 0,
        finalizing: new Map(),
        startedAt: now(),
        lastProgressAt: now(),
        busy: false,
        triedLastUrl: Boolean(rec.lastImageProjectUrl),
        newProjectTries: 0,
        worked: false,
        message: `🦊 火狐 [${instLabel}] 正在打开专属生图项目页…`,
      };
      this.slots.set(accountId, slot);
      this.accountStates[accountId] = { state: 'active', assignedCount: 0, doneCount: 0, failCount: 0, returnedCount: 0, failReasons: [] };
      rec.lastRunAt = now();
      this.log(`🦊 打开火狐实例 [${instLabel}] [🖼生图·同窗多容器]${slot.triedLastUrl ? '（打开专属生图项目）' : '（首次生图，将自动新建专属生图项目，与视频项目完全隔离）'}`);
      this.emit();
      return true;
    }

    const profileRoot = getStableProfilePath(email);
    if (!existsSync(join(profileRoot, 'Default', 'Preferences'))) {
      this.accountStates[accountId] = { state: 'skipped', message: '没有浏览器配置（这个账号还没在 Hedra 里登录过）' };
      this.log(`⏭ ${email} 没有浏览器配置，跳过`, 'warn');
      return false;
    }
    if (singletonPid(profileRoot)) {
      this.accountStates[accountId] = { state: 'skipped', message: '这个账号的浏览器已经被手动打开，请先关掉再让轮换池使用' };
      this.log(`⏭ ${email} 的浏览器已被手动打开，轮换池跳过（关掉后可重新开始）`, 'warn');
      return false;
    }
    const settings = await db.Settings.getSettings().catch(() => null as any);
    const chrome = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
    if (!chrome) throw new Error('没有找到 Chrome');

    // 严格平台与项目隔离：Flow 视频用 lastProjectUrl，Flow 生图用 lastImageProjectUrl，GPT/Dola/RH 各自直达对应站点
    const url =
      slotKind === 'gpt_image'
        ? 'https://chatgpt.com/'
        : slotKind === 'dola_video'
          ? DOLA_CHAT_URL
          : slotKind === 'rh_video'
            ? RH_START_URL
            : toChineseFlowUrl(slotKind === 'image' ? rec.lastImageProjectUrl : rec.lastProjectUrl);
    const isDirectCdpKind = slotKind !== 'video';
    const port = await getPort();
    const autoPopups = Boolean(this.settings.autoDismissPopups);
    const bgLaunch = Boolean(this.settings.backgroundLaunch);
    ensureSilentDownloadPrefs(profileRoot, autoPopups);
    const slot: Slot = {
      accountId, email, kind: slotKind, phase: 'launching', port, profileRoot,
      downloadDir: getProfileDownloadDir(profileRoot),
      points: null, doneCount: 0, failCount: 0, returnedCount: 0, failReasons: [], assignedTotal: 0, chunkRowIds: [], chunkPaths: {}, chunkEndPaths: {},
      chunkSuccess: 0, chunkFail: 0, finalizing: new Map(), startedAt: now(), lastProgressAt: now(), busy: false,
      triedLastUrl: Boolean(slotKind === 'image' ? rec.lastImageProjectUrl : slotKind === 'video' ? rec.lastProjectUrl : true),
      newProjectTries: 0, worked: false,
    };
    this.slots.set(accountId, slot);
    this.accountStates[accountId] = { state: 'active', assignedCount: 0, doneCount: 0, failCount: 0, returnedCount: 0, failReasons: [] };
    rec.lastRunAt = now();
    const kindBadge =
      slotKind === 'image'
        ? ' [🖼Flow生图·CDP直控]'
        : slotKind === 'gpt_image'
          ? ' [🤖GPT生图·CDP直控]'
          : slotKind === 'dola_video'
            ? ' [🎬Dola生视频·CDP直控]'
            : slotKind === 'rh_video'
              ? ' [⚡RH生视频·CDP直控]'
              : '';
    const openHint =
      slotKind === 'gpt_image'
        ? '（打开 ChatGPT 生图）'
        : slotKind === 'dola_video'
          ? '（打开 Dola Seedance 生视频）'
          : slotKind === 'rh_video'
            ? '（打开 RunningHub 生视频）'
            : slot.triedLastUrl
              ? '（打开上次的项目）'
              : (this.settings.autoCreateFirstProject ? '（首次运行，将自动新建项目）' : '（首次运行，等待手动进入项目）');
    this.log(`🌐 启动 ${email}${kindBadge}${openHint}${bgLaunch ? ' [后台静默]' : ''}`);

    const disabledFeatures = [
      'CalculateNativeWinOcclusion',
      'IntensiveWakeUpThrottling',
      ...(autoPopups ? [
        'LocalNetworkAccessChecks',
        'PrivateNetworkAccessRespectPreflightResults',
        'BlockInsecurePrivateNetworkRequests',
        'PrivateNetworkAccessSendPreflights',
      ] : []),
    ];

    const pid = await launchChromeWithExtensions(chrome, profileRoot, url, 'Default', port, undefined, {
      background: bgLaunch,
      extraArgs: [
        '--lang=zh-CN',
        // 所有 CDP 直控平台均临时屏蔽扩展注入（不卸载 FlowCue，不影响 Flow 视频模式）
        ...(isDirectCdpKind ? ['--disable-extensions'] : []),
        // 多个窗口互相遮挡时也要保持运行，否则插件的定时器与前端渲染会被降速导致卡住
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        `--disable-features=${disabledFeatures.join(',')}`,
      ],
    });
    if (!pid) {
      this.slots.delete(accountId);
      await this.failAccountNoSlot(accountId, email, '浏览器启动失败');
      return false;
    }
    slot.pid = pid;
    // 同步到账号管理（显示「已打开」、可从那里关闭）+ 笔记小窗 + 悬浮工具
    try { taskManager.registerExternalBrowser(acc, pid); } catch { }
    try { emailToPidMap.set(email, pid); } catch { }
    if (settings?.enableNoteWidget !== false) {
      import('@main/helpers/noteWidgetManager').then((m) => m.createNoteWidget(pid, { email }, { noFocus: bgLaunch })).catch(() => { });
    }
    if (this.settings.showSwitcher === true) {
      import('@main/helpers/browserSwitcherManager').then((m) => m.openBrowserSwitcher()).catch(() => { });
    }
    if (isDirectCdpKind) {
      slot.phase = 'probing';
      slot.message =
        slotKind === 'gpt_image'
          ? '正在打开 ChatGPT 页面（Chrome CDP 直控）…'
          : slotKind === 'dola_video'
            ? '正在打开 Dola 页面并核验登录/积分…'
            : slotKind === 'rh_video'
              ? '正在打开 RunningHub 页面并签到读取积分…'
              : '正在打开 Flow 生图项目页（CDP 原生直控，无需 FlowCue 插件）…';
    } else {
      slot.phase = 'waiting_plugin';
      slot.message = '等待插件连接（请确认这个浏览器已安装 FlowCue 插件）';
    }
    this.emit();
    return true;
  }

  private async failAccountNoSlot(accountId: number, email: string, reason: string) {
    this.accountStates[accountId] = { state: 'error', message: reason };
    this.record(accountId).lastError = reason;
    this.consecutiveFailures++;
    this.log(`❌ 账号 ${email} 出错：${reason}（连续失败 ${this.consecutiveFailures}/${this.settings.alertThreshold}）`, 'error');
    if (this.consecutiveFailures >= Math.max(1, this.settings.alertThreshold) && this.running && !this.alert) {
      this.raiseAlert('连续账号报错，轮换池已暂停', `已经连续 ${this.consecutiveFailures} 个账号运行出错，最后一个：${email}\n原因：${reason}`);
    }
  }

  /** 检查该浏览器是否仍有未完成的下载（插件活动下载 / 磁盘 .crdownload 临时文件 / 正在归位落盘的视频） */
  private async hasPendingSlotDownloads(slot: Slot): Promise<{
    pending: boolean;
    activeCount: number;
    crdownload: boolean;
    finalizingCount: number;
  }> {
    const finalizingCount = slot.finalizing.size;
    let activeCount = 0;
    if (slot.clientId && this.server.clients.has(slot.clientId)) {
      try {
        const dlRes = await this.server.call(slot.clientId, 'get_active_downloads', {}, 2500);
        activeCount = Number(dlRes?.data?.count) || 0;
      } catch { }
    }
    let crdownload = false;
    try {
      const activeTab = (slot.preferredTabId ? this.ensureTaskTabs().find((t) => t.id === slot.preferredTabId) : undefined) || this.getActiveTab();
      const outDir = this.getEffectiveOutputDirForTab(activeTab, false);
      const dirs = getProfileDownloadDirs(slot.profileRoot, outDir);
      crdownload = hasActiveCrdownload(dirs);
    } catch { }
    return {
      pending: finalizingCount > 0 || activeCount > 0 || crdownload,
      activeCount,
      crdownload,
      finalizingCount,
    };
  }

  private async closeSlot(slot: Slot, state: FlowAccountRunState, message?: string) {
    if (!this.slots.has(slot.accountId) || (slot as any)._closing) return;
    (slot as any)._closing = true;
    slot.phase = 'closing';
    slot.busy = true;
    const pid = slot.pid || singletonPid(slot.profileRoot) || undefined;
    const actuallyWorked = slot.worked && slot.assignedTotal > 0;
    // 关闭浏览器前，仅对 Flow 视频（插件模式）等待浏览器内视频下载/积分回读完成
    if ((slot.kind || 'video') === 'video' && this.running && actuallyWorked && pid && isPidAlive(pid)) {
      if (slot.finalizing.size > 0) {
        slot.message = '⏳ 正在等待视频保存完成后再关闭浏览器…';
        this.emit();
        try { await Promise.all([...slot.finalizing.values()]); } catch { }
      }
      for (let waitIdx = 0; waitIdx < 45 && this.running && isPidAlive(pid); waitIdx++) {
        const dlState = await this.hasPendingSlotDownloads(slot);
        if (!dlState.pending) break;
        if (waitIdx === 0) {
          this.log(`⏳ ${slot.email} 检测到仍有视频文件正在下载或落盘中，等待全部完成后再关闭浏览器…`);
        }
        slot.message = `⏳ 正在等待浏览器内视频下载与保存完成（${waitIdx * 2}s）后再关闭…`;
        this.emit();
        await new Promise((r) => setTimeout(r, 2000));
        if (slot.finalizing.size > 0) {
          try { await Promise.all([...slot.finalizing.values()]); } catch { }
        }
      }
    }
    // 关闭浏览器前，再读取一次最终剩余积分与每日更新时间（仅 Flow 视频插件模式执行）
    if ((slot.kind || 'video') === 'video' && this.running && actuallyWorked && slot.clientId && this.server.clients.has(slot.clientId) && pid && isPidAlive(pid)) {
      const freshReadAt = Number((slot as any)._freshPointsReadAt) || 0;
      if (freshReadAt > 0 && now() - freshReadAt < 8_000 && slot.points != null) {
        const rec = this.record(slot.accountId);
        rec.lastPoints = slot.points;
        const rt = normalizeResetTime24h(rec.pointsResetTime);
        this.log(`🔢 ${slot.email} 关闭前最终积分：${slot.points}${rt ? `（每日 ${rt} 更新）` : ''}`);
      } else {
        slot.message = '关闭前读取最终剩余积分…';
        this.emit();
        try {
          const res = await this.server.call(slot.clientId, 'get_points', { force: true }, 6_000);
          const v = res?.data?.remaining_points;
          const finalPts = typeof v === 'number' ? v : (v != null && !isNaN(Number(v)) ? Number(v) : null);
          const rt = normalizeResetTime24h(res?.data?.reset_time);
          const rec = this.record(slot.accountId);
          if (rt) rec.pointsResetTime = rt;
          if (finalPts != null) {
            slot.points = finalPts;
            rec.lastPoints = finalPts;
            if (finalPts < Math.max(1, this.settings.costPerTask)) rec.exhaustedAt = now();
            else if (!slot.insufficientPointsUi) rec.exhaustedAt = undefined;
            this.log(`🔢 ${slot.email} 关闭前最终积分：${finalPts}${rt ? `（每日 ${rt} 更新）` : ''}`);
          }
        } catch (e: any) {
          this.log(`⚠️ ${slot.email} 关闭前读取积分未响应：${e?.message || e}`, 'warn');
        }
      }
    }
    slot.phase = 'closing';
    const closingClientId = slot.clientId;
    // 先释放槽位并立即唤醒下一个账号浏览器启动，避免等待旧 Chrome 进程退出期间卡住无新浏览器打开
    for (const [cid, aid] of [...this.clientAccount.entries()]) if (aid === slot.accountId) this.clientAccount.delete(cid);
    this.slots.delete(slot.accountId);
    const rec = this.record(slot.accountId);
    if (actuallyWorked) rec.lastUsedAt = now();
    const finalPts = slot.points ?? rec.lastPoints ?? null;
    const parts: string[] = [];
    if (message) parts.push(message);
    if (slot.assignedTotal > 0) {
      const sub = [`分配 ${slot.assignedTotal} 条`, `完成 ${slot.doneCount} 个`];
      if (slot.failCount > 0) sub.push(`失败 ${slot.failCount} 个`);
      if (slot.returnedCount > 0) sub.push(`未完成退回 ${slot.returnedCount} 个`);
      parts.push(sub.join('，'));
    } else {
      parts.push(`本次完成 ${slot.doneCount} 个`);
    }
    if (finalPts != null) parts.push(`最终积分 ${finalPts}`);
    parts.push(slot.browserEngine === 'firefox' ? '已关闭火狐容器标签' : '已关闭浏览器');
    const summary = parts.join(' · ');
    this.accountStates[slot.accountId] = {
      state,
      message: summary,
      assignedCount: slot.assignedTotal,
      doneCount: slot.doneCount,
      failCount: slot.failCount,
      returnedCount: slot.returnedCount,
      failReasons: [...slot.failReasons],
      points: finalPts,
    };
    this.save();
    this.emit();
    if (this.running && !this.paused && !this.alert) {
      this.lastBatchLaunchAt = 0;
      void this.maybeLaunch();
    }
    // 🦊 火狐多容器槽位：只关闭当前账号的容器标签页，绝不强杀共享火狐窗口！
    if (slot.browserEngine === 'firefox') {
      if (slot.ffTabId) {
        await firefoxFlowBridge.closeTab(slot.ffTabId).catch(() => {});
      }
      return;
    }
    if (closingClientId && this.server.clients.has(closingClientId)) {
      try { this.server.notify(closingClientId, 'close_browser', {}); } catch { }
    }
    const targetPids = new Set<number>();
    if (pid) targetPids.add(pid);
    const lockPid = singletonPid(slot.profileRoot);
    if (lockPid) targetPids.add(lockPid);
    for (const tPid of targetPids) {
      if (isPidAlive(tPid)) {
        try {
          await Promise.race([closeChromeProcess(tPid), new Promise((r) => setTimeout(r, 8000))]);
        } catch { }
        if (isPidAlive(tPid)) {
          try { process.kill(tPid, 'SIGTERM'); } catch { }
          await new Promise((r) => setTimeout(r, 800));
        }
        if (isPidAlive(tPid)) {
          try { process.kill(tPid, 'SIGKILL'); } catch { }
        }
      }
      try { taskManager.unregisterExternalBrowser(slot.accountId, tPid); } catch { }
    }
    try { if (emailToPidMap.get(slot.email) && targetPids.has(emailToPidMap.get(slot.email)!)) emailToPidMap.delete(slot.email); } catch { }
  }

  // ───────────────────────────── 主循环

  private async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (!this.running) return;
      // 之前没认出账号的插件连接，每轮重试一次（比如连接比浏览器登记更早到达）
      for (const c of this.server.clients.values()) {
        if (!this.clientAccount.has(c.id)) this.onClient(c);
      }
      await this.refreshPages();
      for (const slot of [...this.slots.values()]) {
        await this.checkSlotHealth(slot);
      }
      // 自愈兜底：若存在已被标记为 running/assigned、但没有任何活跃浏览器槽位认领的孤儿行，自动退回 pending，杜绝窗口已关但界面一直显示「生成中」
      const ownedIds = this.getInFlightRowIds();
      let recoveredOrphans = 0;
      for (const t of this.ensureTaskTabs()) {
        if (!t.running || t.paused) continue;
        for (const r of t.rows) {
          if ((r.status === 'running' || r.status === 'assigned') && !ownedIds.has(r.id)) {
            r.status = 'pending';
            r.accountId = undefined;
            r.accountEmail = undefined;
            r.dispatchedPrompt = undefined;
            r.message = '🔄 原窗口已关闭，已自动退回队列等待重新分配';
            recoveredOrphans++;
          }
        }
      }
      if (recoveredOrphans > 0) {
        this.log(`♻️ 检测到 ${recoveredOrphans} 条孤儿「生成中」任务（原窗口已关闭），已自动退回队列继续生成`, 'warn');
        this.save();
      }
      for (const slot of [...this.slots.values()]) {
        if (!slot.busy && this.slots.has(slot.accountId)) {
          slot.busy = true;
          this.advance(slot)
            .catch((e) => this.log(`⚠️ ${slot.email}：${e?.message || e}`, 'warn'))
            .finally(() => {
              // running 阶段由插件事件结束，不在这里清 busy
              if (slot.phase !== 'running') slot.busy = false;
            });
        }
      }
      await this.maybeLaunch();
      this.maybeFinish();
    } catch (e) {
      console.error('[FlowPool] tick error', e);
    } finally {
      this.ticking = false;
      this.emit();
    }
  }

  /** 读取每个浏览器/火狐容器当前页面链接，并记住最后所在的 Flow 项目 */
  private async refreshPages() {
    const hasFf = [...this.slots.values()].some((s) => s.browserEngine === 'firefox' && s.phase !== 'closing');
    if (hasFf && firefoxFlowBridge.isConnected()) {
      await firefoxFlowBridge.refreshState().catch(() => {});
    }
    await Promise.all([...this.slots.values()].map(async (slot) => {
      if (slot.phase === 'launching' || slot.phase === 'closing') return;
      if (slot.browserEngine === 'firefox') {
        if (!slot.ffTabId || !firefoxFlowBridge.isTabConnected(slot.ffTabId)) return;
        const tab = firefoxFlowBridge.getTabById(slot.ffTabId);
        if (!tab) return;
        slot.currentUrl = tab.url;
        if (isFlowUrl(tab.url)) {
          const claimRes = await firefoxFlowBridge.execInTab(slot.ffTabId, claimFlowRewardCreditsExpression, 3000).catch(() => null);
          if (claimRes?.claimed) {
            slot.lastProgressAt = now();
            this.log(`🎁 ${slot.email} [火狐] 检测到奖励点数弹窗，已自动点击「${claimRes.text || '领取奖励点数'}」`, 'success');
          } else if (this.settings.autoDismissPopups) {
            await firefoxFlowBridge.execInTab(slot.ffTabId, dismissFlowOnboardingExpression, 3000).catch(() => {});
          }
        }
        const pid = extractProjectId(tab.url);
        if (pid) {
          const rec = this.record(slot.accountId);
          const norm = toChineseFlowUrl(tab.url);
          if (rec.lastImageProjectUrl !== norm) {
            const prevPid = extractProjectId(rec.lastImageProjectUrl);
            rec.lastImageProjectUrl = norm;
            if (prevPid && prevPid !== pid) rec.imageProjectUploadedImages = [];
            this.save();
          }
        }
        return;
      }
      if (!slot.pid) return;
      const pages: CdpPage[] = await listPages(slot.port);
      if (!pages.length) return;
      const sk = this.normalizeKind(slot.kind);
      const targetPage =
        sk === 'gpt_image'
          ? (pages.find((p) => /chatgpt\.com/i.test(p.url || '')) || pages.find((p) => /^https?:\/\//i.test(p.url || '')) || pages[0])
          : sk === 'dola_video'
            ? (pages.find((p) => /dola\.com/i.test(p.url || '')) || pages.find((p) => /^https?:\/\//i.test(p.url || '')) || pages[0])
            : sk === 'rh_video'
              ? (pages.find((p) => /runninghub\.ai/i.test(p.url || '')) || pages.find((p) => /^https?:\/\//i.test(p.url || '')) || pages[0])
              : (pages.find((p) => extractProjectId(p.url)) ||
                pages.find((p) => isFlowUrl(p.url)) ||
                pages.find((p) => isGoogleAuthUrl(p.url)) ||
                pages.find((p) => /^https?:\/\//i.test(p.url || '')) ||
                pages[0]);
      slot.currentUrl = targetPage.url;
      slot.pageWsUrl = targetPage.webSocketDebuggerUrl;
      if (!this.isFlowKind(sk)) return;
      const flow = targetPage;
      if (slot.pageWsUrl && isFlowUrl(flow.url)) {
        const claimRes = await evaluate(slot.pageWsUrl, claimFlowRewardCreditsExpression, 3000).catch(() => null);
        if (claimRes?.claimed) {
          slot.lastProgressAt = now();
          this.log(`🎁 ${slot.email} 检测到奖励点数弹窗，已自动点击「${claimRes.text || '领取奖励点数'}」`, 'success');
        } else if (this.settings.autoDismissPopups) {
          await evaluate(slot.pageWsUrl, dismissFlowOnboardingExpression, 3000).catch(() => { });
        }
      }
      const pid = extractProjectId(flow.url);
      if (pid) {
        const rec = this.record(slot.accountId);
        const url = toChineseFlowUrl(flow.url);
        if (slot.kind === 'image') {
          if (rec.lastImageProjectUrl !== url) {
            const prevPid = extractProjectId(rec.lastImageProjectUrl);
            rec.lastImageProjectUrl = url;
            if (prevPid && prevPid !== pid) {
              rec.imageProjectUploadedImages = [];
            }
            this.save();
          }
        } else if (rec.lastProjectUrl !== url) {
          const prevPid = extractProjectId(rec.lastProjectUrl);
          rec.lastProjectUrl = url;
          rec.projectGenerated = 0;
          if (prevPid && prevPid !== pid) {
            rec.projectUploadedImages = [];
          }
          this.save();
        }
      }
    }));
  }

  private async checkSlotHealth(slot: Slot) {
    if (slot.phase === 'closing' || slot.phase === 'launching' || (slot as any)._closing) return;
    if (slot.browserEngine === 'firefox') {
      const ffAlive = Boolean(slot.ffTabId && firefoxFlowBridge.isTabConnected(slot.ffTabId) && firefoxFlowBridge.getTabById(slot.ffTabId));
      if (!ffAlive) {
        if (!slot.worked) {
          this.releaseChunk(slot, '火狐容器标签页已关闭', false);
          await this.closeSlot(slot, 'skipped', '火狐容器标签页已关闭');
          this.log(`⏭ ${slot.email} 火狐容器标签页已关闭`, 'warn');
        } else {
          await this.failAccount(slot, '火狐容器标签页意外关闭或断开');
        }
        return;
      }
    } else if (slot.pid && !isPidAlive(slot.pid) && !singletonPid(slot.profileRoot)) {
      if (!slot.worked) {
        this.releaseChunk(slot, '浏览器被关闭', false);
        await this.closeSlot(slot, 'skipped', '浏览器被关闭（还没开始工作）');
        this.log(`⏭ ${slot.email} 浏览器被关闭`, 'warn');
      } else {
        await this.failAccount(slot, '浏览器意外关闭/崩溃');
      }
      return;
    }

    const nowTs = now();
    const ageMs = Math.max(0, nowTs - slot.startedAt);
    const url = slot.currentUrl || '';
    const hasEnteredMain = Boolean(slot.enteredMainAt || slot.worked || slot.readyProjectId);
    const isFlowSlot = this.isFlowKind(slot.kind);

    // 🦊 火狐多容器首次使用自动登录保护：正在 accounts.google.com 自动填账号/密码/2FA 期间不误判为失效立刻关窗，交由进主界面超时（默认90s）兜底
    if (isFlowSlot && slot.browserEngine === 'firefox' && !hasEnteredMain && slot.ffLoginArmed && isGoogleAuthUrl(url)) {
      slot.message = `🔐 火狐容器 [${slot.ffContainerName || slot.email}] 正在自动登录 Google（如遇人机验证可切到火狐窗口手动确认）…`;
      const enterTimeoutSec = Math.max(60, Number(this.settings.enterFlowTimeoutSec ?? 90) || 90);
      if (ageMs >= enterTimeoutSec * 1000) {
        await this.closeInvalidOrTimeoutEntrySlot(slot, `火狐容器 ${enterTimeoutSec}s 内未完成 Google 登录`, 'entry_timeout');
      }
      return;
    }

    // 已经进入过主界面但在运行中途掉线跳回谷歌登录/验证页（仅 Google Flow 槽位适用）
    if (isFlowSlot && hasEnteredMain) {
      const midAuthGate = classifyAuthOrBlockedUrl(url, 10_000);
      if (midAuthGate.blocked) {
        await this.closeInvalidOrTimeoutEntrySlot(
          slot,
          midAuthGate.reason || '登录已失效或需账号验证（跳到了谷歌验证/登录页）',
          'invalid_account',
        );
        return;
      }
    } else if (isFlowSlot && slot.chunkRowIds.length === 0 && slot.finalizing.size === 0) {
      // 尚未进入 Flow 主界面（刚打开浏览器阶段）：
      // 第 1 层：直接识别「验证账号 / 登录失效 / 停用 / 地区无资格 / 未注册 Flow 引导页」并快速关闭释放名额
      if (this.settings.autoCloseInvalidAccount !== false) {
        const urlGate = classifyAuthOrBlockedUrl(url, ageMs);
        if (urlGate.blocked) {
          if (nowTs - (slot.lastGateCheckAt || 0) >= 1800) {
            slot.lastGateCheckAt = nowTs;
            slot.entryGateHits = (slot.entryGateKind === urlGate.kind ? (slot.entryGateHits || 0) : 0) + 1;
            slot.entryGateKind = urlGate.kind;
          }
          if ((slot.entryGateHits || 0) >= 2) {
            await this.closeInvalidOrTimeoutEntrySlot(
              slot,
              urlGate.reason || '账号需验证或登录已失效',
              'invalid_account',
            );
            return;
          }
          slot.message = `⚠️ 检测到${urlGate.reason}，确认后自动关闭释放名额…`;
        } else if (slot.pageWsUrl && ageMs >= 10_000 && nowTs - (slot.lastGateCheckAt || 0) >= 3000) {
          slot.lastGateCheckAt = nowTs;
          const domGate = await evaluate(slot.pageWsUrl, inspectFlowEntryGateExpression, 3500).catch(() => null);
          if (!this.slots.has(slot.accountId) || (slot as any)._closing) return;
          if (domGate?.blocked) {
            const kind = String(domGate.kind || 'blocked');
            const minHits = Math.max(2, Number(domGate.minHits) || 2);
            slot.entryGateHits = (slot.entryGateKind === kind ? (slot.entryGateHits || 0) : 0) + 1;
            slot.entryGateKind = kind;
            const reasonText = String(domGate.reason || '账号需要验证或未注册 Flow');
            if (slot.entryGateHits >= minHits) {
              await this.closeInvalidOrTimeoutEntrySlot(slot, reasonText, 'invalid_account');
              return;
            }
            slot.message = `⚠️ 检测到${reasonText}（确认 ${slot.entryGateHits}/${minHits}）…`;
          } else if (domGate) {
            slot.entryGateHits = 0;
            slot.entryGateKind = undefined;
          }
        }
      }

      // 第 2 层：进主界面总超时兜底（默认 90 秒；任何原因迟迟未能进入 Flow 项目主界面都自动关窗腾出名额）
      const enterTimeoutSec = Math.max(0, Number(this.settings.enterFlowTimeoutSec ?? 90) || 0);
      if (enterTimeoutSec > 0 && ageMs >= enterTimeoutSec * 1000) {
        let detail = '页面未能进入就绪状态';
        if (isGoogleAuthUrl(url)) {
          detail = '停留在谷歌账号验证/登录页';
        } else if (slot.kind !== 'image' && !slot.clientId) {
          detail = '插件未连接或页面未进入 Flow';
        } else if (!this.onProjectPage(slot)) {
          detail =
            !this.settings.autoCreateFirstProject && !this.record(slot.accountId).lastProjectUrl
              ? '停留在首页未进入项目（可开启「首次自动创建项目」或检查是否已注册 Flow）'
              : '未能打开或新建 Flow 项目（可能账号未注册或页面异常）';
        } else {
          detail = 'Flow 项目主界面加载超时';
        }
        await this.closeInvalidOrTimeoutEntrySlot(
          slot,
          `打开超过 ${enterTimeoutSec} 秒未能进入 Flow 主界面（${detail}）`,
          'entry_timeout',
        );
        return;
      }
    }
    // 兜底守护：仅对 Flow 视频插件模式检查 hosted_batch_finished 超时收尾
    if ((slot.kind || 'video') === 'video' && slot.phase === 'running' && slot.chunkRowIds.length > 0 && slot.finalizing.size === 0) {
      const allSettled = slot.chunkRowIds.every((id) => {
        const r = this.rowById(id);
        return !r || (r.status !== 'running' && r.status !== 'assigned');
      });
      if (allSettled) {
        if (!(slot as any)._allSettledAt) {
          (slot as any)._allSettledAt = now();
        } else if (now() - (slot as any)._allSettledAt >= 12_000) {
          const dlState = await this.hasPendingSlotDownloads(slot);
          if (dlState.pending) {
            return;
          }
          delete (slot as any)._allSettledAt;
          if (slot.clientId) this.server.notify(slot.clientId, 'stop_tasks', {});
          this.log(`🏁 ${slot.email} 本批 ${slot.chunkRowIds.length} 条任务已全部落盘完成，自动收尾并释放浏览器`, 'success');
          slot.chunkRowIds = [];
          slot.chunkPaths = {};
          slot.chunkEndPaths = {};
          slot.chunkId = undefined;
          slot.phase = 'idle';
          slot.busy = false;
          slot.lastProgressAt = now();
          this.syncSlotProgress(slot);
          this.save();
          const cap = Math.max(1, this.settings.maxPerAccount || 4);
          if (slot.assignedTotal + slot.failCount >= cap || !this.dispatchable(slot.accountId).length) {
            await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', slot.assignedTotal + slot.failCount >= cap ? `已达本次上限 ${cap} 条` : '任务已全部完成');
          }
          return;
        }
      } else {
        delete (slot as any)._allSettledAt;
      }
    }
    if (this.settings.stuckMinutes > 0) {
      const idle = now() - slot.lastProgressAt;
      if ((slot.phase === 'running' || slot.phase === 'uploading') && idle > this.settings.stuckMinutes * 60_000) {
        if (slot.clientId) this.server.notify(slot.clientId, 'stop_tasks', {});
        await this.failAccount(slot, `超过 ${this.settings.stuckMinutes} 分钟没有任何进度`);
        return;
      }
      const isNonRunningStuck =
        slot.finalizing.size === 0 &&
        (slot.phase === 'probing' ||
          slot.phase === 'waiting_plugin' ||
          slot.phase === 'need_project' ||
          (slot.worked && slot.phase === 'idle'));
      if (isNonRunningStuck && idle > this.settings.stuckMinutes * 60_000) {
        const dlState = await this.hasPendingSlotDownloads(slot);
        if (!dlState.pending) {
          this.log(`⚠️ ${slot.email} 在「${slot.phase}」状态停留超过 ${this.settings.stuckMinutes} 分钟无进展，自动回收关闭浏览器切换下一账号`, 'warn');
          await this.closeSlot(
            slot,
            slot.doneCount > 0 ? 'finished' : 'skipped',
            `等待页面/插件超时（${this.settings.stuckMinutes}分钟），已自动回收`,
          );
          return;
        }
      }
    }
  }

  private onProjectPage(slot: Slot) {
    return !!extractProjectId(slot.currentUrl);
  }

  /**
   * 确认 Flow 项目页面已经真正打开并且工作区 UI（提示词框 + 生成按钮或点数不足警告按钮 + 拖放区/素材画布）已渲染完成。
   * 杜绝仅凭 URL 含 /project/<id> 就立即开始读积分/清空媒体/拖拽上传图片，导致页面还在白屏/转圈时上传失败；
   * 同时识别「点数不足警告」按钮，防止上一批生成完耗尽积分后死等生成按钮而卡死不关窗。
   */
  private async waitForProjectUiReady(slot: Slot, maxWaitMs = 25_000): Promise<boolean> {
    const pid = extractProjectId(slot.currentUrl);
    if (!pid) return false;
    const isFf = slot.browserEngine === 'firefox';
    if (!isFf) {
      if (!slot.pageWsUrl) {
        await this.refreshPages().catch(() => { });
      }
      if (!slot.pageWsUrl) return true;
    } else if (!slot.ffTabId || !firefoxFlowBridge.isTabConnected(slot.ffTabId)) {
      return false;
    }

    const deadline = now() + maxWaitMs;
    let firstChecked = false;
    while (now() < deadline) {
      if (!this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing') return false;
      let status: any = null;
      try {
        status = isFf
          ? await firefoxFlowBridge.execInTab(slot.ffTabId!, checkFlowProjectReadyExpression, 5000)
          : await evaluate(slot.pageWsUrl!, checkFlowProjectReadyExpression, 5000);
      } catch {
        await this.refreshPages().catch(() => { });
      }
      if (status && status.inProject === false) {
        if (status.href) slot.currentUrl = String(status.href);
        slot.readyProjectId = undefined;
        slot.insufficientPointsUi = false;
        return false;
      }
      if (status?.ready) {
        slot.insufficientPointsUi = Boolean(status.insufficientPointsVisible && !status.genBtnVisible);
        slot.lastProgressAt = now();
        slot.enteredMainAt = slot.enteredMainAt || now();
        slot.entryGateHits = 0;
        slot.entryGateKind = undefined;
        const curPid = extractProjectId(status.href || slot.currentUrl) || pid;
        if (slot.readyProjectId !== curPid) {
          slot.phase = 'probing';
          slot.message = '⏳ Flow 项目界面已打开，等待工作区组件稳定…';
          this.emit();
          const settleMs = (!status.hasDropZoneText && !status.mediaTiles) ? 1500 : 1000;
          await new Promise((r) => setTimeout(r, settleMs));
          slot.readyProjectId = curPid;
        }
        return true;
      }
      if (!firstChecked) {
        firstChecked = true;
        slot.phase = 'probing';
        slot.message = '⏳ 等待 Flow 项目界面加载完成…';
        this.emit();
      }
      await new Promise((r) => setTimeout(r, 600));
    }
    slot.phase = 'probing';
    slot.message = '⏳ Flow 项目界面仍在加载中，继续等待…';
    this.emit();
    return false;
  }

  private async advance(slot: Slot) {
    if (!this.running || slot.phase === 'closing' || slot.phase === 'running' || slot.phase === 'uploading' || slot.phase === 'launching' || (slot as any)._closing) return;

    if (this.paused) {
      slot.phase = 'idle';
      slot.message = '已暂停';
      return;
    }

    if (slot.kind === 'image') {
      await this.advanceImageSlot(slot);
      return;
    }
    if (slot.kind === 'gpt_image') {
      await this.advanceGptImageSlot(slot);
      return;
    }
    if (slot.kind === 'dola_video') {
      await this.advanceDolaVideoSlot(slot);
      return;
    }
    if (slot.kind === 'rh_video') {
      await this.advanceRhVideoSlot(slot);
      return;
    }

    // 严格确保上一批任务已全部生成完、视频下载完且落盘保存完，才允许进入下一批调度或关窗判定
    if (slot.chunkRowIds.length > 0 || slot.finalizing.size > 0) {
      slot.phase = 'idle';
      slot.message = '⏳ 正在等待本批视频下载与保存归位完成…';
      return;
    }
    if (slot.worked) {
      const dlState = await this.hasPendingSlotDownloads(slot);
      if (dlState.pending) {
        slot.phase = 'idle';
        slot.message = '⏳ 正在等待浏览器内视频文件下载完成…';
        return;
      }
    }

    // 0) 优先检查是否已达单号上限或已无待生成任务（放在最前面，防止已经生成完的浏览器因新建项目/断连/等待页面而卡住不关窗）
    this.syncToActiveTab();
    for (const t of this.ensureTaskTabs()) {
      if (!t.running || t.paused) continue;
      const missingAssetRows = t.rows.filter(
        (r) => r.status === 'pending' && (!r.imagePath || !existsSync(r.imagePath)),
      );
      const mDir = t.materialDir || this.settings.materialDir;
      if (missingAssetRows.length && mDir) {
        findAssets(missingAssetRows, mDir);
      }
    }

    const cap = Math.max(1, this.settings.maxPerAccount || 4);
    if (slot.assignedTotal + slot.failCount >= cap) {
      if (slot.finalizing.size) {
        slot.phase = 'idle';
        slot.message = '等视频保存完再关闭浏览器…';
        return;
      }
      this.log(`✅ ${slot.email} 本次已领 ${slot.assignedTotal} 条（每个账号上限 ${cap}），关闭浏览器换下一个账号`);
      await this.closeSlot(slot, 'finished', `已达本次上限 ${cap} 条`);
      return;
    }

    this.tryAdvanceMultiRoundTabs();
    const allPending = this.dispatchable();
    const pending = this.dispatchable(slot.accountId);
    if (!pending.length) {
      if (slot.finalizing.size) {
        slot.phase = 'idle';
        slot.message = '等视频保存完再关闭浏览器…';
        return;
      }
      if (!allPending.length) {
        slot.phase = 'idle';
        slot.message = '没有待生成的任务了';
        await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '任务已全部完成');
        return;
      }
      // 全局还有待重试任务，但当前账号已测试失败过这些任务，必须换其他账号测试 → 关闭当前浏览器腾出槽位
      this.log(`🔄 ${slot.email} 剩余 ${allPending.length} 条待重试任务需换其他账号测试，关闭当前浏览器切换新账号`);
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '剩余重试任务需换其他账号');
      return;
    }

    // 1) 等插件
    if (!slot.clientId || !this.server.clients.has(slot.clientId)) {
      slot.clientId = undefined;
      slot.phase = 'waiting_plugin';
      slot.message = '等待插件连接（请确认这个浏览器已安装 FlowCue 插件，并停留在 Flow 页面）';
      // 页面不在 Flow（比如被手动导航走了）→ 拉回去
      if (slot.pageWsUrl && slot.currentUrl && !isFlowUrl(slot.currentUrl) && !isGoogleAuthUrl(slot.currentUrl)
        && now() - slot.startedAt > 15000) {
        await navigate(slot.pageWsUrl, toChineseFlowUrl(this.record(slot.accountId).lastProjectUrl)).catch(() => { });
      }
      return;
    }

    // 2) 必须在项目页
    if (!this.onProjectPage(slot)) {
      await this.ensureProject(slot);
      return;
    }

    // 3) 每 N 条新建项目，避免项目里视频太多变卡
    const rec = this.record(slot.accountId);
    const everyN = this.settings.newProjectEvery;
    if (everyN > 0 && (rec.projectGenerated || 0) >= everyN) {
      this.log(`🆕 ${slot.email} 当前项目已生成 ${rec.projectGenerated} 条，自动新建项目`);
      rec.projectGenerated = 0;
      rec.projectUploadedImages = [];
      // 不要再跳回旧项目；重新允许自动点「新建项目」
      slot.triedLastUrl = true;
      slot.newProjectTries = 0;
      slot.readyProjectId = undefined;
      this.save();
      if (slot.pageWsUrl) await navigate(slot.pageWsUrl, toChineseFlowUrl()).catch(() => { });
      return;
    }

    // 2.5) 严格等待 Flow 项目界面（底部提示词框 + 生成按钮 + 拖放区/素材画布）真正渲染完成，再开始读积分/清空媒体/上传图片
    const uiReady = await this.waitForProjectUiReady(slot, 25_000);
    if (!uiReady) {
      if (!this.onProjectPage(slot)) {
        await this.ensureProject(slot);
      }
      return;
    }

    // 4) 读积分（若刚跑完上一批或页面已显示点数不足警告，强制刷新面板读取真实最新积分与每日重置时间）
    slot.phase = 'probing';
    slot.message = '读取积分…';
    this.emit();
    let points: number | null = null;
    const forceProbePoints = Boolean(slot.worked || slot.insufficientPointsUi);
    try {
      const res = await this.server.call(slot.clientId, 'get_points', forceProbePoints ? { force: true } : {}, 25_000);
      const v = res?.data?.remaining_points;
      points = typeof v === 'number' ? v : (v != null && !isNaN(Number(v)) ? Number(v) : null);
      const rt = normalizeResetTime24h(res?.data?.reset_time);
      if (rt) rec.pointsResetTime = rt;
      if (forceProbePoints && points != null) {
        (slot as any)._freshPointsReadAt = now();
      }
    } catch (e: any) {
      this.log(`⚠️ ${slot.email} 读取积分失败：${e?.message || e}`, 'warn');
    }
    slot.points = points;
    if (points != null) rec.lastPoints = points;
    const cost = Math.max(1, this.settings.costPerTask);
    if (points != null && points < cost) {
      rec.exhaustedAt = now();
      this.notifySlotPluginStatus(slot, 'switching', '积分不足 · 即将换号', `剩余积分 ${points}（需 ${cost}），即将关闭当前窗口换下一个账号…`);
      this.log(`🪫 ${slot.email} 剩余积分 ${points}，不够生成 1 条（每条 ${cost}），关闭浏览器换下一个账号`);
      this.save();
      await this.closeSlot(slot, 'exhausted', `积分不足（剩 ${points}）`);
      return;
    }
    if (slot.insufficientPointsUi && (slot.worked || points == null)) {
      rec.exhaustedAt = now();
      const rtText = rec.pointsResetTime ? `，每日 ${rec.pointsResetTime} 更新` : '';
      this.log(
        `🪫 ${slot.email} 本批任务已生成并保存完毕，页面显示「点数不足警告」${points != null ? `（剩余积分 ${points}${rtText}）` : ''}，关闭浏览器换下一个账号`,
        'warn',
      );
      this.save();
      await this.closeSlot(slot, 'exhausted', points != null ? `积分不足（剩 ${points}）` : '页面显示点数不足');
      return;
    }
    if (points != null && points >= cost && !slot.insufficientPointsUi) {
      rec.exhaustedAt = undefined;
    }
    const baseWant = Math.min(
      points != null
        ? Math.min(Math.floor(points / cost), Math.max(1, this.settings.maxPerChunk))
        : Math.max(1, this.settings.fallbackChunk),
      cap - slot.assignedTotal,
    );
    const want = this.computeFairChunkLimit(slot, baseWant);
    if (want <= 0) {
      slot.phase = 'idle';
      return;
    }

    // 4.5) 先按「同图归类 + 优先复用当前账号已有图片」策略预选本批任务，判断是否可以直接跳过清空项目
    const preChunk = this.selectChunkForSlot(slot, want);
    if (!preChunk.length) {
      slot.phase = 'idle';
      return;
    }
    const uploadedKeySet = new Set(
      (rec.lastProjectUrl && Array.isArray(rec.projectUploadedImages) ? rec.projectUploadedImages : [])
        .map((k) => String(k || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const preChunkImageKeys = [...new Set(preChunk.flatMap((r) => this.getRowUploadKeys(r)))];
    const canReuseProjectImages =
      preChunkImageKeys.length > 0 &&
      preChunkImageKeys.every((k) => uploadedKeySet.has(k));

    // 5) 领取任务前：若本批任务所需图片已全部存在于当前账号项目内，则智能跳过清空直接 0 上传复用；否则按设置清空旧媒体
    if (canReuseProjectImages) {
      this.log(`♻️ ${slot.email} 当前项目已存有本批所需图片（${preChunkImageKeys.join('、')}），跳过清空项目直接复用！`, 'info');
    } else if (this.settings.clearBeforeBatch) {
      if (slot.finalizing.size) {
        slot.phase = 'idle';
        slot.message = '等上一批视频保存完再清空项目…';
        return;
      }
      slot.phase = 'probing';
      slot.message = '清空当前项目里的旧内容…';
      this.emit();
      let clearRemain = 0;
      try {
        const r = await this.server.call(slot.clientId!, 'clear_media', {}, 40_000);
        const d = r?.data || {};
        clearRemain = Number(d.after ?? 0);
        if (d.before) this.log(`🧹 ${slot.email} 已清空项目旧内容（${d.before} → ${d.after ?? '?'} 个）${r?.success ? '' : '，部分没删掉'}`, r?.success ? 'info' : 'warn');
      } catch (e: any) {
        clearRemain = 1;
        this.log(`⚠️ ${slot.email} 清空项目失败：${e?.message || e}（继续生成）`, 'warn');
      }
      if (!this.slots.has(slot.accountId) || !this.running) return;
      if (clearRemain === 0) {
        rec.projectUploadedImages = [];
      }
      // 如果本浏览器已经跑过上一批任务，且旧项目里的媒体未能清空，自动新建一个干净项目，防止上一批的旧图与下一批任务串图
      if (slot.worked && clearRemain > 0 && slot.newProjectTries < 3) {
        this.log(`🗂 ${slot.email} 上一批旧素材未能清空（剩 ${clearRemain} 个），自动新建干净项目隔离批次…`);
        rec.lastProjectUrl = undefined;
        rec.projectGenerated = 0;
        rec.projectUploadedImages = [];
        slot.readyProjectId = undefined;
        this.save();
        await this.ensureProject(slot);
        return;
      }
    }

    // 5.5) 上传图片前再次确认 Flow 项目界面仍处于已打开且可交互状态（防清空媒体/弹窗跳转导致页面重载）
    const readyBeforeUpload = await this.waitForProjectUiReady(slot, 15_000);
    if (!readyBeforeUpload) {
      if (!this.onProjectPage(slot)) {
        await this.ensureProject(slot);
      }
      return;
    }
    if (slot.insufficientPointsUi && slot.worked) {
      rec.exhaustedAt = now();
      this.log(`🪫 ${slot.email} 页面已显示「点数不足警告」，不再继续上传下一批，关闭浏览器换下一个账号`, 'warn');
      this.save();
      await this.closeSlot(slot, 'exhausted', points != null ? `积分不足（剩 ${points}）` : '页面显示点数不足');
      return;
    }

    // 5) 领取任务（按当前剩余任务与空闲/并发窗口实时重算平分上限，并按同图聚合与复用策略选取，排除在等待期间已被其他槽位领走的行）
    const wantNow = this.computeFairChunkLimit(slot, baseWant);
    const inFlightNow = this.getInFlightRowIds();
    const stillValidPreChunk = wantNow > 0
      ? preChunk
          .filter((r) => r.status === 'pending' && !inFlightNow.has(r.id) && !this.isRowBlockedForAccount(r, slot.accountId))
          .slice(0, wantNow)
      : [];
    const chunk = stillValidPreChunk.length > 0 ? stillValidPreChunk : this.selectChunkForSlot(slot, wantNow);
    if (!chunk.length) {
      slot.phase = 'idle';
      return;
    }
    const chunkId = `hf${now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkId = chunkId;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkPaths = {};
    slot.chunkEndPaths = {};
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    for (const r of chunk) {
      r.status = 'assigned';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      const upTry = (r.uploadAttempts || 0) + 1;
      const ownerTab = this.getTabOfRow(r.id);
      const mDir = ownerTab?.materialDir || this.settings.materialDir;
      if (
        (!r.imagePath || !existsSync(r.imagePath) || (Boolean(r.endImageName) && (!r.endImagePath || !existsSync(r.endImagePath)))) &&
        mDir
      ) {
        findAssets([r], mDir);
      }
      // 上传短名字副本（HF005_xxxxxx.jpg），避免 Flow 资源面板把长名字截断后选不上，且同一张图名字固定不变
      if (r.flippedPath && existsSync(r.flippedPath)) slot.chunkPaths[r.id] = r.flippedPath;
      else {
        try { slot.chunkPaths[r.id] = makeUploadCopy(r.imagePath!, getFlowPoolDir()); } catch { slot.chunkPaths[r.id] = r.imagePath!; }
      }
      r.uploadName = basename(slot.chunkPaths[r.id]);

      if (r.endImagePath && existsSync(r.endImagePath)) {
        if (r.endFlippedPath && existsSync(r.endFlippedPath)) slot.chunkEndPaths[r.id] = r.endFlippedPath;
        else {
          try { slot.chunkEndPaths[r.id] = makeUploadCopy(r.endImagePath, getFlowPoolDir()); } catch { slot.chunkEndPaths[r.id] = r.endImagePath; }
        }
        r.endUploadName = basename(slot.chunkEndPaths[r.id]);
      }

      const rowUploadKeys = this.getRowUploadKeys(r);
      if (canReuseProjectImages && rowUploadKeys.every((k) => uploadedKeySet.has(k))) {
        r.message = `♻️ 复用 ${slot.email} 项目中已有的图片（免重新上传）…`;
      } else {
        r.message = (r.uploadAttempts || 0) > 0
          ? `📤 正在用 ${slot.email} 测试上传原图（第 ${upTry}/5 个账号）…`
          : `📤 正在用 ${slot.email} 上传${slot.chunkEndPaths[r.id] ? ' 2 张' : ''}图片到 Flow…`;
      }
    }
    this.save();

    // 6) 上传图片（若已在项目中，插件会按账本与页面直接秒级跳过，0等待；若多条任务共用同一张图，去重后只传1张）
    const uniqueUploadCount = new Set(
      chunk.flatMap((r) => [slot.chunkPaths[r.id], slot.chunkEndPaths[r.id]].filter(Boolean) as string[]),
    ).size;
    slot.phase = 'uploading';
    slot.lastProgressAt = now();
    slot.message = canReuseProjectImages
      ? `♻️ 校验复用已有图片（${uniqueUploadCount} 张图 → ${chunk.length} 个片段）…`
      : `上传 ${uniqueUploadCount} 张图片（供 ${chunk.length} 个片段使用）…`;
    this.emit();
    let failedRows: FlowRow[] | 'not_project';
    try {
      failedRows = await this.uploadChunk(slot, chunk);
    } catch (e: any) {
      this.log(`⚠️ ${slot.email} ${e?.message || e}，本批退回队列`, 'warn');
      if (this.slots.has(slot.accountId) && slot.chunkId === chunkId) {
        this.releaseChunk(slot, '上传图片出错，已退回队列', false);
        slot.phase = 'idle';
      }
      return;
    }
    if (!this.slots.has(slot.accountId) || slot.chunkId !== chunkId) return;
    if (failedRows === 'not_project') {
      slot.readyProjectId = undefined;
      this.releaseChunk(slot, 'Flow 项目界面尚未就绪，已退回队列等待页面打开', false);
      slot.phase = 'idle';
      return;
    }
    const okRows = chunk.filter((r) => !failedRows.includes(r));
    if (okRows.length > 0) {
      for (const r of okRows) r.uploadTimeoutAttempts = 0;
      this.recordAccountUploadedImages(
        slot.accountId,
        okRows.flatMap((r) => this.getRowUploadKeys(r)),
      );
    }
    for (const r of failedRows) {
      const rawUploadErr = String((r as any)._lastUploadError || '');
      const isPolicyReject = FLOW_UPLOAD_POLICY_REJECT_RE.test(rawUploadErr);
      if (isPolicyReject) {
        const cleanDetail = rawUploadErr.replace(/^Flow 拒绝上传：\s*/i, '').trim().slice(0, 60);
        const rejectMsg = this.settings.autoFlipOnReject
          ? '图片上传被拒（已自动水平翻转重传，仍然失败）'
          : '图片上传被拒（可点「翻转」手动翻转后再试）';
        this.failUploadRow(r, slot.accountId, rejectMsg);
        slot.chunkFail++;
        slot.failCount++;
        this.addSlotFailReason(slot, `${r.groupName}：图片上传被拒${cleanDetail ? `（${cleanDetail}）` : ''}`);
        this.log(
          `🚫 ${slot.email} 素材 ${r.imageName || r.groupName} 上传被 Flow 拒绝${cleanDetail ? `：${cleanDetail}` : ''}（已测 ${r.uploadAttempts || 1}/5 个账号）`,
          'warn',
        );
      } else {
        // 弱网/未知原因导致的上传超时：自动换号补传，但同样累计失败账号与次数，满 5 个不同账号后停止标失败，杜绝死循环
        if (!Array.isArray(r.uploadFailedAccountIds)) r.uploadFailedAccountIds = [];
        if (!r.uploadFailedAccountIds.includes(slot.accountId)) {
          r.uploadFailedAccountIds.push(slot.accountId);
        }
        r.uploadTimeoutAttempts = Math.max((r.uploadTimeoutAttempts || 0) + 1, r.uploadFailedAccountIds.length);
        r.updatedAt = now();
        const maxTimeoutRetries = 5;
        if (r.uploadTimeoutAttempts >= maxTimeoutRetries) {
          r.status = 'failed';
          r.message = `图片上传多次超时未成功（已换 ${r.uploadTimeoutAttempts} 个账号自动补传均超时，请检查网络或素材图片）`;
          slot.chunkFail++;
          slot.failCount++;
          this.addSlotFailReason(slot, `${r.groupName}：图片上传多次超时`);
          this.log(`❌ ${slot.email} 素材 ${r.imageName || r.groupName} 已连续 ${r.uploadTimeoutAttempts}/${maxTimeoutRetries} 个账号上传超时，已标记失败并停止重试`, 'warn');
        } else {
          r.status = 'pending';
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = `⏳ 网络较慢图片上传超时（已试 ${r.uploadTimeoutAttempts}/${maxTimeoutRetries} 个账号，正换号自动补传…）`;
          this.log(`⏳ ${slot.email} 素材 ${r.imageName || r.groupName} 因网络较慢上传超时（${r.uploadTimeoutAttempts}/${maxTimeoutRetries}），已退回队列换号自动补传`, 'warn');
        }
      }
    }
    slot.chunkRowIds = okRows.map((r) => r.id);
    if (!okRows.length) {
      slot.chunkId = undefined;
      this.syncSlotProgress(slot);
      this.save();
      this.notifySlotPluginStatus(slot, 'switching', '本批上传未成功 · 换号中', '即将关闭当前窗口并切换到下一个账号重新上传…');
      this.log(`⏭ ${slot.email} 本批图片未完成上传，关闭当前浏览器并换号重试`, 'warn');
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '本批图片上传未完成，已换号重试');
      return;
    }

    // 7) 提交生成
    const s = this.settings;
    const downloadTab = this.getTabOfRow(okRows[0]?.id) || this.getActiveTab();
    const directDownloadDir = this.getEffectiveOutputDirForTab(downloadTab, true);
    let directDownload = false;
    if (slot.pageWsUrl && directDownloadDir) {
      try {
        await cdpSend(slot.pageWsUrl, 'Page.setDownloadBehavior', { behavior: 'allow', downloadPath: directDownloadDir }, 5000);
        directDownload = true;
      } catch (error) { this.log(`下载目录设置未生效，将自动归位：${String(error)}`, 'warn'); }
    }
    const sentPromptByRow = new Map<string, string>();
    const sentImgKeyByRow = new Map<string, string>();
    const tasks = okRows.map((r, i) => {
      const p = slot.chunkPaths[r.id];
      const pEnd = slot.chunkEndPaths[r.id];
      const sentPrompt = r.prompt;
      sentPromptByRow.set(r.id, sentPrompt);
      sentImgKeyByRow.set(r.id, this.getRowImageKey(r));
      const preFiles = new Set<string>([
        ...(directDownloadDir ? this.getValidRowOutputPaths(r, directDownloadDir) : []),
        ...(r.outputPath && existsSync(r.outputPath) ? [r.outputPath] : []),
        ...(r.rejectedOutputPath && existsSync(r.rejectedOutputPath) ? [r.rejectedOutputPath] : []),
        ...((r.outputPaths || []).filter((fp) => Boolean(fp && existsSync(fp)))),
      ]);
      if (directDownloadDir) {
        const suiteDir = join(directDownloadDir, groupFolderName(r.groupName));
        const baseOutName = outputFileName(r.groupName);
        for (const cand of [join(suiteDir, baseOutName), join(suiteDir, '已选素材', baseOutName)]) {
          if (existsSync(cand)) preFiles.add(cand);
        }
        try {
          if (existsSync(suiteDir)) {
            const stem = baseOutName.replace(/\.mp4$/i, '');
            for (const ent of readdirSync(suiteDir, { withFileTypes: true })) {
              if (
                ent.isFile() &&
                (ent.name === baseOutName || (ent.name.startsWith(`${stem} (`) && ent.name.toLowerCase().endsWith('.mp4')))
              ) {
                preFiles.add(join(suiteDir, ent.name));
              }
            }
          }
        } catch { }
      }
      r.preSubmitOutputPaths = [...preFiles];

      let filename = outputFileName(r.groupName);
      if (directDownload) {
        const stem = filename.replace(/\.mp4$/i, '');
        const suiteDir = join(directDownloadDir, groupFolderName(r.groupName));
        for (
          let n = 1;
          existsSync(join(suiteDir, filename)) || existsSync(join(suiteDir, '已选素材', filename));
          n++
        ) {
          filename = `${stem} (${n}).mp4`;
        }
      }
      const effectiveMode = r.mode || s.mode;
      return {
        prompt: sentPrompt,
        image_name: basename(p),
        local_image_path: p,
        ...(pEnd ? { end_image_name: basename(pEnd), end_local_image_path: pEnd } : {}),
        download_path: `${directDownload ? "HedraFinal/" : "HedraFlow/"}${groupFolderName(r.groupName)}/${filename}`,
        flatFilename: outputFileName(r.groupName),
        duration: s.duration,
        aspect_ratio: s.aspectRatio,
        model: s.model,
        mode: effectiveMode,
        resolution: s.resolution,
        interval: s.interval,
        count: 1,
        single_prompt: true,
        segment_index: i + 1,
      };
    });
    slot.message = `提交 ${okRows.length} 条到插件…`;
    let res: any = null;
    try {
      res = await this.server.call(slot.clientId!, 'run_tasks', { batch_id: chunkId, tasks, clear_existing: true }, 30_000);
    } catch (e: any) {
      res = { success: false, error: e?.message || String(e) };
    }
    if (!this.slots.has(slot.accountId) || slot.chunkId !== chunkId) return;
    if (!res?.success) {
      const err = String(res?.error || '未知错误');
      if (/正在运行/.test(err)) {
        this.server.notify(slot.clientId!, 'stop_tasks', {});
        this.releaseChunk(slot, '插件上一批还在运行，稍后重试', false);
        slot.phase = 'idle';
        return;
      }
      if (/不在 Flow/.test(err)) {
        this.releaseChunk(slot, '浏览器不在项目页，已退回队列', false);
        slot.phase = 'idle';
        return;
      }
      await this.failAccount(slot, `插件拒绝任务：${err}`);
      return;
    }
    slot.worked = true;
    slot.enteredMainAt = slot.enteredMainAt || now();
    slot.insufficientPointsUi = false;
    delete (slot as any)._freshPointsReadAt;
    slot.assignedTotal += okRows.length;
    const submitTs = now();
    for (const r of okRows) {
      const curVer = ensureRowPromptVersions(r);
      r.status = 'running';
      r.taskSubmittedAt = submitTs;
      r.dispatchedPrompt = sentPromptByRow.get(r.id) ?? r.prompt;
      r.dispatchedPromptVersion = curVer;
      r.dispatchedImageKey = sentImgKeyByRow.get(r.id) ?? this.getRowImageKey(r);
      if (
        r.pendingRegenAfterRun &&
        String(r.prompt || '').trim() === String(r.dispatchedPrompt || '').trim() &&
        this.getRowImageKey(r) === r.dispatchedImageKey
      ) {
        r.pendingRegenAfterRun = false;
      }
      const roundTag = (r.roundTarget || 1) > 1 ? `第 ${(r.roundDone || 0) + 1}/${r.roundTarget} 遍 · ` : '';
      r.message = r.pendingRegenAfterRun
        ? `生成中，本批结束后将按新修改内容重跑（${slot.email}）`
        : `生成中（${roundTag}${slot.email}）`;
    }
    slot.phase = 'running';
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.log(`📨 ${slot.email} 领取 ${okRows.length} 条（当前积分 ${points ?? '未知'}）`);
    this.save();
    // busy 保持为 true，直到 hosted_batch_finished
  }

  /** 上传本批图片（支持单图与双图去重合并上传），返回上传失败（翻转后仍失败）的行；'not_project' 表示页面不对 */
  private async uploadChunk(slot: Slot, chunk: FlowRow[]): Promise<FlowRow[] | 'not_project'> {
    const rec = this.record(slot.accountId);
    const knownUploadedNames =
      rec.lastProjectUrl && Array.isArray(rec.projectUploadedImages) ? rec.projectUploadedImages : [];
    const call = async (paths: string[]) => {
      const uniquePaths = [...new Set(paths.filter(Boolean))];
      if (!uniquePaths.length) return { failed: [], errors: {} };
      const timeoutSec = Math.min(900, 180 + uniquePaths.length * 120);
      const hb = setInterval(() => {
        slot.lastProgressAt = now();
      }, 15_000);
      try {
        const res = await this.server.call(slot.clientId!, 'upload_images', {
          paths: uniquePaths,
          timeout_seconds: timeoutSec,
          upload_id: slot.chunkId,
          known_uploaded_names: knownUploadedNames,
        }, (timeoutSec + 90) * 1000);
        return res?.data || {};
      } finally {
        clearInterval(hb);
      }
    };
    const rowPathsOf = (r: FlowRow) => [slot.chunkPaths[r.id], slot.chunkEndPaths[r.id]].filter(Boolean) as string[];
    const allPaths = [...new Set(chunk.flatMap((r) => rowPathsOf(r)))];
    let data: any;
    try {
      data = await call(allPaths);
    } catch (e: any) {
      throw new Error(`上传图片失败：${e?.message || e}`);
    }
    slot.lastProgressAt = now();
    let failed: string[] = Array.isArray(data.failed) ? [...data.failed] : [];
    const errors: Record<string, string> = { ...(data.errors || {}) };
    if (failed.length && failed.every((p) => /不在 Flow 项目页面|项目界面未加载|工作区未就绪/.test(String(errors[p] || errors._all || '')))) return 'not_project';
    const syncRowUploadError = (r: FlowRow) => {
      const p1 = slot.chunkPaths[r.id];
      const p2 = slot.chunkEndPaths[r.id];
      const e1 = p1 && failed.includes(p1) ? String(errors[p1] || errors._all || '') : '';
      const e2 = p2 && failed.includes(p2) ? String(errors[p2] || errors._all || '') : '';
      if (e1 && e2) (r as any)._lastUploadError = `${e1}；图2：${e2}`;
      else if (e2) (r as any)._lastUploadError = `[图2] ${e2}`;
      else (r as any)._lastUploadError = e1 || (failed.includes(p1) || (p2 && failed.includes(p2)) ? String(errors._all || '') : '');
    };
    for (const r of chunk) syncRowUploadError(r);
    if (!failed.length) return [];

    // 针对弱网超时（非 Flow 明确内容违规被拒）的图片，在当前浏览器再自动补传确认一次
    const timeoutRetryPaths = [...new Set(failed.filter((p) => !FLOW_UPLOAD_POLICY_REJECT_RE.test(String(errors[p] || ''))))];
    if (timeoutRetryPaths.length && this.slots.has(slot.accountId) && this.running) {
      this.log(`⏳ ${slot.email} 有 ${timeoutRetryPaths.length} 张图片因网络较慢尚未完成确认，正在当前窗口继续等待/补传…`, 'info');
      slot.message = `网络较慢，继续确认 ${timeoutRetryPaths.length} 张图片上传…`;
      this.notifySlotPluginStatus(slot, 'uploading', '弱网补传确认中', `有 ${timeoutRetryPaths.length} 张图片尚未确认，正在当前窗口补传…`);
      this.emit();
      try {
        const dRetry = await call(timeoutRetryPaths);
        const fRetry: string[] = Array.isArray(dRetry.failed) ? dRetry.failed : [];
        const errRetry = dRetry.errors || {};
        const stillFailedSet = new Set(failed);
        for (const p of timeoutRetryPaths) {
          if (!fRetry.includes(p)) {
            stillFailedSet.delete(p);
            delete errors[p];
          } else if (errRetry[p]) {
            errors[p] = errRetry[p];
          }
        }
        failed = [...stillFailedSet];
        for (const r of chunk) syncRowUploadError(r);
      } catch {
        // 保持原状
      }
    }
    if (!failed.length) return [];

    // 默认不自动翻转，只有开启 autoFlipOnReject 时才对被拒图片自动水平翻转重传
    if (!this.settings.autoFlipOnReject) {
      return chunk.filter((r) => rowPathsOf(r).some((p) => failed.includes(p)));
    }

    // 被拒的图片：水平翻转后重传一次（分别处理主图和图2）
    const retryPaths: string[] = [];
    const flippedOriginals = new Map<string, string>();
    for (const r of chunk) {
      const p1 = slot.chunkPaths[r.id];
      if (p1 && failed.includes(p1) && !(r.flippedPath && p1 === r.flippedPath) && r.imagePath) {
        try {
          const flipped = await flipImage(r.imagePath, getFlowPoolDir());
          r.flippedPath = flipped;
          slot.chunkPaths[r.id] = flipped;
          r.uploadName = basename(flipped);
          retryPaths.push(flipped);
          flippedOriginals.set(p1, flipped);
          this.log(`🔁 ${r.imageName} 上传被拒，已水平翻转后重传`, 'warn');
        } catch (e: any) {
          this.log(`⚠️ ${r.imageName} 翻转失败：${e?.message || e}`, 'warn');
        }
      }
      const p2 = slot.chunkEndPaths[r.id];
      if (p2 && failed.includes(p2) && !(r.endFlippedPath && p2 === r.endFlippedPath) && r.endImagePath) {
        try {
          const flippedEnd = await flipImage(r.endImagePath, getFlowPoolDir());
          r.endFlippedPath = flippedEnd;
          slot.chunkEndPaths[r.id] = flippedEnd;
          r.endUploadName = basename(flippedEnd);
          retryPaths.push(flippedEnd);
          flippedOriginals.set(p2, flippedEnd);
          this.log(`🔁 ${r.endImageName || '图2'} 上传被拒，已水平翻转后重传`, 'warn');
        } catch (e: any) {
          this.log(`⚠️ ${r.endImageName || '图2'} 翻转失败：${e?.message || e}`, 'warn');
        }
      }
    }
    const stillFailed = new Set(failed);
    if (retryPaths.length) {
      try {
        const d2 = await call(retryPaths);
        const f2: string[] = Array.isArray(d2.failed) ? d2.failed : [];
        for (const [origPath, flippedPath] of flippedOriginals.entries()) {
          stillFailed.delete(origPath);
          if (f2.includes(flippedPath)) stillFailed.add(flippedPath);
        }
      } catch {
        // 保持失败
      }
    }
    slot.lastProgressAt = now();
    return chunk.filter((r) =>
      rowPathsOf(r).some((p) => stillFailed.has(p)) ||
      (r.imagePath ? stillFailed.has(r.imagePath) : false) ||
      (r.endImagePath ? stillFailed.has(r.endImagePath) : false),
    );
  }

  /** 让浏览器/火狐容器进入一个 Flow 项目页 */
  private async ensureProject(slot: Slot) {
    const rec = this.record(slot.accountId);
    const isFf = slot.browserEngine === 'firefox';
    if (isFf) {
      if (!slot.ffTabId || !firefoxFlowBridge.isTabConnected(slot.ffTabId)) {
        slot.phase = 'need_project';
        slot.message = '火狐容器连接未就绪，请检查火狐开发版窗口';
        return;
      }
      // 生图严格只用专属生图项目，绝不复用视频项目 URL；若无专属生图项目则自动新建干净生图项目
      const lastUrl = rec.lastImageProjectUrl;
      if (lastUrl && !slot.triedLastUrl) {
        slot.triedLastUrl = true;
        slot.message = '打开专属生图项目…';
        await firefoxFlowBridge.navigateTab(slot.ffTabId, toChineseFlowUrl(lastUrl)).catch(() => {});
        return;
      }
      if (!this.settings.autoCreateFirstProject && !lastUrl && !rec.lastProjectUrl && !slot.worked) {
        slot.phase = 'need_project';
        slot.message = '首次打开：请在火狐容器标签页点击进入项目页（或开启「首次自动建项目」开关）';
        return;
      }
      if (slot.newProjectTries < 3) {
        slot.newProjectTries++;
        slot.message = '🦊 火狐容器自动新建专属生图项目…';
        const url = slot.currentUrl || '';
        if (!isFlowUrl(url) || !/[?&]hl=zh-CN/.test(url)) {
          await firefoxFlowBridge.navigateTab(slot.ffTabId, toChineseFlowUrl()).catch(() => {});
          await new Promise((r) => setTimeout(r, 5500));
        }
        try {
          const r = await firefoxFlowBridge.execInTab(slot.ffTabId, clickNewProjectExpression, 25_000);
          if (r === 'clicked') this.log(`🆕 ${slot.email} [火狐] 已自动点击「新建项目」（生图专属）`);
          else if (r === 'not_found') this.log(`⚠️ ${slot.email} [火狐] 没找到「新建项目」按钮`, 'warn');
        } catch (e: any) {
          this.log(`⚠️ ${slot.email} [火狐] 自动新建项目失败：${e?.message || e}`, 'warn');
        }
        return;
      }
      slot.phase = 'need_project';
      slot.message = '请在火狐容器里手动点「新建项目」或打开一个项目，进入后会自动继续';
      return;
    }
    if (!slot.pageWsUrl) {
      slot.phase = 'need_project';
      slot.message = '读不到浏览器页面，请手动打开 Flow 项目';
      return;
    }
    const targetLastUrl = slot.kind === 'image' ? rec.lastImageProjectUrl : rec.lastProjectUrl;
    if (targetLastUrl && !slot.triedLastUrl) {
      slot.triedLastUrl = true;
      slot.message = slot.kind === 'image' ? '打开专属生图项目…' : '打开上次的项目…';
      await navigate(slot.pageWsUrl, toChineseFlowUrl(targetLastUrl)).catch(() => { });
      return;
    }
    // 首次打开（没有记住的项目链接，且本次还未开始工作过）时，如果关闭了「首次自动建项目」开关，则停在首页等用户手动点（若已有视频项目且首次切到生图，自动新建独立生图项目避免混用）
    if (!this.settings.autoCreateFirstProject && !targetLastUrl && !(slot.kind === 'image' && rec.lastProjectUrl) && !slot.worked) {
      slot.phase = 'need_project';
      slot.message = '首次打开：请手动在浏览器里点击并进入项目页（或开启「首次自动建项目」开关），进入后会自动继续';
      return;
    }
    if (slot.newProjectTries < 3) {
      slot.newProjectTries++;
      slot.message = '自动新建项目…';
      // 先保证在 Flow 首页（且是中文界面）
      const url = slot.currentUrl || '';
      if (!isFlowUrl(url) || !/[?&]hl=zh-CN/.test(url)) {
        await navigate(slot.pageWsUrl, toChineseFlowUrl()).catch(() => { });
        await new Promise((r) => setTimeout(r, 6000));
        const pages = await listPages(slot.port);
        const flow = pages.find((p) => isFlowUrl(p.url));
        if (flow) {
          slot.currentUrl = flow.url;
          slot.pageWsUrl = flow.webSocketDebuggerUrl;
        }
      }
      try {
        const r = await evaluate(slot.pageWsUrl!, clickNewProjectExpression, 30000);
        if (r === 'clicked') this.log(`🆕 ${slot.email} 已自动点击「新建项目」`);
        else if (r === 'not_found') this.log(`⚠️ ${slot.email} 没找到「新建项目」按钮`, 'warn');
      } catch (e: any) {
        this.log(`⚠️ ${slot.email} 自动新建项目失败：${e?.message || e}`, 'warn');
      }
      return;
    }
    slot.phase = 'need_project';
    slot.message = '请在这个浏览器里手动点「新建项目」或打开一个项目，进入后会自动继续';
  }

  private hasRunningWork() {
    return [...this.slots.values()].some((s) => s.chunkRowIds.length > 0 || s.finalizing.size > 0);
  }

  /**
   * 综合两个时间计算账号冷却状态：
   * 1. 主要根据「每日更新点数时间 (pointsResetTime)」：
   *    - 若上次耗尽/使用后已经跨过最近一次重置时间点，则视为积分已刷新（自动解除冷却）；
   *    - 若尚未到下一次重置时间点，则冷却至下一次重置时间（如「积分已用完，20:07 刷新（约 2小时15分后）」）。
   * 2. 次要根据「最近使用时间 (lastUsedAt) / 耗尽时间 (exhaustedAt) + 冷却小时数 (exhaustedCooldownHours)」兜底：
   *    - 当账号尚未记录到 pointsResetTime 时，按实际最后一次使用/耗尽时间 + 冷却小时数计算剩余冷却时间。
   */
  /**
   * 原生 Chrome CDP 生图槽位执行流（零 FlowCue 插件依赖）：
   * - 支持 0 张（纯文生图）/ 1 张 / 多张参考图
   * - 无积分可读：持续按单号页内并发（1～6）流水线生图，直到任务全部完成、达到自定义上限或页面报错额度耗尽后自动冷却换号
   * - 多张输出（x1~x4）按与视频完全一致的 groupFolderName 目录平铺落盘，不额外建子文件夹
   */
  private async advanceImageSlot(slot: Slot) {
    this.syncToActiveTab();
    const s = this.settings;
    const perAccCap = Math.max(0, Math.floor(Number(s.imageMaxPerAccount ?? 0) || 0));
    if (perAccCap > 0 && slot.assignedTotal + slot.failCount >= perAccCap) {
      this.log(`✅ ${slot.email} 已达单账号生图上限 ${perAccCap} 条，关闭浏览器换下一个账号`, 'success');
      await this.closeSlot(slot, 'finished', `已达本次生图上限 ${perAccCap} 条`);
      return;
    }

    const allPending = this.dispatchable().filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'image');
    const pendingForSlot = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'image');
    if (!pendingForSlot.length) {
      if (!allPending.length) {
        await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '生图任务已全部完成');
      } else {
        this.log(`🔄 ${slot.email} 剩余 ${allPending.length} 条待重试生图任务需换其他账号，关闭当前浏览器切换新账号`);
        await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '剩余重试生图任务需换其他账号');
      }
      return;
    }

    const isFf = slot.browserEngine === 'firefox';
    // 1) 必须拿到 pageWsUrl（Chrome）或 ffTabId（火狐容器）并进入 Flow 项目页
    if (isFf) {
      if (!slot.ffTabId || !firefoxFlowBridge.isTabConnected(slot.ffTabId)) {
        slot.phase = 'probing';
        slot.message = '等待火狐多容器标签页就绪…';
        return;
      }
      if (slot.currentUrl && isGoogleAuthUrl(slot.currentUrl)) {
        slot.phase = 'probing';
        slot.message = `🔐 火狐容器 [${slot.ffContainerName || slot.email}] 等待完成 Google 登录…`;
        return;
      }
      if (slot.currentUrl && !isFlowUrl(slot.currentUrl) && !isGoogleAuthUrl(slot.currentUrl) && now() - slot.startedAt > 12_000) {
        const recNav = this.record(slot.accountId);
        await firefoxFlowBridge.navigateTab(slot.ffTabId, toChineseFlowUrl(recNav.lastImageProjectUrl)).catch(() => {});
        return;
      }
    } else {
      if (!slot.pageWsUrl) {
        await this.refreshPages().catch(() => {});
      }
      if (!slot.pageWsUrl) {
        slot.phase = 'probing';
        slot.message = '等待 Chrome 页面就绪…';
        return;
      }
      if (slot.currentUrl && !isFlowUrl(slot.currentUrl) && !isGoogleAuthUrl(slot.currentUrl) && now() - slot.startedAt > 12_000) {
        const recNav = this.record(slot.accountId);
        await navigate(slot.pageWsUrl, toChineseFlowUrl(recNav.lastImageProjectUrl)).catch(() => {});
        return;
      }
    }
    if (!this.onProjectPage(slot)) {
      await this.ensureProject(slot);
      return;
    }

    const uiReady = await this.waitForProjectUiReady(slot, 25_000);
    if (!uiReady) {
      if (!this.onProjectPage(slot)) await this.ensureProject(slot);
      return;
    }

    const rec = this.record(slot.accountId);
    if (slot.currentUrl && extractProjectId(slot.currentUrl)) {
      const normUrl = toChineseFlowUrl(slot.currentUrl);
      if (rec.lastImageProjectUrl !== normUrl) {
        const prevPid = extractProjectId(rec.lastImageProjectUrl);
        const curPid = extractProjectId(normUrl);
        rec.lastImageProjectUrl = normUrl;
        if (prevPid && curPid && prevPid !== curPid) {
          rec.imageProjectUploadedImages = [];
        }
      }
    }

    // 2) 预选本批生图任务（默认每轮领 imageRoundBatchSize=100 条，并按「同参考图尽量归给同一个账号」分包；
    // 若本批所需参考图已全部存在于当前项目内，智能跳过清空直接复用；否则进入项目先清空旧媒体，清空后再实时重领杜绝多号抢同一行）
    const inPageConc = Math.max(1, Math.min(6, Math.floor(Number(s.imagePerAccountConcurrency) || 2)));
    const roundBatchSize = Math.max(1, Math.min(1000, Math.floor(Number(s.imageRoundBatchSize ?? 100) || 100)));
    const remainCap = perAccCap > 0 ? Math.max(0, perAccCap - (slot.assignedTotal + slot.failCount)) : roundBatchSize;
    const targetTabId = pendingForSlot[0].tabId;
    const preSameTab = pendingForSlot.filter((r) => r.tabId === targetTabId);
    const preIdleSlots = [...this.slots.values()].filter(
      (x) => x.kind === 'image' && x.phase !== 'closing' && !(x as any)._closing && !x.chunkRowIds.length,
    ).length;
    const preFairCap = preIdleSlots > 1 ? Math.max(1, Math.ceil(preSameTab.length / preIdleSlots)) : roundBatchSize;
    const preWant = Math.min(roundBatchSize, preFairCap, remainCap, preSameTab.length);
    if (preWant <= 0) {
      slot.phase = 'idle';
      return;
    }
    const preChunk = this.selectImageChunkForSlot(slot, preSameTab, preWant);

    // 2.5) 照搬视频模式「每批前清空项目旧内容（clearBeforeBatch）」：
    // 只要本批任务中有任意参考图已存在于当前项目内（尤其按同图优先唤醒该号时，preChunk 可能溢出带入第 2 组图），
    // 就跳过清空直接复用已有图，避免把自己刚上传的同图删掉又被迫重传！
    const refStemOf = (k: string) => String(k || '').trim().toLowerCase().replace(/\.[^.]+$/, '');
    const imgUploadedList = (Array.isArray(rec.imageProjectUploadedImages) ? rec.imageProjectUploadedImages : [])
      .map((k) => String(k || '').trim().toLowerCase())
      .filter(Boolean);
    const imgUploadedSet = new Set(imgUploadedList);
    const imgUploadedStemSet = new Set(imgUploadedList.map(refStemOf));
    const chunkRefKeys = [...new Set(preChunk.flatMap((r) => this.getRowUploadKeys(r)))];
    const reusableRefKeys = chunkRefKeys.filter((k) => imgUploadedSet.has(k) || imgUploadedStemSet.has(refStemOf(k)));
    const canReuseImgRefs = reusableRefKeys.length > 0;
    if (canReuseImgRefs) {
      this.log(`♻️ ${slot.email} 当前项目已存有本批参考图（${reusableRefKeys.join('、')}），跳过清空项目直接复用！`, 'info');
    } else if (this.settings.clearBeforeBatch) {
      slot.phase = 'probing';
      slot.message = '🧹 正在清空项目里的旧图片/旧媒体…';
      this.emit();
      let clearRemain = 0;
      try {
        const cr = isFf
          ? await clearFlowMediaOnFirefoxTab(firefoxFlowBridge, slot.ffTabId!)
          : await clearFlowMediaOnImagePage(slot.pageWsUrl!);
        clearRemain = cr.after;
        if (cr.before > 0) {
          this.log(
            `🧹 ${slot.email} 生图前已清空项目旧内容（${cr.before} → ${cr.after} 个）${cr.ok ? '' : `，${cr.note || '部分未删掉'}`}`,
            cr.ok ? 'info' : 'warn',
          );
        }
      } catch (e: any) {
        clearRemain = 1;
        this.log(`⚠️ ${slot.email} 清空项目旧内容失败：${e?.message || e}（继续生成）`, 'warn');
      }
      if (!this.slots.has(slot.accountId) || !this.running) return;
      if (clearRemain === 0) {
        rec.imageProjectUploadedImages = [];
        this.save();
      } else if (slot.worked && slot.newProjectTries < 3) {
        // 已跑过上一轮且未能清干净，自动新建干净项目隔离批次
        this.log(`🗂 ${slot.email} 上一批旧媒体未能清空（剩 ${clearRemain} 个），自动新建干净项目继续生图…`, 'warn');
        rec.lastImageProjectUrl = undefined;
        rec.imageProjectUploadedImages = [];
        slot.readyProjectId = undefined;
        this.save();
        await this.ensureProject(slot);
        return;
      }
    }

    // 清空完成后重新实时领取仍处于 pending 的任务，杜绝多窗口同时清空时重复抢走同一行！
    const freshPendingForSlot = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'image');
    if (!freshPendingForSlot.length) {
      slot.phase = 'idle';
      return;
    }
    const finalTabId = freshPendingForSlot[0].tabId;
    const sameTabPending = freshPendingForSlot.filter((r) => r.tabId === finalTabId);
    const idleImageSlots = [...this.slots.values()].filter(
      (x) => x.kind === 'image' && x.phase !== 'closing' && !(x as any)._closing && !x.chunkRowIds.length,
    ).length;
    const fairCap = idleImageSlots > 1 ? Math.max(1, Math.ceil(sameTabPending.length / idleImageSlots)) : roundBatchSize;
    const want = Math.min(roundBatchSize, fairCap, remainCap, sameTabPending.length);
    if (want <= 0) {
      slot.phase = 'idle';
      return;
    }
    const chunk = this.selectImageChunkForSlot(slot, sameTabPending, want);
    const ownerTab = (finalTabId ? this.ensureTaskTabs().find((t) => t.id === finalTabId) : undefined) || this.getActiveTab();
    const outDir = this.getEffectiveOutputDirForTab(ownerTab, true) || this.ensureActiveBatchDir();

    const chunkId = `himg_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkId = chunkId;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkPaths = {};
    slot.chunkEndPaths = {};
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    slot.worked = true;
    slot.assignedTotal += chunk.length;
    slot.phase = 'running';
    slot.lastProgressAt = now();

    const taskItems: FlowImageTaskItem[] = [];
    for (const r of chunk) {
      r.status = 'assigned';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      r.dispatchedPrompt = r.prompt;
      r.dispatchedPromptVersion = r.activePromptVersion || 1;
      const mDir = ownerTab.materialDir || s.materialDir;
      if (this.isRowMissingAssets(r, true) && mDir) {
        findAssets([r], mDir, true);
      }
      const refPaths: string[] = [];
      const compressMode = s.imageUploadCompressMode || 'original';
      const addRef = (p?: string, flipped?: string): string | undefined => {
        const src = flipped && existsSync(flipped) ? flipped : p;
        if (!src || !existsSync(src)) return undefined;
        try {
          const stem = uploadNameFor(src).toLowerCase().replace(/\.[^.]+$/, '');
          const useJpgCopy =
            compressMode === 'always_jpg' ||
            (compressMode === 'auto_on_slow' && (now() < this.slowUploadJpgUntil || this.slowUploadRefStems.has(stem)));
          const copy = makeUploadCopy(src, getFlowPoolDir(), '', {
            compressToJpg: useJpgCopy,
            jpgQuality: 92,
          });
          if (useJpgCopy && /\.jpg$/i.test(copy) && !/\.jpe?g$/i.test(src) && !this.loggedJpgCopyStems.has(stem)) {
            this.loggedJpgCopyStems.add(stem);
            try {
              const origKb = Math.round(statSync(src).size / 1024);
              const jpgKb = Math.round(statSync(copy).size / 1024);
              this.log(
                `🗜 弱网加速副本：${basename(src)} → ${basename(copy)}（${(origKb / 1024).toFixed(2)}MB → ${jpgKb}KB，源图未改动）`,
                'info',
              );
            } catch {}
          }
          refPaths.push(copy);
          return copy;
        } catch {
          refPaths.push(src);
          return src;
        }
      };
      if (r.imagePath) {
        const c1 = addRef(r.imagePath, r.flippedPath);
        if (c1) { slot.chunkPaths[r.id] = c1; r.uploadName = basename(c1); }
      }
      if (r.endImagePath) {
        const c2 = addRef(r.endImagePath, r.endFlippedPath);
        if (c2) { slot.chunkEndPaths[r.id] = c2; r.endUploadName = basename(c2); }
      }
      if (Array.isArray(r.extraImagePaths) && r.extraImagePaths.length) {
        const extraUploads: string[] = [];
        for (const ep of r.extraImagePaths) {
          const ce = addRef(ep);
          if (ce) extraUploads.push(basename(ce));
        }
        r.extraUploadNames = extraUploads;
      }
      r.message = refPaths.length > 0 ? `🖼 排队生图（${refPaths.length} 张参考图 · ${slot.email}）…` : `🖼 排队纯文生图（${slot.email}）…`;
      taskItems.push({
        row: r,
        refUploadPaths: refPaths,
        outputDir: outDir,
        keepOld: r.replaceOld === false,
      });
    }
    this.syncSlotProgress(slot);
    this.save();
    this.emit(true);

    const knownUploaded = new Set<string>();
    for (const rawName of Array.isArray(rec.imageProjectUploadedImages) ? rec.imageProjectUploadedImages : []) {
      const k = String(rawName || '').trim().toLowerCase();
      if (!k) continue;
      knownUploaded.add(k);
      knownUploaded.add(k.replace(/\.[^.]+$/, ''));
    }
    const slotDownloadDir = isFf
      ? (slot.downloadDir || getFlowFirefoxDownloadDir())
      : join(getFlowPoolDir(), 'image_downloads', `acc_${slot.accountId}`);

    const imgGenCfg = {
      model: s.imageModel || 'nano_banana_2_1',
      thinkingLevel: s.imageThinkingLevel || 'low',
      aspectRatio: s.imageAspectRatio || '9:16',
      count: (s.imageCount || 1) as 1 | 2 | 3 | 4,
      downloadRes: s.imageDownloadRes || '2K',
      fallback1k: Boolean(s.imageFallback1k ?? false),
      perAccountConcurrency: inPageConc,
      submitDelaySec: s.imageSubmitDelaySec ?? 20,
      autoFlipOnReject: Boolean(s.autoFlipOnReject),
    };
    const imgGenCbs = {
      accountEmail: slot.email,
      projectUrl: toChineseFlowUrl(slot.currentUrl || rec.lastImageProjectUrl),
      slotDownloadDir,
      knownUploadedNames: knownUploaded,
      initialAbnormalHits: slot.imageAbnormalHits || 0,
      abnormalSwitchThreshold: 20,
      onAbnormalHit: (hits: number) => {
        slot.imageAbnormalHits = hits;
      },
      isAborted: () => !this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || Boolean((slot as any)._closing),
      onLog: (msg: string, level?: 'info' | 'warn' | 'error' | 'success') => this.log(msg, level || 'info'),
      onProgress: (msg: string) => {
        slot.message = msg;
        slot.lastProgressAt = now();
        this.emit();
      },
      onUploadedNames: (names: string[]) => {
        const cur = Array.isArray(rec.imageProjectUploadedImages) ? [...rec.imageProjectUploadedImages] : [];
        for (const n of names) {
          const k = n.toLowerCase();
          if (!cur.includes(k)) cur.push(k);
        }
        rec.imageProjectUploadedImages = cur.slice(-80);
        this.save();
      },
      onRowStarted: (rowId: string, msg: string) => {
        const r = this.rowById(rowId);
        if (r) {
          r.status = 'running';
          r.message = msg;
          slot.lastProgressAt = now();
          this.syncSlotProgress(slot);
          this.emit();
        }
      },
      onRowProgress: (rowId: string, msg: string) => {
        const r = this.rowById(rowId);
        if (r) {
          r.message = msg;
          slot.lastProgressAt = now();
          this.emit();
        }
      },
      onRowSettled: (res: any) => {
        const r = this.rowById(res.rowId);
        slot.lastProgressAt = now();
        if (!r) return;
        if (res.ok && res.savedPaths.length > 0) {
          slot.doneCount++;
          slot.chunkSuccess++;
          this.consecutiveFailures = 0;
          const tk = todayKey();
          if (rec.imageDayKey !== tk) {
            rec.imageDayKey = tk;
            rec.imageDayGenerated = 0;
          }
          rec.imageDayGenerated = (rec.imageDayGenerated || 0) + 1;
          rec.imageTotalGenerated = (rec.imageTotalGenerated || 0) + 1;

          const allImgs = findGeneratedImagePaths(outDir, r.groupName);
          r.status = 'done';
          r.outputPath = res.savedPaths[0];
          r.outputPaths = allImgs.length ? allImgs : res.savedPaths;
          r.forceRegenerate = false;
          r.dispatchedPrompt = undefined;
          r.roundDone = (r.roundDone || 0) + 1;
          r.updatedAt = now();
          r.message = `✅ 已保存 ${res.savedPaths.length} 张（${s.imageDownloadRes || '2K'} · ${isFf ? '🦊' : ''}${slot.email}）`;
          this.log(`✅ ${r.groupName} 生图完成：已保存 ${res.savedPaths.length} 张（${isFf ? '🦊火狐·' : ''}${slot.email} · 今日累计 ${rec.imageDayGenerated} 条）`, 'success');
        } else if (res.notSubmitted) {
          slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
          r.status = 'pending';
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.dispatchedPrompt = undefined;
          r.message = res.error ? `🔄 ${res.error}（正自动换号继续）` : '🔄 正自动换号继续…';
        } else if (res.errorKind === 'upload_policy') {
          slot.failCount++;
          slot.chunkFail++;
          if (s.autoFlipOnReject && r.imagePath && !r.flippedPath) {
            flipImage(r.imagePath, getFlowPoolDir())
              .then((fp) => { if (fp) r.flippedPath = fp; })
              .catch(() => {});
          }
          this.failUploadRow(r, slot.accountId, res.error || '参考图上传被拒');
        } else {
          slot.failCount++;
          slot.chunkFail++;
          this.maybeActivateSlowUploadJpg([r], res.error || '');
          this.failRow(r, res.error || '生图失败', true, slot.accountId);
        }
        this.syncSlotProgress(slot);
        this.save();
        this.emit();
      },
    };

    const batchRes = isFf
      ? await runFlowImageBatchOnFirefoxTab(firefoxFlowBridge, slot.ffTabId!, slot.ffCookieStoreId || 'firefox-default', taskItems, imgGenCfg, imgGenCbs)
      : await runFlowImageBatchOnSlot(slot.pageWsUrl!, taskItems, imgGenCfg, imgGenCbs);

    // 兜底防卡死：若本批仍有尚未结算的 running/assigned 行（例如设置面板或 CDP 提前报错中断），立即无损退回 pending 队列
    for (const r of chunk) {
      if (r.status === 'running' || r.status === 'assigned') {
        slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
        r.status = 'pending';
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.dispatchedPrompt = undefined;
        r.message = batchRes.stopMessage ? `🔄 ${batchRes.stopMessage}（正自动换号重试）` : '🔄 本号中断，已退回队列换号重试';
      }
    }

    // 清理本批状态，准备进入下一轮或换号关闭
    slot.chunkRowIds = [];
    slot.chunkPaths = {};
    slot.chunkEndPaths = {};
    slot.chunkId = undefined;
    slot.phase = 'idle';
    slot.busy = false;
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.save();

    if (!this.slots.has(slot.accountId) || !this.running) return;

    if (batchRes.stopReason === 'abnormal') {
      this.markAbnormal(slot.accountId, 'inc', 0);
      this.log(`🚨 ${slot.email} 生图累计触发 ${slot.imageAbnormalHits || 20} 次异常提醒（已达 20 次上限），本号已生成的图片已全部下载完成，关闭浏览器自动换下一个账号`, 'error');
      await this.closeSlot(slot, 'cooldown', batchRes.stopMessage || `🚨 累计异常 ${slot.imageAbnormalHits || 20} 次`);
      return;
    }
    if (batchRes.stopReason === 'res_locked') {
      rec.imageExhaustedAt = now();
      this.log(`🔒 ${slot.email} 当前账号方案不支持 ${s.imageDownloadRes || '2K'} 且已关闭 1K 兜底，今日生图跳过此号并自动换下一个账号`, 'warn');
      this.save(true);
      await this.closeSlot(slot, 'skipped', batchRes.stopMessage || `不支持 ${s.imageDownloadRes || '2K'}（未开 1K 兜底）`);
      return;
    }
    if (batchRes.stopReason === 'quota_exhausted') {
      rec.imageExhaustedAt = now();
      const todayGen = rec.imageDayKey === todayKey() ? (rec.imageDayGenerated || 0) : slot.doneCount;
      this.log(`🪫 ${slot.email} 今日生图额度已耗尽（实测本次完成 ${slot.doneCount} 条 / 今日共 ${todayGen} 条），冷却并自动换下一个账号`, 'warn');
      this.save(true);
      await this.closeSlot(slot, 'exhausted', `生图额度耗尽（今日共 ${todayGen} 条）`);
      return;
    }
    if (batchRes.stopReason === 'cdp_lost') {
      const stopMsg = batchRes.stopMessage || '生图页面连接中断';
      this.maybeActivateSlowUploadJpg(chunk, stopMsg);
      await this.failAccount(slot, stopMsg);
      return;
    }

    // 本轮顺利结束且未耗尽额度：如果还有待生图且未到上限，tick() 下一次（2秒内）会自动无缝续领下一批！
    const nextPending = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'image');
    if (!nextPending.length || (perAccCap > 0 && slot.assignedTotal + slot.failCount >= perAccCap)) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', nextPending.length ? `已达单号上限 ${perAccCap} 条` : '生图任务已全部完成');
    }
  }

  /** 在「平时原图 · 慢网自动转 JPG」模式下，一旦命中参考图上传超时，自动开启 20 分钟 92% JPG 上传副本提速 */
  private maybeActivateSlowUploadJpg(rows: FlowRow[], reasonMsg: string): void {
    if (this.settings.imageUploadCompressMode !== 'auto_on_slow') return;
    if (!/上传参考图.*超时|持续转圈超时|未就绪/.test(reasonMsg)) return;
    const wasActive = now() < this.slowUploadJpgUntil;
    this.slowUploadJpgUntil = now() + 20 * 60 * 1000;
    for (const r of rows) {
      for (const k of this.getRowUploadKeys(r)) {
        this.slowUploadRefStems.add(k.replace(/\.[^.]+$/, ''));
      }
    }
    if (!wasActive) {
      this.log(
        '🗜 检测到弱网上传超时，已自动为后续大 PNG 切换 92% 高质量 JPG 上传副本提速（20 分钟后自动恢复原图，源图文件不受影响）',
        'warn',
      );
    }
  }

  private collectRowRefPaths(r: FlowRow): string[] {
    const out: string[] = [];
    const add = (p?: string, flipped?: string) => {
      const src = flipped && existsSync(flipped) ? flipped : p;
      if (src && existsSync(src)) out.push(src);
    };
    add(r.imagePath, r.flippedPath);
    add(r.endImagePath, r.endFlippedPath);
    if (Array.isArray(r.extraImagePaths)) {
      for (const ep of r.extraImagePaths) add(ep);
    }
    return out;
  }

  /** GPT 生图 Chrome CDP 执行通道（对标 G生图 v1.1.1） */
  private async advanceGptImageSlot(slot: Slot) {
    if (!this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || (slot as any)._closing) return;
    if (slot.chunkRowIds.length > 0) return;

    const s = this.settings;
    const rec = this.record(slot.accountId);
    const perAccCap = Math.max(0, Math.floor(Number(s.gptMaxPerAccount ?? 0) || 0));
    const remainCap = perAccCap > 0 ? Math.max(0, perAccCap - (slot.assignedTotal + slot.failCount)) : Number.MAX_SAFE_INTEGER;
    const pendingForSlot = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'gpt_image');
    if (!pendingForSlot.length || remainCap <= 0) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', pendingForSlot.length ? `已达单号上限 ${perAccCap} 条` : 'GPT 生图任务已全部完成');
      return;
    }

    if (!slot.pageWsUrl) {
      await this.refreshPages().catch(() => {});
      if (!slot.pageWsUrl) {
        slot.phase = 'probing';
        slot.message = '正在等待 ChatGPT 浏览器页面就绪…';
        return;
      }
    }

    const firstTabId = pendingForSlot[0].tabId;
    const sameTabPending = pendingForSlot.filter((r) => r.tabId === firstTabId);
    const idleSlots = [...this.slots.values()].filter(
      (x) => x.kind === 'gpt_image' && x.phase !== 'closing' && !(x as any)._closing && !x.chunkRowIds.length,
    ).length;
    const batchCap = Math.max(1, Math.min(s.gptPerChat || 15, remainCap));
    const fairCap = idleSlots > 1 ? Math.max(1, Math.ceil(sameTabPending.length / idleSlots)) : batchCap;
    const chunk = sameTabPending.slice(0, Math.min(batchCap, fairCap));
    const ownerTab = (firstTabId ? this.ensureTaskTabs().find((t) => t.id === firstTabId) : undefined) || this.getActiveTab();
    const outDir = this.getEffectiveOutputDirForTab(ownerTab, true) || this.ensureActiveBatchDir();

    slot.chunkId = `hgpt_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    slot.worked = true;
    slot.enteredMainAt = slot.enteredMainAt || now();
    slot.assignedTotal += chunk.length;
    slot.phase = 'running';
    slot.lastProgressAt = now();

    const taskItems: GptImageTaskItem[] = chunk.map((r) => {
      r.status = 'running';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      r.dispatchedPrompt = r.prompt;
      r.dispatchedPromptVersion = r.activePromptVersion || 1;
      const refs = this.collectRowRefPaths(r);
      r.message = refs.length ? `🤖 GPT 排队生图（${refs.length} 张参考图 · ${slot.email}）…` : `🤖 GPT 排队纯文生图（${slot.email}）…`;
      return { row: r, refPaths: refs, outputDir: outDir, keepOld: r.replaceOld === false };
    });
    this.syncSlotProgress(slot);
    this.save();
    this.emit(true);

    const batchRes = await runGptImageBatchOnSlot(
      slot.pageWsUrl,
      taskItems,
      {
        perChat: s.gptPerChat || 15,
        actionPauseSec: s.gptActionPauseSec ?? 2,
        preSendDelaySec: s.gptPreSendDelaySec ?? 5,
        taskIntervalSec: s.gptTaskIntervalSec ?? 5,
        maxMessageChars: s.gptMaxMessageChars ?? 8500,
        nudgeTextOnly: s.gptNudgeTextOnly !== false,
        useLibraryFirst: s.gptUseLibraryFirst !== false,
        collageMode: s.gptCollageMode || 'smart',
        webSearch: Boolean(s.gptWebSearch),
        searchHint: s.gptSearchHint || '',
        aspectRatio: s.gptAspectRatio || 'auto',
        tmpDir: join(getFlowPoolDir(), 'gpt_tmp'),
      },
      {
        accountEmail: slot.email,
        debugPort: slot.port,
        knownLibraryFiles: rec.gptLibraryFiles || [],
        isAborted: () => !this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || Boolean((slot as any)._closing),
        onLog: (msg, level) => this.log(msg, level || 'info'),
        onProgress: (msg) => { slot.message = msg; slot.lastProgressAt = now(); this.emit(); },
        onLibraryUpdated: (files) => { rec.gptLibraryFiles = files.slice(-120); this.save(); },
        onRowStarted: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowProgress: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowSettled: (res) => {
          const r = this.rowById(res.rowId);
          slot.lastProgressAt = now();
          if (!r) return;
          if (res.ok && res.savedPaths.length > 0) {
            slot.doneCount++;
            slot.chunkSuccess++;
            this.consecutiveFailures = 0;
            const tk = todayKey();
            if (rec.gptDayKey !== tk) { rec.gptDayKey = tk; rec.gptDayGenerated = 0; }
            rec.gptDayGenerated = (rec.gptDayGenerated || 0) + 1;
            rec.gptTotalGenerated = (rec.gptTotalGenerated || 0) + 1;
            const allImgs = findGeneratedImagePaths(outDir, r.groupName);
            r.status = 'done';
            r.outputPath = res.savedPaths[0];
            r.outputPaths = allImgs.length ? allImgs : res.savedPaths;
            r.forceRegenerate = false;
            r.dispatchedPrompt = undefined;
            r.roundDone = (r.roundDone || 0) + 1;
            r.updatedAt = now();
            r.message = `✅ GPT 已保存 ${res.savedPaths.length} 张（${slot.email}）`;
            this.log(`✅ [GPT生图] ${r.groupName} 完成：已保存 ${res.savedPaths.length} 张（${slot.email} · 今日 ${rec.gptDayGenerated} 张）`, 'success');
          } else if (res.notSubmitted) {
            slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
            r.status = 'pending';
            r.accountId = undefined;
            r.accountEmail = undefined;
            r.dispatchedPrompt = undefined;
            r.message = res.error ? `🔄 ${res.error}（正自动换号继续）` : '🔄 正自动换号继续…';
          } else if (res.errorKind === 'too_long' || res.errorKind === 'refused') {
            slot.failCount++;
            slot.chunkFail++;
            r.status = 'failed';
            r.message = res.error || 'GPT 拒绝生成';
          } else {
            slot.failCount++;
            slot.chunkFail++;
            this.failRow(r, res.error || 'GPT 生图失败', true, slot.accountId);
          }
          this.syncSlotProgress(slot);
          this.save();
          this.emit();
        },
      },
    );

    for (const r of chunk) {
      if (r.status === 'running' || r.status === 'assigned') {
        slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
        r.status = 'pending';
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.dispatchedPrompt = undefined;
        r.message = batchRes.stopMessage ? `🔄 ${batchRes.stopMessage}（正自动换号）` : '🔄 已退回队列换号重试';
      }
    }
    slot.chunkRowIds = [];
    slot.chunkId = undefined;
    slot.phase = 'idle';
    slot.busy = false;
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.save();

    if (!this.slots.has(slot.accountId) || !this.running) return;
    if (batchRes.stopReason === 'quota_exhausted') {
      rec.gptQuotaResetAt = batchRes.quotaResetAt || (now() + 24 * 3600_000);
      rec.gptQuotaResetHint = batchRes.quotaResetHint || '24 小时后';
      this.save(true);
      this.log(`🪫 ${slot.email} ChatGPT 生图额度用完（预计 ${rec.gptQuotaResetHint} 恢复），切换下一账号`, 'warn');
      await this.closeSlot(slot, 'exhausted', `GPT 额度用完（预计 ${rec.gptQuotaResetHint} 恢复）`);
      return;
    }
    if (batchRes.stopReason === 'upload_limited') {
      rec.gptUploadLimitUntil = now() + 24 * 3600_000;
      this.save(true);
      this.log(`📎 ${slot.email} ChatGPT 今日上传受限（24h 内不再分配带参考图任务，仍可接纯文生图）`, 'warn');
      await this.closeSlot(slot, 'skipped', 'GPT 上传受限（仍可接纯文生图）');
      return;
    }
    if (batchRes.stopReason === 'human_check' || batchRes.stopReason === 'not_logged_in') {
      await this.closeSlot(slot, 'skipped', batchRes.stopMessage || 'ChatGPT 需要登录或人机验证');
      return;
    }
    if (batchRes.stopReason === 'cdp_lost') {
      await this.failAccount(slot, batchRes.stopMessage || 'ChatGPT 页面连接断开');
      return;
    }

    const nextPending = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'gpt_image');
    if (!nextPending.length || (perAccCap > 0 && slot.assignedTotal + slot.failCount >= perAccCap)) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', nextPending.length ? `已达单号上限 ${perAccCap} 条` : 'GPT 生图任务已全部完成');
    }
  }

  /** Dola 生视频 Chrome CDP 执行通道（对标火狐多账户管理 v1.6.9.2） */
  private async advanceDolaVideoSlot(slot: Slot) {
    if (!this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || (slot as any)._closing) return;
    if (slot.chunkRowIds.length > 0) return;

    const s = this.settings;
    const rec = this.record(slot.accountId);
    const perAccCap = Math.max(0, Math.floor(Number(s.dolaMaxPerAccount ?? 0) || 0));
    const remainCap = perAccCap > 0 ? Math.max(0, perAccCap - (slot.assignedTotal + slot.failCount)) : Number.MAX_SAFE_INTEGER;
    const pendingForSlot = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'dola_video');
    if (!pendingForSlot.length || remainCap <= 0) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', pendingForSlot.length ? `已达单号上限 ${perAccCap} 条` : 'Dola 视频任务已全部完成');
      return;
    }

    if (!slot.pageWsUrl) {
      await this.refreshPages().catch(() => {});
      if (!slot.pageWsUrl) {
        slot.phase = 'probing';
        slot.message = '正在等待 Dola 页面就绪…';
        return;
      }
    }

    const firstTabId = pendingForSlot[0].tabId;
    const sameTabPending = pendingForSlot.filter((r) => r.tabId === firstTabId);
    const modelSpec = getDolaModelSpec(s.dolaModel || 'Seedance 2.0 Fast');
    const maxByDaily = Math.max(1, Math.ceil(4 / Math.max(1, modelSpec.costForDuration(s.dolaDuration || 5))));
    const batchCap = Math.max(1, Math.min(maxByDaily, remainCap));
    const chunk = sameTabPending.slice(0, batchCap);
    const ownerTab = (firstTabId ? this.ensureTaskTabs().find((t) => t.id === firstTabId) : undefined) || this.getActiveTab();
    const outDir = this.getEffectiveOutputDirForTab(ownerTab, true) || this.ensureActiveBatchDir();

    slot.chunkId = `hdola_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    slot.worked = true;
    slot.enteredMainAt = slot.enteredMainAt || now();
    slot.assignedTotal += chunk.length;
    slot.phase = 'running';
    slot.lastProgressAt = now();

    const taskItems: DolaVideoTaskItem[] = chunk.map((r) => {
      r.status = 'running';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      r.dispatchedPrompt = r.prompt;
      r.dispatchedPromptVersion = r.activePromptVersion || 1;
      const refs = this.collectRowRefPaths(r);
      r.message = `🎬 Dola 排队生成（${s.dolaModel || 'Seedance 2.0 Fast'} · ${s.dolaDuration || 5}s · ${slot.email}）…`;
      return { row: r, refPaths: refs, outputDir: outDir, keepOld: r.replaceOld === false };
    });
    this.syncSlotProgress(slot);
    this.save();
    this.emit(true);

    const batchRes = await runDolaVideoBatchOnSlot(
      slot.pageWsUrl,
      taskItems,
      {
        model: s.dolaModel || 'Seedance 2.0 Fast',
        durationSec: s.dolaDuration || 5,
        aspectRatio: s.dolaAspectRatio || '9:16',
        submitDelaySec: s.dolaSubmitDelaySec ?? 3,
      },
      {
        accountEmail: slot.email,
        accountId: slot.accountId,
        debugPort: slot.port,
        isAborted: () => !this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || Boolean((slot as any)._closing),
        onLog: (msg, level) => this.log(msg, level || 'info'),
        onProgress: (msg) => { slot.message = msg; slot.lastProgressAt = now(); this.emit(); },
        onPointsUpdated: (pts) => {
          slot.points = pts;
          rec.dolaPoints = pts;
          rec.dolaPointsUpdatedAt = now();
          this.save();
          this.emit();
        },
        onConversationCreated: (rowId, convId) => {
          const r = this.rowById(rowId);
          if (r) {
            r.dolaConversationId = convId;
            r.dolaAccountId = slot.accountId;
            this.save(true);
          }
        },
        onRowStarted: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowProgress: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowSettled: (res) => {
          const r = this.rowById(res.rowId);
          slot.lastProgressAt = now();
          if (!r) return;
          if (res.ok && res.savedPath) {
            slot.doneCount++;
            slot.chunkSuccess++;
            this.consecutiveFailures = 0;
            const tk = todayKey();
            if (rec.dolaDayKey !== tk) { rec.dolaDayKey = tk; rec.dolaDayGenerated = 0; }
            rec.dolaDayGenerated = (rec.dolaDayGenerated || 0) + 1;
            rec.dolaTotalGenerated = (rec.dolaTotalGenerated || 0) + 1;
            r.status = 'done';
            r.outputPath = res.savedPath;
            r.outputPaths = this.getValidRowOutputPaths(r, outDir);
            if (!r.outputPaths.includes(res.savedPath)) r.outputPaths.push(res.savedPath);
            r.dolaConversationId = undefined;
            r.dolaAccountId = undefined;
            r.forceRegenerate = false;
            r.dispatchedPrompt = undefined;
            r.roundDone = (r.roundDone || 0) + 1;
            r.updatedAt = now();
            recordVideoPromptVersion(r, res.savedPath, r.dispatchedPromptVersion || r.activePromptVersion || 1, r.dispatchedPrompt || r.prompt || '');
            r.message = `✅ Dola 成片已保存（${slot.email}）`;
            this.log(`✅ [Dola视频] ${r.groupName} 完成：${basename(res.savedPath)}（${slot.email}）`, 'success');
          } else if (res.notSubmitted) {
            slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
            r.status = 'pending';
            r.dolaConversationId = undefined;
            r.dolaAccountId = undefined;
            r.accountId = undefined;
            r.accountEmail = undefined;
            r.dispatchedPrompt = undefined;
            r.message = res.error ? `🔄 ${res.error}（正自动换号）` : '🔄 正自动换号…';
          } else if (res.errorKind === 'portrait_refusal' || res.errorKind === 'content_refusal') {
            slot.failCount++;
            slot.chunkFail++;
            r.dolaConversationId = undefined;
            r.dolaAccountId = undefined;
            r.status = 'failed';
            r.message = res.error || 'Dola 审核拒绝';
          } else {
            slot.failCount++;
            slot.chunkFail++;
            if (res.errorKind !== 'download') {
              r.dolaConversationId = undefined;
              r.dolaAccountId = undefined;
            }
            this.failRow(r, res.error || 'Dola 视频生成失败', true, slot.accountId);
          }
          this.syncSlotProgress(slot);
          this.save();
          this.emit();
        },
      },
    );

    for (const r of chunk) {
      if (r.status === 'running' || r.status === 'assigned') {
        slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
        r.status = 'pending';
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.dispatchedPrompt = undefined;
        r.message = batchRes.stopMessage ? `🔄 ${batchRes.stopMessage}（正自动换号）` : '🔄 已退回队列换号重试';
      }
    }
    slot.chunkRowIds = [];
    slot.chunkId = undefined;
    slot.phase = 'idle';
    slot.busy = false;
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.save();

    if (!this.slots.has(slot.accountId) || !this.running) return;
    if (batchRes.stopReason === 'quota_exhausted') {
      rec.dolaExhaustedUtcDay = getDolaUtcDayKey();
      rec.dolaPoints = batchRes.points ?? 0;
      rec.dolaPointsUpdatedAt = now();
      this.save(true);
      this.log(`🪫 ${slot.email} Dola 今日积分已用完（UTC 00:00 / 北京 08:00 自动重置），自动换号`, 'warn');
      await this.closeSlot(slot, 'exhausted', 'Dola 今日积分已用完（北京 08:00 重置）');
      return;
    }
    if (batchRes.stopReason === 'captcha_required' || batchRes.stopReason === 'login_expired' || batchRes.stopReason === 'region_restricted' || batchRes.stopReason === 'rate_limited') {
      await this.closeSlot(slot, 'skipped', batchRes.stopMessage || `Dola 停止（${batchRes.stopReason}）`);
      return;
    }
    if (batchRes.stopReason === 'cdp_lost') {
      await this.failAccount(slot, batchRes.stopMessage || 'Dola 页面连接断开');
      return;
    }

    const nextPending = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'dola_video');
    if (!nextPending.length || (perAccCap > 0 && slot.assignedTotal + slot.failCount >= perAccCap)) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', nextPending.length ? `已达单号上限 ${perAccCap} 条` : 'Dola 视频任务已全部完成');
    }
  }

  /** RunningHub (RH) 生视频 Chrome CDP 执行通道（对标火狐多账户管理 v1.6.9.2） */
  private async advanceRhVideoSlot(slot: Slot) {
    if (!this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || (slot as any)._closing) return;
    if (slot.chunkRowIds.length > 0) return;

    const s = this.settings;
    const rec = this.record(slot.accountId);
    const perAccCap = Math.max(0, Math.floor(Number(s.rhMaxPerAccount ?? 0) || 0));
    const remainCap = perAccCap > 0 ? Math.max(0, perAccCap - (slot.assignedTotal + slot.failCount)) : Number.MAX_SAFE_INTEGER;
    const pendingForSlot = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'rh_video');
    if (!pendingForSlot.length || remainCap <= 0) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', pendingForSlot.length ? `已达单号上限 ${perAccCap} 条` : 'RH 视频任务已全部完成');
      return;
    }

    if (!slot.pageWsUrl) {
      await this.refreshPages().catch(() => {});
      if (!slot.pageWsUrl) {
        slot.phase = 'probing';
        slot.message = '正在等待 RunningHub 页面就绪…';
        return;
      }
    }

    const firstTabId = pendingForSlot[0].tabId;
    const sameTabPending = pendingForSlot.filter((r) => r.tabId === firstTabId);
    // RH 免费/普通号远端通常 1~2 并发，串行逐条最稳且支持断点续查
    const batchCap = Math.max(1, Math.min(3, remainCap));
    const chunk = sameTabPending.slice(0, batchCap);
    const ownerTab = (firstTabId ? this.ensureTaskTabs().find((t) => t.id === firstTabId) : undefined) || this.getActiveTab();
    const outDir = this.getEffectiveOutputDirForTab(ownerTab, true) || this.ensureActiveBatchDir();

    slot.chunkId = `hrh_${now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    slot.worked = true;
    slot.enteredMainAt = slot.enteredMainAt || now();
    slot.assignedTotal += chunk.length;
    slot.phase = 'running';
    slot.lastProgressAt = now();

    const taskItems: RhVideoTaskItem[] = chunk.map((r) => {
      r.status = 'running';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      r.dispatchedPrompt = r.prompt;
      r.dispatchedPromptVersion = r.activePromptVersion || 1;
      const refs = this.collectRowRefPaths(r);
      const audioPath = (r.audioPath && existsSync(r.audioPath)) ? r.audioPath : (s.rhDefaultAudioPath || undefined);
      r.message = `⚡ RunningHub 排队生成（${slot.email}）…`;
      return { row: r, refPaths: refs, audioPath, outputDir: outDir, keepOld: r.replaceOld === false };
    });
    this.syncSlotProgress(slot);
    this.save();
    this.emit(true);

    const batchRes = await runRhVideoBatchOnSlot(
      slot.pageWsUrl,
      taskItems,
      {
        module: s.rhModule || 'multi',
        durationSec: s.rhDuration || 10,
        resolutionMp: s.rhResolutionMp || 1.5,
        aspectRatio: s.rhAspectRatio || '9:16',
        plus: Boolean(s.rhPlus),
      },
      {
        accountEmail: slot.email,
        accountId: slot.accountId,
        debugPort: slot.port,
        isAborted: () => !this.running || !this.slots.has(slot.accountId) || slot.phase === 'closing' || Boolean((slot as any)._closing),
        onLog: (msg, level) => this.log(msg, level || 'info'),
        onProgress: (msg) => { slot.message = msg; slot.lastProgressAt = now(); this.emit(); },
        onPointsUpdated: (pts) => {
          slot.points = pts;
          rec.rhPoints = pts;
          rec.rhPointsUpdatedAt = now();
          this.save();
          this.emit();
        },
        onRemoteTaskCreated: (rowId, taskId, webappId) => {
          const r = this.rowById(rowId);
          if (r) {
            r.rhRemoteTaskId = taskId;
            r.rhRemoteAccountId = slot.accountId;
            r.rhRemoteAppId = webappId;
            this.save(true);
          }
        },
        onRowStarted: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowProgress: (rowId, msg) => { const r = this.rowById(rowId); if (r) { r.message = msg; slot.lastProgressAt = now(); this.emit(); } },
        onRowSettled: (res) => {
          const r = this.rowById(res.rowId);
          slot.lastProgressAt = now();
          if (!r) return;
          if (res.ok && res.savedPath) {
            slot.doneCount++;
            slot.chunkSuccess++;
            this.consecutiveFailures = 0;
            const tk = todayKey();
            if (rec.rhDayKey !== tk) { rec.rhDayKey = tk; rec.rhDayGenerated = 0; }
            rec.rhDayGenerated = (rec.rhDayGenerated || 0) + 1;
            rec.rhTotalGenerated = (rec.rhTotalGenerated || 0) + 1;
            r.status = 'done';
            r.outputPath = res.savedPath;
            r.outputPaths = this.getValidRowOutputPaths(r, outDir);
            if (!r.outputPaths.includes(res.savedPath)) r.outputPaths.push(res.savedPath);
            r.rhRemoteTaskId = undefined;
            r.rhRemoteAccountId = undefined;
            r.rhRemoteAppId = undefined;
            r.forceRegenerate = false;
            r.dispatchedPrompt = undefined;
            r.roundDone = (r.roundDone || 0) + 1;
            r.updatedAt = now();
            recordVideoPromptVersion(r, res.savedPath, r.dispatchedPromptVersion || r.activePromptVersion || 1, r.dispatchedPrompt || r.prompt || '');
            r.message = `✅ RH 成片已保存（${slot.email}）`;
            this.log(`✅ [RH视频] ${r.groupName} 完成：${basename(res.savedPath)}（${slot.email}）`, 'success');
          } else if (res.notSubmitted) {
            slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
            r.status = 'pending';
            r.accountId = undefined;
            r.accountEmail = undefined;
            r.dispatchedPrompt = undefined;
            r.message = res.error ? `🔄 ${res.error}（正自动换号）` : '🔄 正自动换号…';
          } else if (res.errorKind === 'policy') {
            slot.failCount++;
            slot.chunkFail++;
            r.rhRemoteTaskId = undefined;
            r.rhRemoteAccountId = undefined;
            r.status = 'failed';
            r.message = res.error || 'RunningHub 审核拦截';
          } else if (res.errorKind === 'download') {
            // 下载失败保留 rhRemoteTaskId，下次重试直接补下载不重复扣分！
            slot.failCount++;
            slot.chunkFail++;
            r.status = 'failed';
            r.message = `${res.error || '下载失败'}（已保留任务 ID，重试不会重复扣积分）`;
          } else {
            slot.failCount++;
            slot.chunkFail++;
            r.rhRemoteTaskId = undefined;
            r.rhRemoteAccountId = undefined;
            this.failRow(r, res.error || 'RunningHub 生成失败', true, slot.accountId);
          }
          this.syncSlotProgress(slot);
          this.save();
          this.emit();
        },
      },
    );

    for (const r of chunk) {
      if (r.status === 'running' || r.status === 'assigned') {
        slot.assignedTotal = Math.max(slot.doneCount + slot.failCount, slot.assignedTotal - 1);
        r.status = 'pending';
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.dispatchedPrompt = undefined;
        r.message = batchRes.stopMessage ? `🔄 ${batchRes.stopMessage}（正自动换号）` : '🔄 已退回队列';
      }
    }
    slot.chunkRowIds = [];
    slot.chunkId = undefined;
    slot.phase = 'idle';
    slot.busy = false;
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.save();

    if (!this.slots.has(slot.accountId) || !this.running) return;
    if (batchRes.stopReason === 'quota_exhausted') {
      rec.rhExhaustedAt = now();
      rec.rhPoints = 0;
      rec.rhPointsUpdatedAt = now();
      this.save(true);
      this.log(`🪫 ${slot.email} RunningHub 积分不足，自动切换下一账号`, 'warn');
      await this.closeSlot(slot, 'exhausted', 'RunningHub 积分不足');
      return;
    }
    if (batchRes.stopReason === 'login_expired' || batchRes.stopReason === 'remote_busy' || batchRes.stopReason === 'plus_required') {
      await this.closeSlot(slot, 'skipped', batchRes.stopMessage || `RunningHub 暂停（${batchRes.stopReason}）`);
      return;
    }
    if (batchRes.stopReason === 'cdp_lost') {
      await this.failAccount(slot, batchRes.stopMessage || 'RunningHub 页面连接断开');
      return;
    }

    const nextPending = this.dispatchable(slot.accountId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === 'rh_video');
    if (!nextPending.length || (perAccCap > 0 && slot.assignedTotal + slot.failCount >= perAccCap)) {
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', nextPending.length ? `已达单号上限 ${perAccCap} 条` : 'RH 视频任务已全部完成');
    }
  }

  private getActiveDispatchKind(onlyTabId?: string): FlowWorkbenchKind {
    if (onlyTabId) {
      const t = this.ensureTaskTabs().find((x) => x.id === onlyTabId);
      if (t) return this.getTabKind(t);
    }
    const runningTabs = this.ensureTaskTabs().filter((t) => t.running && !t.paused);
    if (runningTabs.length > 0) {
      const firstKind = this.getTabKind(runningTabs[0]);
      if (runningTabs.every((t) => this.getTabKind(t) === firstKind)) return firstKind;
    }
    return this.normalizeKind(this.settings.workbenchKind);
  }

  /**
   * 账号冷却与刷新状态判定（按平台独立判定，互不干扰）
   */
  private getAccountCooldownStatus(id: number, forKind?: FlowWorkbenchKind): {
    inCooldown: boolean;
    untilTs: number;
    leftMs: number;
    resetTime?: string;
    refreshedSinceExhausted: boolean;
    message: string;
  } {
    const kind = forKind || this.getActiveDispatchKind();
    // 全局「强制使用」开启时：直接放行今日异常与额度/积分冷却
    if (this.settings.forceUseAccounts === true) {
      return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: false, message: '' };
    }
    const rec = this.record(id);
    const nowTs = now();
    const tk = todayKey(nowTs);
    // 0) Google Flow 异常限制仅拦截 Flow 视频/Flow 生图，不影响 GPT / Dola / RH（若当日已点强制使用则放行）
    const isAbnormalToday =
      this.isFlowKind(kind) &&
      (rec.abnormalCount || 0) > 0 &&
      !rec.abnormalRelieved &&
      rec.abnormalForceBypassDay !== tk &&
      (rec.lastAbnormalDay === tk || (rec.lastAbnormalAt != null && todayKey(rec.lastAbnormalAt) === tk));
    if (isAbnormalToday) {
      const d = new Date(nowTs);
      const tomorrowTs = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
      return {
        inCooldown: true,
        untilTs: tomorrowTs,
        leftMs: Math.max(0, tomorrowTs - nowTs),
        refreshedSinceExhausted: false,
        message: `🚨 今日触发异常限制，当天暂停使用（次日自动复测）`,
      };
    }

    // GPT 生图：按解析出的精确恢复时间戳冷却
    if (kind === 'gpt_image') {
      const resetAt = rec.gptQuotaResetAt || 0;
      if (resetAt > nowTs) {
        const leftMs = resetAt - nowTs;
        const leftH = Math.floor(leftMs / 3600_000);
        const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
        return {
          inCooldown: true,
          untilTs: resetAt,
          leftMs,
          refreshedSinceExhausted: false,
          message: `GPT 生图额度已用完（${rec.gptQuotaResetHint || (leftH > 0 ? `约 ${leftH}小时${leftM}分后恢复` : `约 ${leftM} 分钟后恢复`)}）`,
        };
      }
      if (resetAt > 0) {
        return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: true, message: 'GPT 生图额度已恢复' };
      }
      return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: false, message: '' };
    }

    // Dola 生视频：每日 4 积分按 UTC 00:00（北京时间 08:00）自动重置
    if (kind === 'dola_video') {
      const utcToday = getDolaUtcDayKey(nowTs);
      if (rec.dolaExhaustedUtcDay && rec.dolaExhaustedUtcDay === utcToday) {
        const d = new Date(nowTs);
        const nextUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
        const leftMs = Math.max(0, nextUtcMidnight - nowTs);
        const leftH = Math.floor(leftMs / 3600_000);
        const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
        return {
          inCooldown: true,
          untilTs: nextUtcMidnight,
          leftMs,
          refreshedSinceExhausted: false,
          message: `Dola 今日积分已用完（北京 08:00 重置，约 ${leftH}小时${leftM}分后）`,
        };
      }
      if (rec.dolaExhaustedUtcDay && rec.dolaExhaustedUtcDay !== utcToday) {
        return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: true, message: 'Dola 每日积分已重置' };
      }
      return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: false, message: '' };
    }

    // RunningHub 生视频：按 rhExhaustedAt 冷却（默认跟随 exhaustedCooldownHours）
    if (kind === 'rh_video') {
      const rhExh = rec.rhExhaustedAt || 0;
      const cooldownMs = Math.max(0, this.settings.exhaustedCooldownHours) * 3600_000;
      if (rhExh > 0 && cooldownMs > 0) {
        if (nowTs - rhExh < cooldownMs) {
          const untilTs = rhExh + cooldownMs;
          const leftMs = untilTs - nowTs;
          const leftH = Math.floor(leftMs / 3600_000);
          const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
          return {
            inCooldown: true,
            untilTs,
            leftMs,
            refreshedSinceExhausted: false,
            message: `RH 积分不足，约 ${leftH > 0 ? `${leftH}小时${leftM}分` : `${leftM} 分钟`}后再试`,
          };
        }
        return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: true, message: 'RH 冷却已结束' };
      }
      return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: false, message: '' };
    }

    // Flow 生图模式：不受视频积分耗尽影响，只看该号专属的 imageExhaustedAt 冷却
    if (kind === 'image') {
      const imgExhaustTs = rec.imageExhaustedAt || 0;
      const cooldownMs = Math.max(0, this.settings.exhaustedCooldownHours) * 3600_000;
      if (imgExhaustTs > 0 && cooldownMs > 0) {
        if (nowTs - imgExhaustTs < cooldownMs) {
          const untilTs = imgExhaustTs + cooldownMs;
          const leftMs = untilTs - nowTs;
          const leftH = Math.floor(leftMs / 3600_000);
          const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
          const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后再用` : `约 ${leftM} 分钟后再用`;
          return {
            inCooldown: true,
            untilTs,
            leftMs,
            refreshedSinceExhausted: false,
            message: `生图额度已用完，${timeDesc}`,
          };
        }
        return {
          inCooldown: false,
          untilTs: 0,
          leftMs: 0,
          refreshedSinceExhausted: true,
          message: '生图冷却已结束',
        };
      }
      return { inCooldown: false, untilTs: 0, leftMs: 0, refreshedSinceExhausted: false, message: '' };
    }

    const rt = normalizeResetTime24h(rec.pointsResetTime);
    const baseExhaustTs = rec.exhaustedAt || 0;
    const cost = Math.max(1, this.settings.costPerTask || 12);

    if (rt) {
      const m = rt.match(/^(\d{2}):(\d{2})$/);
      if (m) {
        const h = parseInt(m[1], 10);
        const min = parseInt(m[2], 10);
        const d = new Date(nowTs);
        const todayResetTs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min, 0, 0).getTime();
        const latestResetTs = nowTs >= todayResetTs ? todayResetTs : todayResetTs - 24 * 3600_000;
        const nextResetTs = nowTs >= todayResetTs ? todayResetTs + 24 * 3600_000 : todayResetTs;

        const compareTs = Math.max(baseExhaustTs, rec.lastUsedAt || 0) || rec.lastRunAt || 0;
        if (compareTs > 0 && compareTs < latestResetTs) {
          return {
            inCooldown: false,
            untilTs: 0,
            leftMs: 0,
            resetTime: rt,
            refreshedSinceExhausted: true,
            message: `已于 ${rt} 刷新积分`,
          };
        }

        const isKnownExhausted = baseExhaustTs > 0 || (rec.lastPoints != null && rec.lastPoints < cost);
        if (isKnownExhausted && nextResetTs > nowTs) {
          const leftMs = nextResetTs - nowTs;
          const leftH = Math.floor(leftMs / 3600_000);
          const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
          const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后` : `约 ${leftM} 分钟后`;
          return {
            inCooldown: true,
            untilTs: nextResetTs,
            leftMs,
            resetTime: rt,
            refreshedSinceExhausted: false,
            message: `积分已用完，${rt} 刷新（${timeDesc}）`,
          };
        }

        return {
          inCooldown: false,
          untilTs: 0,
          leftMs: 0,
          resetTime: rt,
          refreshedSinceExhausted: false,
          message: '',
        };
      }
    }

    const cooldownMs = Math.max(0, this.settings.exhaustedCooldownHours) * 3600_000;
    const isKnownExhausted = baseExhaustTs > 0 || (rec.lastPoints != null && rec.lastPoints < cost);
    if (isKnownExhausted && cooldownMs > 0) {
      const startTs = (rec.lastUsedAt && (!baseExhaustTs || rec.lastUsedAt <= baseExhaustTs))
        ? rec.lastUsedAt
        : (baseExhaustTs || rec.lastRunAt || 0);
      if (startTs > 0 && nowTs - startTs < cooldownMs) {
        const untilTs = startTs + cooldownMs;
        const leftMs = untilTs - nowTs;
        const leftH = Math.floor(leftMs / 3600_000);
        const leftM = Math.max(1, Math.ceil((leftMs % 3600_000) / 60_000));
        const timeDesc = leftH > 0 ? `约 ${leftH}小时${leftM}分后再用` : `约 ${leftM} 分钟后再用`;
        return {
          inCooldown: true,
          untilTs,
          leftMs,
          refreshedSinceExhausted: false,
          message: `积分已用完，${timeDesc}`,
        };
      }
    }

    return {
      inCooldown: false,
      untilTs: 0,
      leftMs: 0,
      refreshedSinceExhausted: false,
      message: '',
    };
  }

  /** 运行过程中实时检查冷却中的账号是否已跨过每日更新时间或冷却到期，自动转回 queued */
  private refreshCooldownAccounts() {
    const runningKinds = new Set<FlowWorkbenchKind>();
    for (const tab of this.ensureTaskTabs()) {
      if (tab.running && !tab.paused) runningKinds.add(this.getTabKind(tab));
    }
    if (!runningKinds.size) runningKinds.add(this.getActiveDispatchKind());
    for (const kind of runningKinds) {
      for (const id of this.getAccountIdsForKind(kind)) {
        if (this.accountStates[id]?.state === 'cooldown') {
          const cd = this.getAccountCooldownStatus(id, kind);
          if (!cd.inCooldown) {
            if (cd.refreshedSinceExhausted) {
              if (kind === 'image') this.record(id).imageExhaustedAt = undefined;
              else if (kind === 'gpt_image') { this.record(id).gptQuotaResetAt = undefined; this.record(id).gptQuotaResetHint = undefined; }
              else if (kind === 'dola_video') { this.record(id).dolaExhaustedUtcDay = undefined; this.record(id).dolaPoints = null; }
              else if (kind === 'rh_video') this.record(id).rhExhaustedAt = undefined;
              else this.record(id).exhaustedAt = undefined;
            }
            this.accountStates[id] = { state: 'queued', message: cd.message || undefined };
          } else {
            this.accountStates[id].message = cd.message;
          }
        }
      }
    }
  }

  private hasAccountEnoughPoints(id: number, forKind?: FlowWorkbenchKind): boolean {
    const kind = forKind || this.getActiveDispatchKind();
    const rec = this.record(id);
    if (kind === 'image' || kind === 'gpt_image' || kind === 'dola_video' || kind === 'rh_video') {
      return !this.getAccountCooldownStatus(id, kind).inCooldown;
    }
    const cost = Math.max(1, this.settings.costPerTask || 12);
    if (rec.lastPoints != null) return rec.lastPoints >= cost;
    return !rec.exhaustedAt;
  }

  /**
   * 当本圈排队账号已全部跑完（没有 queued 状态账号能继续接单），
   * 将池内「已完成本轮上限（finished）但未冷却、仍有充足积分」的账号重新放回 queued 继续轮换。
   */
  private recycleFinishedAccountsWithPoints(onlyTabId?: string, forKind?: FlowWorkbenchKind): number {
    const tabObj = onlyTabId ? this.ensureTaskTabs().find((t) => t.id === onlyTabId) : undefined;
    const kind = forKind || (tabObj ? this.getTabKind(tabObj) : this.getActiveDispatchKind());
    const poolIds = this.getAccountIdsForKind(kind);
    const hasQueued = poolIds.some(
      (id) => this.accountStates[id]?.state === 'queued' && !this.slots.has(id) && this.dispatchable(id, onlyTabId).length > 0,
    );
    if (hasQueued) return 0;

    let recycled = 0;
    for (const id of poolIds) {
      if (this.slots.has(id)) continue;
      if (this.accountStates[id]?.state !== 'finished') continue;
      if (this.getAccountCooldownStatus(id, kind).inCooldown) continue;
      if (!this.hasAccountEnoughPoints(id, kind)) continue;
      if (!this.dispatchable(id, onlyTabId).length) continue;
      this.accountStates[id] = { state: 'queued', message: '仍有积分，继续下一轮轮换' };
      recycled++;
    }
    if (recycled > 0) {
      this.log(`♻️ 【${this.getTabKindLabelPrefix(kind)}】当前轮换圈已完成，自动启用 ${recycled} 个可用账号继续下一轮生成`, 'info');
    }
    return recycled;
  }

  /**
   * 整批按轮模式（by_round）：当某运行中标签的当前第 K 轮全部完成且 K < targetRounds 时，自动推进到第 K+1 轮。
   */
  private tryAdvanceMultiRoundTabs(): boolean {
    this.syncToActiveTab();
    const tabs = this.ensureTaskTabs();
    const inFlight = this.getInFlightRowIds();
    let advancedAny = false;

    for (const t of tabs) {
      if (!t.running || t.paused) continue;
      const targetRounds = Math.max(1, t.targetRounds || 1);
      const curRound = Math.max(1, t.currentRound || 1);
      if (t.multiRoundMode === 'by_clip' || curRound >= targetRounds) continue;

      const tabHasInFlight = t.rows.some(
        (r) => inFlight.has(r.id) || r.status === 'running' || r.status === 'assigned',
      );
      if (tabHasInFlight) continue;
      if (this.dispatchable(undefined, t.id).length > 0) continue;

      const nextRound = curRound + 1;
      const targetSet =
        Array.isArray(t.activeTargetRowIds) && t.activeTargetRowIds.length > 0
          ? new Set(t.activeTargetRowIds)
          : null;
      const tabKind = this.getTabKind(t);
      const candidates = t.rows.filter((r) => {
        if (targetSet && !targetSet.has(r.id)) return false;
        if (this.isRowMissingAssets(r, tabKind) || !r.groupName) return false;
        if (!(tabKind === 'rh_video' && (this.settings.rhModule || 'multi') === 'inf') && !r.prompt) return false;
        if (((r.uploadAttempts || 0) >= 5 || (r.uploadTimeoutAttempts || 0) >= 5) && (r.roundDone || 0) === 0) return false;
        return (r.roundDone || 0) < nextRound;
      });

      if (!candidates.length) {
        t.currentRound = targetRounds;
        continue;
      }

      for (const r of candidates) {
        r.status = 'pending';
        r.roundTarget = targetRounds;
        r.forceRegenerate = false;
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadTimeoutAttempts = 0;
        r.failedAccountIds = [];
        r.uploadFailedAccountIds = [];
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.message = `等待第 ${nextRound}/${targetRounds} 轮生成…`;
      }

      const tabKindForRound = this.getTabKind(t);
      const tabPoolIdsForRound = this.getAccountIdsForKind(tabKindForRound);
      this.recycleFinishedAccountsWithPoints(t.id, tabKindForRound);
      const tabQueueAfter = tabPoolIdsForRound.filter(
        (id) => this.accountStates[id]?.state === 'queued' && !this.slots.has(id) && this.dispatchable(id, t.id).length > 0,
      );
      const activeSlotsCanServe = [...this.slots.values()].some(
        (s) => s.phase !== 'closing' && this.dispatchable(s.accountId, t.id).length > 0,
      );

      if (tabQueueAfter.length === 0 && !activeSlotsCanServe) {
        for (const r of candidates) {
          if (r.outputPath && existsSync(r.outputPath)) {
            r.status = 'done';
            r.message = `已完成 ${r.roundDone || 1}/${targetRounds} 遍（池内账号积分不足，未继续第 ${nextRound} 轮）`;
          }
        }
        t.currentRound = targetRounds;
        this.log(`⚠️ 【${t.name}】第 ${curRound}/${targetRounds} 轮已完成，但池内账号已无足够积分继续第 ${nextRound} 轮`, 'warn');
        continue;
      }

      t.currentRound = nextRound;
      this.lastBatchLaunchAt = 0;
      advancedAny = true;
      this.log(`🔁 【${t.name}】第 ${curRound}/${targetRounds} 轮已全部完成，自动开始第 ${nextRound}/${targetRounds} 轮（共 ${candidates.length} 条）`, 'success');
    }

    if (advancedAny) {
      this.save(true);
      this.emit();
    }
    return advancedAny;
  }

  private async maybeLaunch() {
    if (this.launching) return;
    if (!this.running || this.paused || this.alert) return;
    this.launching = true;
    try {
      this.refreshCooldownAccounts();
      this.tryAdvanceMultiRoundTabs();
      // 5 个平台车道各自独立调度并发名额，支持跨平台多标签同时并行；同一时刻同一账号因 slots.has(id) 互斥绝不冲突！
      await this.maybeLaunchForKind('video');
      await this.maybeLaunchForKind('image');
      await this.maybeLaunchForKind('gpt_image');
      await this.maybeLaunchForKind('dola_video');
      await this.maybeLaunchForKind('rh_video');
    } finally {
      this.launching = false;
    }
  }

  private getMaxConcurrentForKind(kind: FlowWorkbenchKind): number {
    const s = this.settings;
    if (kind === 'image') {
      const cap = s.imageBrowserEngine === 'firefox' ? 20 : 10;
      const raw = s.imageMaxConcurrent ?? s.maxConcurrent ?? 4;
      return Math.min(cap, Math.max(1, Math.floor(Number(raw) || 4)));
    }
    return Math.min(10, Math.max(1, Math.floor(Number(s.maxConcurrent) || 4)));
  }

  private getBatchSizeForKind(kind: FlowWorkbenchKind): number {
    const s = this.settings;
    if (kind === 'image') {
      const cap = s.imageBrowserEngine === 'firefox' ? 20 : 10;
      const raw = s.imageBatchSize ?? s.imageMaxConcurrent ?? s.batchSize ?? 4;
      return Math.min(cap, Math.max(1, Math.floor(Number(raw) || 4)));
    }
    return Math.min(10, Math.max(1, Math.floor(Number(s.batchSize) || 4)));
  }

  private async maybeLaunchForKind(laneKind: FlowWorkbenchKind) {
    const s = this.settings;
    const pendingRows = this.dispatchable().filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === laneKind);
    const pendingCount = pendingRows.length;
    if (!pendingCount) return;

    const activeSlots = [...this.slots.values()].filter((x) => x.phase !== 'closing' && (x.kind || 'video') === laneKind);
    const active = activeSlots.length;
    const maxConc = this.getMaxConcurrentForKind(laneKind);
    const capacity = Math.max(0, maxConc - active);
    if (!capacity) return;
    if (activeSlots.some((x) => x.phase === 'launching')) return;

    const dispatchableInLane = (accId: number) =>
      this.dispatchable(accId).filter((r) => this.getTabKind(this.getTabOfRow(r.id)) === laneKind);

    const idleSlots = activeSlots.filter(
      (x) => !x.chunkRowIds.length && dispatchableInLane(x.accountId).length > 0,
    ).length;
    const hasRetryWaitingForNewAccount =
      idleSlots === 0 && pendingRows.some((r) => (r.uploadAttempts || 0) > 0 || (r.uploadTimeoutAttempts || 0) > 0 || (r.attempts || 0) > 0);
    if (
      active > 0 &&
      !hasRetryWaitingForNewAccount &&
      this.lastBatchLaunchAt &&
      now() - this.lastBatchLaunchAt < Math.max(5, s.batchIntervalSec) * 1000
    ) {
      return;
    }

    const needed = Math.max(0, pendingCount - idleSlots);
    const want = Math.min(this.getBatchSizeForKind(laneKind), capacity, needed);
    if (want <= 0) return;

    const hasEnoughPoints = (id: number) =>
      laneKind === 'video' ? this.hasAccountEnoughPoints(id, 'video') : this.hasAccountEnoughPoints(id, laneKind);
    const accountHasImage = (id: number, imgKey: string, rowsOfImg: FlowRow[]) => {
      const rec = this.record(id);
      const projUrl = laneKind === 'image' ? rec.lastImageProjectUrl : rec.lastProjectUrl;
      if (!projUrl) return false;
      const uploaded = laneKind === 'image'
        ? (Array.isArray(rec.imageProjectUploadedImages) ? rec.imageProjectUploadedImages : [])
        : (Array.isArray(rec.projectUploadedImages) ? rec.projectUploadedImages : []);
      if (uploaded.some((k) => String(k || '').trim().toLowerCase() === imgKey)) return true;
      return rowsOfImg.some((r) => r.lastSuccessAccountId === id);
    };

    const lanePool = this.getPoolForKind(laneKind);
    const laneAccountIds = lanePool.accountIds;
    if (!laneAccountIds.length) return;

    let rawQueue = laneAccountIds.filter(
      (id) =>
        this.accountStates[id]?.state === 'queued' &&
        !this.slots.has(id) &&
        !this.getAccountCooldownStatus(id, laneKind).inCooldown &&
        dispatchableInLane(id).length > 0,
    );
    if (!rawQueue.length) {
      this.recycleFinishedAccountsWithPoints(undefined, laneKind);
      rawQueue = laneAccountIds.filter(
        (id) =>
          this.accountStates[id]?.state === 'queued' &&
          !this.slots.has(id) &&
          !this.getAccountCooldownStatus(id, laneKind).inCooldown &&
          dispatchableInLane(id).length > 0,
      );
    }
    const reusableCandidates = laneAccountIds.filter((id) => {
      if (this.slots.has(id)) return false;
      const st = this.accountStates[id]?.state;
      if (st !== 'queued' && st !== 'finished') return false;
      if (this.getAccountCooldownStatus(id, laneKind).inCooldown) return false;
      return hasEnoughPoints(id) && dispatchableInLane(id).length > 0;
    });
    if (!rawQueue.length && !reusableCandidates.length) return;

    let baseQueue = rawQueue;
    const laneLastLaunchedId = lanePool.lastLaunchedAccountId || 0;
    if (laneLastLaunchedId) {
      const lastIdxInAll = laneAccountIds.indexOf(laneLastLaunchedId);
      if (lastIdxInAll >= 0) {
        const afterIds = new Set(laneAccountIds.slice(lastIdxInAll + 1));
        const after = rawQueue.filter((id) => afterIds.has(id));
        const before = rawQueue.filter((id) => !afterIds.has(id));
        baseQueue = [...after, ...before];
      }
    }

    const inUseImageCount = new Map<string, number>();
    for (const actSlot of activeSlots) {
      if (actSlot.preferredImageKey) {
        inUseImageCount.set(actSlot.preferredImageKey, (inUseImageCount.get(actSlot.preferredImageKey) || 0) + 1);
      }
    }

    const imageGroups = new Map<string, FlowRow[]>();
    for (const r of pendingRows) {
      const k = this.getRowImageKey(r);
      const list = imageGroups.get(k);
      if (list) list.push(r);
      else imageGroups.set(k, [r]);
    }

    const targetSlots = Math.max(1, Math.min(pendingCount, idleSlots + want));
    const roundCap = laneKind === 'image'
      ? Math.max(1, Math.min(1000, Math.floor(s.imageRoundBatchSize || 100)))
      : Math.max(1, Math.min(s.maxPerChunk || 4, Math.ceil(pendingCount / targetSlots)));
    const chunkCap = roundCap;
    const imagePacks: Array<{ imgKey: string; tabId?: string; rows: FlowRow[] }> = [];
    for (const [imgKey, rowsOfImg] of imageGroups) {
      const alreadyAssignedBrowsers = inUseImageCount.get(imgKey) || 0;
      const startIdx = alreadyAssignedBrowsers * chunkCap;
      for (let i = startIdx; i < rowsOfImg.length; i += chunkCap) {
        const slice = rowsOfImg.slice(i, i + chunkCap);
        imagePacks.push({ imgKey, tabId: slice[0]?.tabId, rows: slice });
      }
    }
    const effectiveWant = laneKind === 'image' && imagePacks.length > 0 ? Math.min(want, imagePacks.length) : want;

    const preferredQueue: number[] = [];
    const preferredBinding = new Map<number, { imgKey: string; tabId?: string; reused: boolean }>();
    const usedAccountSet = new Set<number>();
    const matchedPackIndices = new Set<number>();

    for (let packIdx = 0; packIdx < imagePacks.length; packIdx++) {
      const pack = imagePacks[packIdx];
      const allowFinishedReuse = pack.rows.length > 0 && pack.rows.every((r) => Boolean(r.forceRegenerate));
      const matchedAcc = reusableCandidates.find(
        (id) =>
          !usedAccountSet.has(id) &&
          (allowFinishedReuse || this.accountStates[id]?.state === 'queued') &&
          hasEnoughPoints(id) &&
          accountHasImage(id, pack.imgKey, pack.rows) &&
          pack.rows.some((r) => !this.isRowBlockedForAccount(r, id)),
      );
      if (matchedAcc != null) {
        matchedPackIndices.add(packIdx);
        usedAccountSet.add(matchedAcc);
        preferredQueue.push(matchedAcc);
        preferredBinding.set(matchedAcc, { imgKey: pack.imgKey, tabId: pack.tabId, reused: true });
      }
    }

    const unbindPacks = imagePacks.filter((_, idx) => !matchedPackIndices.has(idx));
    let packCursor = 0;
    for (const id of baseQueue) {
      if (usedAccountSet.has(id)) continue;
      usedAccountSet.add(id);
      preferredQueue.push(id);
      if (packCursor < unbindPacks.length) {
        const p = unbindPacks[packCursor++];
        preferredBinding.set(id, { imgKey: p.imgKey, tabId: p.tabId, reused: false });
      }
    }

    const tabOrder = new Map(this.ensureTaskTabs().map((tab, index) => [tab.id, index]));
    const queue = preferredQueue.sort((a, b) =>
      (tabOrder.get(preferredBinding.get(a)?.tabId || '') ?? Number.MAX_SAFE_INTEGER) -
      (tabOrder.get(preferredBinding.get(b)?.tabId || '') ?? Number.MAX_SAFE_INTEGER),
    );
    this.lastBatchLaunchAt = now();
    let launched = 0;
    for (const id of queue) {
      if (launched >= effectiveWant || !this.running) break;
      try {
        const binding = preferredBinding.get(id);
        if (await this.launchAccount(id, laneKind)) {
          if (!binding?.reused) {
            lanePool.lastLaunchedAccountId = id;
            if (this.normalizeKind(this.data.settings.workbenchKind) === laneKind) {
              this.lastLaunchedAccountId = id;
              this.data.settings.lastLaunchedAccountId = id;
            }
          }
          const launchedSlot = this.slots.get(id);
          if (launchedSlot) {
            if (binding) {
              launchedSlot.preferredImageKey = binding.imgKey;
              launchedSlot.preferredTabId = binding.tabId;
              if (binding.reused) {
                this.log(`♻️ 优先唤醒存有同图（${binding.imgKey}）的账号 ${launchedSlot.email} 直接复用图片生成！`, 'info');
              }
            }
            const waitingRetry = dispatchableInLane(id).slice(0, Math.max(1, s.maxPerChunk));
            for (const r of waitingRetry) {
              if ((r.uploadAttempts || 0) > 0) {
                r.message = `图片上传失败/被拒（已测 ${r.uploadAttempts}/5 个号，已启动新浏览器 ${launchedSlot.email} 准备第 ${(r.uploadAttempts || 0) + 1}/5 次测试…）`;
              } else if ((r.uploadTimeoutAttempts || 0) > 0) {
                r.message = `⏳ 网络较慢上传超时（已试 ${r.uploadTimeoutAttempts}/5 个号，已启动新浏览器 ${launchedSlot.email} 准备第 ${(r.uploadTimeoutAttempts || 0) + 1}/5 次补传…）`;
              } else if ((r.attempts || 0) > 0) {
                const minRetries = Math.max(3, s.maxRetries || 3);
                r.message = `第 ${r.attempts}/${minRetries} 次重试：已启动新浏览器 ${launchedSlot.email} 准备生成…`;
              }
            }
          }
          this.save();
          this.emit();
          launched++;
        }
      } catch (e: any) {
        this.log(`❌ 启动账号 #${id} 失败：${e?.message || e}`, 'error');
      }
    }
    if (launched) {
      const laneSlotsNow = [...this.slots.values()].filter((x) => x.phase !== 'closing' && (x.kind || 'video') === laneKind).length;
      const laneTag = laneKind === 'image' ? (s.imageBrowserEngine === 'firefox' ? '🦊火狐生图容器' : '🖼Chrome生图') : '🎬视频';
      this.log(`🚀 [${laneTag}] 本批启动 ${launched} 个（本车道运行中 ${laneSlotsNow}/${maxConc}）`);
    }
  }

  private maybeFinish() {
    this.syncToActiveTab();
    this.tryAdvanceMultiRoundTabs();
    const tabs = this.ensureTaskTabs();
    const inFlight = this.getInFlightRowIds();
    let anyTabFinished = false;

    for (const t of tabs) {
      if (!t.running || t.paused) continue;
      const tabHasInFlight = t.rows.some(
        (r) => inFlight.has(r.id) || r.status === 'running' || r.status === 'assigned',
      );
      if (tabHasInFlight) continue;

      const tabKind = this.getTabKind(t);
      const tabPoolIds = this.getAccountIdsForKind(tabKind);
      const tabPending = this.dispatchable(undefined, t.id).length;
      let tabQueue = tabPoolIds.filter(
        (id) => this.accountStates[id]?.state === 'queued' && this.dispatchable(id, t.id).length > 0,
      );
      const activeSlotsCanServeTab = [...this.slots.values()].some(
        (s) => s.phase !== 'closing' && (s.kind || 'video') === tabKind && this.dispatchable(s.accountId, t.id).length > 0,
      );

      if (tabPending > 0 && !tabQueue.length && !activeSlotsCanServeTab) {
        if (this.recycleFinishedAccountsWithPoints(t.id, tabKind) > 0) {
          tabQueue = tabPoolIds.filter(
            (id) => this.accountStates[id]?.state === 'queued' && this.dispatchable(id, t.id).length > 0,
          );
          this.lastBatchLaunchAt = 0;
        }
      }

      if (tabPending > 0 && (tabQueue.length > 0 || activeSlotsCanServeTab)) {
        continue;
      }

      // 该任务标签已全部完成（或无可用账号继续执行该标签）
      t.running = false;
      t.paused = false;
      t.activeTargetRowIds = null;
      anyTabFinished = true;
      const done = t.rows.filter((r) => r.status === 'done' || r.status === 'generated').length;
      const failed = t.rows.filter((r) => r.status === 'failed').length;
      const roundsNote = (t.targetRounds || 1) > 1 ? `（共 ${t.targetRounds} 遍）` : '';
      const msg = tabPending
        ? `【${t.name}】账号已轮换完，还有 ${tabPending} 行未生成（成功 ${done}，失败 ${failed}）`
        : `【${t.name}】全部完成${roundsNote}：成功 ${done} 条，失败 ${failed} 条`;
      this.log(`🎉 ${msg}`, tabPending ? 'warn' : 'success');
      try {
        if (Notification.isSupported()) new Notification({ title: 'Flow 批量', body: msg }).show();
      } catch { }
    }

    this.recomputeGlobalRunFlags();

    if (!this.running && !this.slots.size) {
      if (this.tickTimer) clearInterval(this.tickTimer);
      this.tickTimer = null;
      this.server.stop();
      if (anyTabFinished) this.save(true);
    } else if (anyTabFinished) {
      this.save(true);
    }
  }

  async shutdown() {
    try { await this.stop(true); } catch { }
  }
}

function normalizeResetTime24h(raw: any): string {
  if (!raw) return '';
  const s = String(raw).trim();
  const m = s.match(/(?:(上午|早上|凌晨|中午|下午|晚上|傍晚)\s*)?(\d{1,2}):(\d{2})(?:\s*(AM|PM|a\.m\.|p\.m\.))?/i);
  if (!m) return '';
  const zhPeriod = m[1] || '';
  let h = parseInt(m[2], 10);
  const min = parseInt(m[3], 10);
  const enPeriod = (m[4] || '').toUpperCase().replace(/\./g, '');
  if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return '';
  if (zhPeriod === '下午' || zhPeriod === '晚上' || zhPeriod === '傍晚' || enPeriod === 'PM') {
    if (h < 12) h += 12;
  } else if (zhPeriod === '中午') {
    if (h < 11) h += 12;
  } else if (zhPeriod === '上午' || zhPeriod === '早上' || zhPeriod === '凌晨' || enPeriod === 'AM') {
    if (h === 12) h = 0;
  }
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export const flowPoolManager = new FlowPoolManager();
