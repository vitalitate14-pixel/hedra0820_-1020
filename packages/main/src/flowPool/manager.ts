import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { Notification, shell } from 'electron';
import getPort from 'get-port';
import { IPC } from '@main/IPC';
import { db } from '@main/db/DBServer';
import { getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { getAccountMeta, setAccountMeta } from '@main/helpers/metaStore';
import { closeChromeProcess, emailToPidMap, guessChromeExecutablePath, isPidAlive, launchChromeWithExtensions } from '@main/helpers/chromeOperator';
import { taskManager } from '@main/modules/taskManager';
import { FlowPluginServer, type FlowPluginClient } from './pluginServer';
import { clickNewProjectExpression, dismissFlowOnboardingExpression, evaluate, extractProjectId, isFlowUrl, listPages, navigate, toChineseFlowUrl, type CdpPage } from './cdp';
import { ensureSilentDownloadPrefs, findAssets, findDownloadedByName, flipImage, makeUploadCopy, refreshExistingImages, refreshRowImageMeta, uploadNameFor, getProfileDownloadDir, getProfileDownloadDirs, groupFolderName, hasActiveCrdownload, isGenerated, locateDownloaded, moveToOutput, outputFileName } from './assets';
import { DEFAULT_FLOW_POOL_SETTINGS, getFlowPoolDir, loadFlowPoolState, saveFlowPoolState, type FlowPoolPersisted } from './store';
import type {
  FlowAccountRecord, FlowAccountRunState, FlowAccountStateInfo, FlowLogItem, FlowPoolAlert, FlowPoolSettings, FlowPoolState,
  FlowRow, FlowSlotPhase, FlowSlotView,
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
}

const MAX_LOGS = 400;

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
  if (!port || process.platform === 'win32') return null;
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
  return (await execText('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)])).trim();
}

async function parentPid(pid: number): Promise<number | null> {
  const out = (await execText('/bin/ps', ['-o', 'ppid=', '-p', String(pid)])).trim();
  const n = Number(out);
  return Number.isInteger(n) && n > 1 ? n : null;
}

function singletonPid(userDataDir: string): number | null {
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

function matchPastedRowToExisting(
  p: { imageName?: string; groupName?: string; prompt?: string },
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
      return suiteCandidates[0] || byImg;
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

  constructor() {
    this.data = loadFlowPoolState();
    // 上次异常退出时残留的「已分配/生成中」状态恢复为待生成
    for (const r of this.data.rows) {
      if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
      if (r.status === 'generated' || r.status === 'done') {
        r.forceRegenerate = false;
      }
      if (r.imagePath && existsSync(r.imagePath)) {
        try { r.uploadName = r.flippedPath && existsSync(r.flippedPath) ? basename(r.flippedPath) : uploadNameFor(r.imagePath); } catch { }
      }
    }
    refreshExistingImages(this.data.rows);
    if (this.settings.materialDir && this.data.rows.some((r) => !r.imagePath || !existsSync(r.imagePath))) {
      findAssets(this.data.rows, this.settings.materialDir);
      this.save(true);
    }
    if (this.data.rows.length && this.settings.outputDir) {
      try {
        this.autoOrganizeIfScattered();
      } catch (e) {
        console.warn('[FlowPool] autoOrganizeIfScattered error:', e);
      }
      this.refreshGenerated();
      this.save(true);
    }
    this.server.on('connect', (c: FlowPluginClient) => this.onClient(c));
    this.server.on('update', (c: FlowPluginClient) => this.onClient(c));
    this.server.on('disconnect', (c: FlowPluginClient) => this.onClientGone(c));
    this.server.on('hosted', (c: FlowPluginClient, type: string, msg: any) => this.onHosted(c, type, msg));
    this.server.on('alarm', (c: FlowPluginClient, message: string, msg?: any) => this.onAlarm(c, message, msg));
  }

  // ───────────────────────────── 状态 / 持久化 / 推送

  private get settings(): FlowPoolSettings {
    return this.data.settings;
  }

  private record(id: number): FlowAccountRecord {
    if (!this.data.accountRecords[id]) this.data.accountRecords[id] = {};
    return this.data.accountRecords[id];
  }

  private save(immediate = false) {
    saveFlowPoolState(this.data, immediate);
  }

  private log(text: string, level: FlowLogItem['level'] = 'info') {
    this.logs.push({ ts: now(), level, text });
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    console.log(`[FlowPool] ${text}`);
    this.emit();
  }

  private emit() {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      try { IPC.send('flowPoolStateChange', this.getState()); } catch { }
    }, 600);
  }

  getState(): FlowPoolState {
    const mapped = new Set(this.clientAccount.keys());
    return {
      running: this.running,
      paused: this.paused,
      serverListening: this.server.listening,
      serverError: this.serverError,
      settings: this.settings,
      rows: this.data.rows,
      slots: [...this.slots.values()].map((s): FlowSlotView => ({
        accountId: s.accountId,
        email: s.email,
        phase: s.phase,
        pid: s.pid,
        debugPort: s.port,
        pluginConnected: !!s.clientId,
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
    };
  }

  // ───────────────────────────── 批次保存目录管理（日期 / 批次(开始时间)）

  private getBatchMode(): 'date_batch' | 'flat_date_batch' | 'none' {
    return this.settings.outputBatchMode || 'date_batch';
  }

  /** 根据时间戳生成新的批次相对路径，如 "2026-11-07/第1批_19-25" 或 "2026-11-07_第1批_19-25" */
  private buildNewBatchSubdir(ts = Date.now(), customDateStr?: string, customTimeStr?: string): string {
    const mode = this.getBatchMode();
    const base = (this.settings.outputDir || '').trim();
    if (mode === 'none' || !base) return '';

    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateStr = customDateStr || `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const timeStr = customTimeStr || `${pad(d.getHours())}-${pad(d.getMinutes())}`;

    if (mode === 'date_batch') {
      const dateDir = join(base, dateStr);
      let maxIdx = 0;
      if (existsSync(dateDir)) {
        try {
          for (const ent of readdirSync(dateDir, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const m = ent.name.match(/^第(\d+)批/);
            if (m) maxIdx = Math.max(maxIdx, Number(m[1]) || 0);
          }
        } catch { }
      }
      return `${dateStr}/第${maxIdx + 1}批_${timeStr}`;
    } else {
      let maxIdx = 0;
      if (existsSync(base)) {
        try {
          const prefixRe = new RegExp(`^${dateStr}[_-]第(\\d+)批`);
          for (const ent of readdirSync(base, { withFileTypes: true })) {
            if (!ent.isDirectory()) continue;
            const m = ent.name.match(prefixRe);
            if (m) maxIdx = Math.max(maxIdx, Number(m[1]) || 0);
          }
        } catch { }
      }
      return `${dateStr}_第${maxIdx + 1}批_${timeStr}`;
    }
  }

  /** 获取当前任务批次实际使用的保存目录（ensureBatch=true 时若尚未分配批次目录则按当前开始时间立即创建） */
  getEffectiveOutputDir(ensureBatch = false): string {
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

  /** 手动新建下一个批次文件夹（以当前时间为新批次号） */
  createNewBatchFolder(): { batchSubdir: string; fullPath: string } {
    const base = (this.settings.outputDir || '').trim();
    if (!base) throw new Error('请先选择视频保存文件夹');
    if (this.getBatchMode() === 'none') {
      this.settings.currentBatchSubdir = 'date_batch';
      this.data.settings.outputBatchMode = 'date_batch';
    }
    const sub = this.buildNewBatchSubdir();
    this.settings.currentBatchSubdir = sub;
    const fullPath = sub ? join(base, sub) : base;
    mkdirSync(fullPath, { recursive: true });
    this.save(true);
    this.log(`🆕 已新建任务批次目录：${sub || base}`, 'success');
    this.emit();
    return { batchSubdir: sub, fullPath };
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
    const base = (this.settings.outputDir || '').trim();
    if (!base || this.getBatchMode() === 'none') return base;
    this.autoOrganizeIfScattered();
    if (!this.settings.currentBatchSubdir) {
      this.settings.currentBatchSubdir = this.buildNewBatchSubdir();
      this.save(true);
      this.log(`📂 已按开始时间创建本批任务保存目录：${this.settings.currentBatchSubdir}`, 'success');
    }
    const full = join(base, this.settings.currentBatchSubdir);
    mkdirSync(full, { recursive: true });
    return full;
  }

  // ───────────────────────────── 表格 / 设置操作（供 IPC 调用）

  updateSettings(patch: Partial<FlowPoolSettings>) {
    const prevMaterialDir = this.settings.materialDir;
    const prevOutputDir = this.settings.outputDir;
    const prevBatchMode = this.getBatchMode();
    this.data.settings = { ...DEFAULT_FLOW_POOL_SETTINGS, ...this.settings, ...patch };
    if ((this.data.settings.maxRetries || 0) < 3) {
      this.data.settings.maxRetries = 3;
    }
    if (patch.outputBatchMode && patch.outputBatchMode !== prevBatchMode) {
      this.convertCurrentBatchSubdirForMode(patch.outputBatchMode);
    }
    if (patch.materialDir !== undefined && patch.materialDir !== prevMaterialDir && this.data.rows.length) {
      findAssets(this.data.rows, this.settings.materialDir);
    }
    if (patch.outputDir !== undefined && patch.outputDir !== prevOutputDir && this.data.rows.length) {
      this.settings.currentBatchSubdir = '';
      this.autoOrganizeIfScattered();
      this.refreshGenerated();
    }
    if (this.running && Array.isArray(patch.accountIds)) {
      const nextSet = new Set(this.settings.accountIds);
      for (const id of this.settings.accountIds) {
        if (!this.accountStates[id]) {
          const cd = this.getAccountCooldownStatus(id);
          if (cd.refreshedSinceExhausted) {
            this.record(id).exhaustedAt = undefined;
          }
          if (cd.inCooldown) {
            this.accountStates[id] = { state: 'cooldown', message: cd.message };
          } else {
            this.accountStates[id] = { state: 'queued' };
          }
        }
      }
      for (const idStr of Object.keys(this.accountStates)) {
        const id = Number(idStr);
        if (!nextSet.has(id) && !this.slots.has(id) && (this.accountStates[id]?.state === 'queued' || this.accountStates[id]?.state === 'cooldown')) {
          delete this.accountStates[id];
        }
      }
    }
    this.save();
    this.emit();
    return this.settings;
  }

  /** 粘贴表格：mode=replace 覆盖，append 追加（粘贴后自动全盘查找素材 + 检测已生成） */
  setRows(rows: Array<Pick<FlowRow, 'imageName' | 'groupName' | 'prompt'>>, mode: 'replace' | 'append') {
    if (this.running && mode === 'replace') throw new Error('运行中不能覆盖表格，请先停止');
    if (mode === 'replace' && this.getBatchMode() !== 'none') {
      // 覆盖粘贴新的一批任务时，清空上一批的批次子目录，待点击「开始」时按新批次开始时间创建新文件夹
      this.settings.currentBatchSubdir = '';
    }
    const stamp = now().toString(36);
    const fresh: FlowRow[] = rows.map((r, i) => ({
      id: `${stamp}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      imageName: String(r.imageName || '').trim(),
      groupName: String(r.groupName || '').trim(),
      prompt: String(r.prompt || '').trim(),
      status: 'pending',
      attempts: 0,
    }));
    this.data.rows = mode === 'replace' ? fresh : [...this.data.rows, ...fresh];
    findAssets(fresh, this.settings.materialDir);
    if (mode !== 'replace' || this.getBatchMode() === 'none' || this.settings.currentBatchSubdir) {
      this.refreshGenerated(fresh);
    }
    this.save();
    this.emit();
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
    const res = findAssets(this.data.rows, dir);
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

  private refreshGenerated(rows = this.data.rows, clearForceOnFound = false) {
    let n = 0;
    const dlDirs = [join(homedir(), 'Downloads')];
    const outDir = this.getEffectiveOutputDir(false);
    for (const r of rows) {
      if (r.status === 'assigned' || r.status === 'running') continue;
      // 已标记「重新生成」的行保持待生成，不因为旧视频还在就改回「已生成」（手动点「检测已生成」时除外）
      if (!clearForceOnFound && r.forceRegenerate && r.status === 'pending') continue;
      // 找回：插件已经下载完、但还没移到保存目录的视频（比如中途重启了 Hedra）
      const existingOut =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (outDir ? isGenerated(outDir, r.groupName) : null);
      if (outDir && (!r.forceRegenerate || clearForceOnFound) && !existingOut) {
        const stray = findDownloadedByName(dlDirs, outputFileName(r.groupName));
        if (stray) {
          try {
            const targetDir = this.getEffectiveOutputDir(true);
            moveToOutput(stray, targetDir, r.groupName);
            this.log(`♻️ 找回已下载的视频：${outputFileName(r.groupName)}`, 'success');
          } catch { }
        }
      }
      const p =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (this.getEffectiveOutputDir(false) ? isGenerated(this.getEffectiveOutputDir(false), r.groupName) : null);
      if (p) {
        if (r.status !== 'done') r.status = 'generated';
        if (!(r.outputPath && existsSync(r.outputPath))) r.outputPath = p;
        r.forceRegenerate = false;
        if (/已标记重新生成/.test(r.message || '')) r.message = '';
        n++;
      } else if (r.status === 'generated' || r.status === 'done') {
        // 文件被删掉了 → 重新待生成
        r.status = 'pending';
        r.outputPath = undefined;
        r.reviewStatus = undefined;
      }
    }
    try {
      this.syncRowsReviewStatus();
    } catch { }
    return n;
  }

  checkGenerated() {
    if (!this.settings.outputDir) throw new Error('请先选择视频保存文件夹');
    this.autoOrganizeIfScattered();
    const n = this.refreshGenerated(this.data.rows, true);
    this.save();
    this.log(`📁 检测成片：输出目录里已存在 ${n} 个视频，启动时会自动跳过`);
    return { generated: n };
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
      if (onlyFailed) {
        // 如果某行上一轮已经生成成功（硬盘已有成片），却被误标成了「待重新生成」，点「只重跑失败」时自动恢复为已完成，绝不重复重跑！
        if (r.status === 'pending' && r.forceRegenerate && existingVideo) {
          r.status = 'done';
          r.outputPath = existingVideo;
          r.forceRegenerate = false;
          r.message = '';
          continue;
        }
        if (r.status !== 'failed') continue;
        r.status = 'pending';
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.message = '';
        r.forceRegenerate = false;
        n++;
      } else {
        const hasVideo = r.status === 'done' || r.status === 'generated' || !!existingVideo;
        r.status = 'pending';
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.message = hasVideo ? '已标记重新生成（会覆盖已有视频）' : '';
        r.forceRegenerate = hasVideo;
        n++;
      }
    }
    this.save();
    this.emit();
    return { reset: n };
  }

  /** 取消「待重新生成」标记：若本地已有成片则直接恢复为「已完成」，否则仅清除强制重跑标记 */
  cancelRegenerate(ids: string[] | null) {
    const set = ids && ids.length ? new Set(ids) : null;
    let restored = 0;
    const outDir = this.getEffectiveOutputDir(false);
    for (const r of this.data.rows) {
      if (set && !set.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') continue;
      const isMarkedRegen = !!r.forceRegenerate || /已标记重新生成|待重新生成/.test(r.message || '');
      if (!isMarkedRegen) continue;
      const existingVideo =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (outDir ? isGenerated(outDir, r.groupName) : null);
      r.forceRegenerate = false;
      r.message = '';
      if (existingVideo) {
        r.status = 'done';
        r.outputPath = existingVideo;
      }
      restored++;
    }
    if (restored > 0) {
      this.save();
      this.emit();
    }
    return { restored };
  }

  /**
   * 粘贴问题片段表格 → 自动匹配当前表格中的任务并标记为「⚠️ 片段有问题，待重新生成」
   * （如果粘贴的数据中修改了图片名字或最终描述词，自动同步更新到对应任务，并支持一键直接开始重跑）
   */
  async markProblemRowsFromPaste(
    pastedRows: Array<{ imageName?: string; groupName?: string; prompt?: string }>,
    opts?: { appendUnmatched?: boolean; autoStart?: boolean; fromStart?: boolean },
  ) {
    const usedIds = new Set<string>();
    const matchedIds: string[] = [];
    const addedIds: string[] = [];
    const rowsNeedAssetRefresh: FlowRow[] = [];
    let updatedPromptCount = 0;
    let updatedImageCount = 0;
    let unmatchedCount = 0;
    const stamp = now().toString(36);

    for (let i = 0; i < pastedRows.length; i++) {
      const p = pastedRows[i] || {};
      const matched = matchPastedRowToExisting(p, this.data.rows, usedIds);
      if (matched) {
        usedIds.add(matched.id);
        matchedIds.push(matched.id);

        const nextImg = cleanImageBase(p.imageName || '');
        if (nextImg && /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i.test(nextImg) && nextImg !== matched.imageName) {
          matched.imageName = nextImg;
          matched.imagePath = undefined;
          matched.flippedPath = undefined;
          matched.uploadName = undefined;
          rowsNeedAssetRefresh.push(matched);
          updatedImageCount++;
        }

        const nextGroup = String(p.groupName || '').replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim();
        if (nextGroup && !/^任务_\d+$/.test(nextGroup) && !/\{\{counter\}\}/i.test(nextGroup) && nextGroup !== matched.groupName) {
          matched.groupName = nextGroup;
        }

        const nextPrompt = String(p.prompt || '').trim();
        if (nextPrompt && nextPrompt !== matched.prompt) {
          matched.prompt = nextPrompt;
          updatedPromptCount++;
        }

        if (matched.status !== 'assigned' && matched.status !== 'running') {
          matched.status = 'pending';
          matched.forceRegenerate = true;
          matched.attempts = 0;
          matched.uploadAttempts = 0;
          matched.uploadFailedAccountIds = [];
          matched.failedAccountIds = [];
          matched.accountId = undefined;
          matched.accountEmail = undefined;
          const changeTags = [
            updatedPromptCount ? '已更新描述词' : '',
            updatedImageCount ? '已更新图片' : '',
          ].filter(Boolean);
          matched.message = `⚠️ 片段有问题，待重新生成（会覆盖已有视频${changeTags.length ? ` · ${changeTags.join('/')}` : ''}）`;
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
    this.save();
    this.emit();

    this.log(
      `⚠️ 问题片段匹配完成：共匹配 ${matchedIds.length} 条任务标记为「待重新生成」` +
        (updatedPromptCount ? `（更新描述词 ${updatedPromptCount} 条）` : '') +
        (updatedImageCount ? `（更新图片 ${updatedImageCount} 条）` : '') +
        (addedIds.length ? `，新增 ${addedIds.length} 条` : '') +
        (unmatchedCount && !addedIds.length ? `，未匹配 ${unmatchedCount} 条` : ''),
      matchedIds.length || addedIds.length ? 'warn' : 'info',
    );

    if (opts?.autoStart && allTargetIds.length > 0) {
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
  visualReviewScan(customDir?: string, onlyCurrentTasks = true) {
    try {
      this.autoOrganizeIfScattered();
    } catch { }
    const rawCustom = String(customDir || '').trim();
    const effectiveBatchDir = this.getEffectiveOutputDir(false);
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

    const VIDEO_RE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i;
    const EXCLUDED_DIRS = new Set([
      '_旧视频回收站',
      '_auto_edit',
      'backup_clips',
      '已排除素材',
      '已废除素材',
      '不合格',
    ]);

    const normSuite = (s: string) =>
      String(s || '')
        .trim()
        .toLowerCase();

    const activeSuiteFolders = new Set<string>();
    const activeNormSuites = new Set<string>();
    const activeSegKeys = new Set<string>();
    for (const r of this.data.rows) {
      const folder = groupFolderName(r.groupName);
      if (folder) {
        activeSuiteFolders.add(folder);
        activeNormSuites.add(normSuite(folder));
      }
      if (r.outputPath) {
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
    };

    const allFiles: ScannedItem[] = [];

    const walk = (dir: string, depth: number) => {
      if (depth > 5) return;
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.')) continue;
        if (ent.isDirectory()) {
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
            const matchesCurrentTask =
              rootIsSingleSuite ||
              activeSuiteFolders.has(suiteName) ||
              activeNormSuites.has(normSuite(suiteName)) ||
              activeNormSuites.has(normSuite(groupFolderName(ent.name))) ||
              Boolean(segKey && activeSegKeys.has(segKey));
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

    const matchedTaskFiles = allFiles.filter((f) => f.matchesCurrentTask);
    // 默认仅展示本次任务对应的文件夹素材；但如果当前任务表还没生成任何视频（matchedTaskFiles 为空），则自动展示该目录下的现有素材，避免打开一片空白看不到任何视频画面
    const files =
      onlyCurrentTasks && matchedTaskFiles.length > 0 ? matchedTaskFiles : allFiles;
    const filteredToCurrentTasks = onlyCurrentTasks && matchedTaskFiles.length > 0;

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

    let candidates = scanReviewCandidates(rootDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!candidates.length) {
      try {
        for (const sub of readdirSync(rootDir, { withFileTypes: true })) {
          if (sub.isDirectory() && !sub.name.startsWith('.')) {
            candidates.push(...scanReviewCandidates(join(rootDir, sub.name)));
          }
        }
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      } catch { }
    }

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

    if (this.syncRowsReviewStatus(mergedStatuses)) {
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
    const rootDir = String(
      customRootDir || this.getEffectiveOutputDir(false) || this.settings.outputDir || '',
    ).trim();
    if (!rootDir || !existsSync(rootDir)) {
      return { rootDir, latestBatchName: '', statuses: {} };
    }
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
    let candidates = scanReviewCandidates(rootDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (!candidates.length) {
      try {
        for (const sub of readdirSync(rootDir, { withFileTypes: true })) {
          if (sub.isDirectory() && !sub.name.startsWith('.')) {
            candidates.push(...scanReviewCandidates(join(rootDir, sub.name)));
          }
        }
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      } catch { }
    }
    const statuses: Record<string, 'pass' | 'usable' | 'reject'> = {};
    let latestBatchName = '';
    for (const cand of [...candidates].reverse()) {
      try {
        const session = JSON.parse(readFileSync(cand.reviewPath, 'utf-8'));
        if (session && typeof session === 'object') {
          if (session.statuses && typeof session.statuses === 'object') {
            for (const [k, v] of Object.entries(session.statuses)) {
              if (v === 'pass' || v === 'usable' || v === 'reject') {
                statuses[k] = v;
              }
            }
          }
          if (session.batchName) latestBatchName = String(session.batchName);
          else latestBatchName = cand.batchName;
        }
      } catch { }
    }
    return { rootDir, latestBatchName, statuses };
  }

  /** 将审核批次中的 statuses 同步回写到任务表每一行的 row.reviewStatus（多候选优先级：pass > usable > reject） */
  private syncRowsReviewStatus(
    overrideStatuses?: Record<string, 'pass' | 'usable' | 'reject'>,
    customRootDir?: string,
  ): boolean {
    const statuses = overrideStatuses ?? this.loadMergedReviewStatuses(customRootDir).statuses;
    const rank = { pass: 3, usable: 2, reject: 1 } as const;
    const bySuiteSeg = new Map<string, 'pass' | 'usable' | 'reject'>();
    const bySeg = new Map<string, 'pass' | 'usable' | 'reject'>();

    for (const [filePath, st] of Object.entries(statuses)) {
      if (st !== 'pass' && st !== 'usable' && st !== 'reject') continue;
      const ssk = normalizeSuiteSegmentKey(filePath);
      if (ssk) {
        const prev = bySuiteSeg.get(ssk);
        if (!prev || rank[st] > rank[prev]) bySuiteSeg.set(ssk, st);
      }
      const sk = normalizeSegmentKey(filePath);
      if (sk) {
        const prev = bySeg.get(sk);
        if (!prev || rank[st] > rank[prev]) bySeg.set(sk, st);
      }
    }

    let changed = false;
    for (const r of this.data.rows) {
      const hasVideo = !!(r.outputPath || r.status === 'done' || r.status === 'generated');
      if (!hasVideo) {
        if (r.reviewStatus !== undefined) {
          r.reviewStatus = undefined;
          changed = true;
        }
        continue;
      }
      const direct = r.outputPath ? statuses[r.outputPath] : undefined;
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

  /** 在主任务表格中直接设置指定任务行的审核状态（pass/usable/reject/清除），并实时双向同步写入 review.json */
  setRowReviewStatus(rowIds: string[], status?: 'pass' | 'usable' | 'reject') {
    const idSet = new Set(rowIds.filter(Boolean));
    if (!idSet.size) return { updated: 0 };
    const { rootDir, latestBatchName, statuses } = this.loadMergedReviewStatuses();
    let updated = 0;

    for (const r of this.data.rows) {
      if (!idSet.has(r.id)) continue;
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
    const rootDir = String(payload?.rootDir || this.getEffectiveOutputDir(false) || this.settings.outputDir || '').trim();
    if (!rootDir || !existsSync(rootDir)) {
      throw new Error('保存目录不存在');
    }
    const rawBatch = String(payload?.batchName || '').trim();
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
    if (!hasStatus && !existsSync(reviewPath)) {
      if (this.syncRowsReviewStatus(cleanStatuses, rootDir)) {
        this.save();
        this.emit();
      }
      return { reviewPath, batchName: safeBatch, skipped: true };
    }
    mkdirSync(reviewDir, { recursive: true });
    const session = {
      root: rootDir,
      batchName: safeBatch,
      updatedAt: new Date().toISOString(),
      statuses: cleanStatuses,
    };
    writeFileSync(reviewPath, JSON.stringify(session, null, 2), 'utf-8');
    if (this.syncRowsReviewStatus(cleanStatuses, rootDir)) {
      this.save();
    }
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
        dst = join(targetDir, `${base}_${i}${ext}`);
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

    for (const [filePath, st] of Object.entries({ ...nextStatuses })) {
      if (!existsSync(filePath)) continue;
      if (payload.mode === 'selected') {
        if (st !== 'pass' && st !== 'usable') continue;
        const rel = relative(rootDir, filePath).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        if (parts.includes('已选素材')) continue;
        const targetDir =
          payload.preserveHierarchy !== false && parts.length > 1
            ? join(rootDir, parts[0], '已选素材', ...parts.slice(1, -1))
            : join(rootDir, '已选素材');
        const dst = safeMove(filePath, targetDir);
        if (dst !== filePath) {
          delete nextStatuses[filePath];
          nextStatuses[dst] = st;
          movedPairs.push({ from: filePath, to: dst });
          movedCount++;
        }
      } else if (payload.mode === 'reject') {
        if (st !== 'reject') continue;
        const rel = relative(rootDir, filePath).replace(/\\/g, '/');
        const parts = rel.split('/').filter(Boolean);
        if (parts.includes('不合格')) continue;
        const targetDir =
          payload.preserveHierarchy !== false && parts.length > 1
            ? join(rootDir, safeBatch, '不合格', ...parts.slice(0, -1))
            : join(rootDir, safeBatch, '不合格');
        const dst = safeMove(filePath, targetDir);
        if (dst !== filePath) {
          delete nextStatuses[filePath];
          nextStatuses[dst] = st;
          movedPairs.push({ from: filePath, to: dst });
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
          } else {
            const alt = isGenerated(rootDir, r.groupName);
            r.outputPath = alt || undefined;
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
   * 内置「素材快速审核」：在审核面板内直接修改某个片段任务的描述词/图片名，并可选标记重跑或立即重跑
   */
  async updateRowFromReview(payload: {
    rowId: string;
    prompt?: string;
    imageName?: string;
    imagePath?: string;
    groupName?: string;
    sourceRowId?: string;
    sourcePrompt?: string;
    markRegen?: boolean;
    autoStart?: boolean;
    fromStart?: boolean;
  }) {
    const row = this.rowById(payload.rowId);
    if (!row) throw new Error('未找到对应的任务行');

    if (payload.sourceRowId && payload.sourcePrompt !== undefined) {
      const srcRow = this.rowById(payload.sourceRowId);
      const nextSrcPrompt = String(payload.sourcePrompt).trim();
      if (srcRow && nextSrcPrompt && nextSrcPrompt !== srcRow.prompt) {
        srcRow.prompt = nextSrcPrompt;
      }
    }

    const prevImgDir = row.imagePath ? dirname(row.imagePath) : '';
    let changedImg = false;
    const directPath = String(payload.imagePath || '').trim();
    if (directPath && existsSync(directPath)) {
      row.imagePath = directPath;
      row.imageName = basename(directPath);
      row.flippedPath = undefined;
      refreshRowImageMeta(row, true);
      row.updatedAt = Date.now();
    } else if (payload.imageName !== undefined) {
      const nextImg = cleanImageBase(payload.imageName);
      if (nextImg && nextImg !== row.imageName) {
        row.imageName = nextImg;
        row.imagePath = undefined;
        row.flippedPath = undefined;
        row.uploadName = undefined;
        changedImg = true;
      }
    }
    if (payload.groupName !== undefined) {
      const nextGroup = String(payload.groupName).replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').trim();
      if (nextGroup && nextGroup !== row.groupName) {
        row.groupName = nextGroup;
      }
    }
    if (payload.prompt !== undefined) {
      const nextPrompt = String(payload.prompt).trim();
      if (nextPrompt && nextPrompt !== row.prompt) {
        row.prompt = nextPrompt;
      }
    }
    if (changedImg) {
      const siblingCandidate = prevImgDir ? join(prevImgDir, row.imageName) : '';
      if (siblingCandidate && existsSync(siblingCandidate)) {
        row.imagePath = siblingCandidate;
        refreshRowImageMeta(row, true);
        row.updatedAt = Date.now();
      } else if (this.settings.materialDir || prevImgDir) {
        findAssets([row], this.settings.materialDir || prevImgDir);
      }
    }

    if ((payload.markRegen || payload.autoStart) && row.status !== 'assigned' && row.status !== 'running') {
      row.status = 'pending';
      row.forceRegenerate = true;
      row.attempts = 0;
      row.uploadAttempts = 0;
      row.uploadFailedAccountIds = [];
      row.failedAccountIds = [];
      row.accountId = undefined;
      row.accountEmail = undefined;
      row.message = '⚠️ 审核修改描述词/标记重跑，待重新生成（会覆盖已有视频）';
    }

    this.save();
    this.emit();

    if (payload.autoStart) {
      await this.startSelected([row.id], 'regenerate', payload.fromStart);
    }

    return { ok: true, row };
  }

  /** 直接为指定行更换图片文件，并自动将「图片名字」同步更新为新图片的文件名 */
  setRowImage(rowId: string, imagePath: string) {
    const row = this.rowById(rowId);
    if (!row) throw new Error('未找到对应的任务行');
    const cleanPath = String(imagePath || '').trim();
    if (!cleanPath || !existsSync(cleanPath)) throw new Error('所选图片文件不存在');
    row.imagePath = cleanPath;
    row.imageName = basename(cleanPath);
    row.flippedPath = undefined;
    refreshRowImageMeta(row, true);
    row.updatedAt = Date.now();
    this.save();
    this.emit();
    this.log(`🖼 已更换任务「${row.groupName}」的图片为：${row.imageName}`, 'success');
    return { imagePath: row.imagePath, imageName: row.imageName, uploadName: row.uploadName };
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

    this.save();
    this.emit();
    this.log(`✂️ 已拆分新增任务：「${newRow.groupName}」（图片：${newRow.imageName || '待选'}）`, 'success');

    if (payload.autoStart) {
      await this.startSelected([newRow.id], 'supplement', payload.fromStart);
    }

    return { ok: true, newRow, sourceRow: srcRow };
  }

  /** 手动切换指定行的图片水平翻转（flip=true 水平翻转，flip=false 恢复原图），可选 rerun 同时标记重新生成 */
  async flipRows(ids: string[], flip = true, rerun = false) {
    const set = new Set(ids);
    let count = 0;
    for (const r of this.data.rows) {
      if (!set.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') continue;
      if (!r.imagePath || !existsSync(r.imagePath)) continue;
      if (flip) {
        const flipped = await flipImage(r.imagePath, getFlowPoolDir());
        r.flippedPath = flipped;
        r.uploadName = basename(flipped);
        if (rerun) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = '已手动水平翻转，待重新生成';
        }
        count++;
      } else {
        r.flippedPath = undefined;
        try { r.uploadName = uploadNameFor(r.imagePath); } catch { r.uploadName = undefined; }
        if (rerun) {
          r.status = 'pending';
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.accountId = undefined;
          r.accountEmail = undefined;
          r.message = '已恢复原图，待重新生成';
        }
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

    let count = 0;
    for (const r of this.data.rows) {
      if (!targetSet.has(r.id)) continue;
      if (r.status === 'assigned' || r.status === 'running') {
        count++;
        continue;
      }
      const existingVideo =
        (r.outputPath && existsSync(r.outputPath))
          ? r.outputPath
          : (activeOutDir ? isGenerated(activeOutDir, r.groupName) : null);

      if (mode === 'supplement') {
        // 补生成：只要已经有成片（且当前不是失败态），就恢复/保持为已完成，绝不重跑已成功的视频
        if (existingVideo && r.status !== 'failed') {
          if (r.status !== 'done') r.status = 'generated';
          r.outputPath = existingVideo;
          r.forceRegenerate = false;
          r.message = '';
          continue;
        }
        const wasFailed = r.status === 'failed';
        r.status = 'pending';
        r.forceRegenerate = false;
        if (wasFailed) {
          r.attempts = 0;
          r.uploadAttempts = 0;
          r.uploadFailedAccountIds = [];
          r.failedAccountIds = [];
          r.message = '';
        } else if (r.message === '已手动停止' || /已标记重新生成/.test(r.message || '')) {
          r.message = '';
        }
        r.accountId = undefined;
        r.accountEmail = undefined;
        count++;
      } else {
        // 重新生成选中的任务：选中的全部重跑（已有成片的标记 forceRegenerate 覆盖）
        const hasVideo = r.status === 'done' || r.status === 'generated' || !!existingVideo;
        r.status = 'pending';
        r.forceRegenerate = hasVideo;
        r.attempts = 0;
        r.uploadAttempts = 0;
        r.uploadFailedAccountIds = [];
        r.failedAccountIds = [];
        r.accountId = undefined;
        r.accountEmail = undefined;
        r.message = hasVideo ? '已标记重新生成（会覆盖已有视频）' : '';
        count++;
      }
    }

    if (this.running && this.activeTargetRowIds) {
      for (const id of cleanIds) this.activeTargetRowIds.add(id);
    } else {
      this.activeTargetRowIds = targetSet;
    }
    this.save();
    this.emit();

    if (count === 0) {
      throw new Error(mode === 'supplement' ? '选中的任务已全部生成完成，没有需要补生成的任务' : '选中的任务中没有可重新生成的行');
    }

    if (this.running) {
      if (this.paused) this.resume();
      this.log(
        `🚀 ${mode === 'supplement' ? '补生成选中任务' : '重新生成选中任务'}：已加入本次执行队列（当前待执行 ${this.dispatchable().length} 条）`,
        'success',
      );
      this.tick();
      return { ok: true, count: this.dispatchable().length };
    }

    await this.start(fromStart, cleanIds);
    return { ok: true, count: this.dispatchable().length };
  }

  async start(fromStart?: boolean, targetRowIds?: string[] | null) {
    if (this.running) return { ok: true };
    const s = this.settings;
    if (!this.data.rows.length) throw new Error('表格是空的，请先粘贴任务');
    if (!s.outputDir) throw new Error('请先选择视频保存文件夹');
    if (!s.accountIds.length) throw new Error('请先勾选参与轮换的账号');
    const settings = await db.Settings.getSettings().catch(() => null as any);
    const chrome = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
    if (!chrome) throw new Error('没有找到 Chrome，请在「设置」里配置浏览器路径');

    this.activeTargetRowIds = Array.isArray(targetRowIds) && targetRowIds.length > 0 ? new Set(targetRowIds) : null;
    const activeOutDir = this.ensureActiveBatchDir();

    refreshExistingImages(this.data.rows);
    const missingRows = this.data.rows.filter((r) => !r.imagePath || !existsSync(r.imagePath));
    if (missingRows.length && s.materialDir) findAssets(missingRows, s.materialDir);
    for (const r of this.data.rows) if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
    this.refreshGenerated();
    for (const r of this.data.rows) {
      if (r.status === 'assigned' || r.status === 'running') r.status = 'pending';
      if (r.status === 'generated' || r.status === 'done') {
        r.forceRegenerate = false;
      }
      if (!r.forceRegenerate) {
        const p =
          (r.outputPath && existsSync(r.outputPath))
            ? r.outputPath
            : isGenerated(activeOutDir, r.groupName);
        if (p && r.status !== 'done') {
          r.status = 'generated';
          r.outputPath = p;
        }
      }
    }
    const ready = this.dispatchable().length;
    if (!ready) throw new Error('选中的任务中没有可生成的行（都已生成 / 失败 / 未找到素材）');

    const res = await this.server.start();
    if (!res.ok) {
      this.serverError = res.error;
      this.emit();
      throw new Error(res.error);
    }
    this.serverError = undefined;

    const resetToStart = fromStart !== undefined ? fromStart : s.startOrderMode === 'from_start';
    if (resetToStart) {
      this.lastLaunchedAccountId = 0;
      this.data.settings.lastLaunchedAccountId = 0;
    } else {
      this.lastLaunchedAccountId = this.data.settings.lastLaunchedAccountId || this.lastLaunchedAccountId || 0;
    }

    this.accountStates = {};
    for (const id of s.accountIds) {
      const cd = this.getAccountCooldownStatus(id);
      if (cd.refreshedSinceExhausted) {
        this.record(id).exhaustedAt = undefined;
      }
      if (cd.inCooldown) {
        this.accountStates[id] = { state: 'cooldown', message: cd.message };
      } else {
        this.accountStates[id] = { state: 'queued' };
      }
    }
    this.consecutiveFailures = 0;
    this.alert = null;
    this.paused = false;
    this.running = true;
    this.lastBatchLaunchAt = 0;
    this.save(true);
    const missing = this.data.rows.filter((r) => r.status === 'pending' && !r.imagePath).length;
    const modeLabel = resetToStart || !this.lastLaunchedAccountId ? '从第 1 个账号开始' : '接着上次选号进度继续';
    this.log(`🚀 开始（${modeLabel}）：${ready} 行待生成${missing ? `（另有 ${missing} 行没找到素材，会跳过）` : ''}，${s.accountIds.length} 个账号参与轮换，单批启动 ${s.batchSize} 个、同时最多 ${s.maxConcurrent} 个浏览器`, 'success');
    if (!this.tickTimer) this.tickTimer = setInterval(() => this.tick(), 2000);
    this.tick();
    return { ok: true };
  }

  pause() {
    if (!this.running) return;
    this.paused = true;
    this.log('⏸ 已暂停：不再启动新浏览器、不再分配新任务（正在生成的会继续完成）', 'warn');
  }

  resume() {
    if (!this.running) return;
    this.paused = false;
    this.alert = null;
    this.consecutiveFailures = 0;
    this.log('▶️ 已继续运行', 'success');
  }

  ackAlert() {
    this.alert = null;
    this.emit();
  }

  async stop() {
    if (!this.running && !this.slots.size) {
      this.server.stop();
      this.emit();
      return;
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
        const prevLen = this.data.settings.accountIds.length;
        this.data.settings.accountIds = this.data.settings.accountIds.filter((id) => id !== accountId);
        unchecked = this.data.settings.accountIds.length < prevLen;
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
    }
    this.save();
    this.emit();
  }

  clearCooldown(accountId: number | number[]) {
    const ids = Array.isArray(accountId) ? accountId : [accountId];
    for (const id of ids) {
      const numId = Number(id);
      const rec = this.record(numId);
      rec.exhaustedAt = undefined;
      const cd = this.getAccountCooldownStatus(numId);
      if (this.accountStates[numId]?.state === 'cooldown' || this.accountStates[numId]?.state === 'exhausted') {
        this.accountStates[numId] = cd.inCooldown
          ? { state: 'cooldown', message: cd.message }
          : { state: 'queued' };
      }
    }
    this.save();
    this.emit();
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
        updated++;
      }
      this.syncAbnormalMetaTag(numId, rec, metaMap[numId]?.tags);
    }
    this.save();
    this.emit();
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
    const poolIds = this.settings.accountIds || [];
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

  private dispatchable(forAccountId?: number) {
    const inFlight = this.getInFlightRowIds();
    return this.data.rows.filter((r) => {
      if (r.status !== 'pending' || !r.imagePath || !r.prompt || !r.groupName) return false;
      if (this.activeTargetRowIds && !this.activeTargetRowIds.has(r.id)) return false;
      if (inFlight.has(r.id)) return false;
      if (forAccountId != null && this.isRowBlockedForAccount(r, forAccountId)) return false;
      return true;
    });
  }

  private rowById(id: string) {
    return this.data.rows.find((r) => r.id === id);
  }

  /** 生成失败：记录失败账号并换其他账号重新生成，最低重试 3 次才标记为 failed */
  private failRow(row: FlowRow, reason: string, countAttempt = true, failedAccountId?: number) {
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

  private syncSlotProgress(slot: Slot) {
    if (slot.phase === 'running') {
      const total = slot.assignedTotal || slot.chunkRowIds.length;
      const done = slot.doneCount;
      const fail = slot.failCount;
      const ret = slot.returnedCount;
      const rem = Math.max(0, total - done - fail - ret);
      const parts = [`分配 ${total} 条：已完成 ${done}`];
      if (rem > 0) parts.push(`生成中 ${rem}`);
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
        const m = cmd.match(/--user-data-dir=(.+?)(?:\s--|$)/);
        if (m) {
          const dir = m[1].trim().replace(/\/+$/, '');
          for (const s of this.slots.values()) {
            if (s.profileRoot.replace(/\/+$/, '') === dir) {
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
      slot.chunkId = undefined;
      slot.phase = 'idle';
      slot.busy = false;
      this.syncSlotProgress(slot);
      this.save();
      if (batchExhausted) {
        this.record(slot.accountId).exhaustedAt = now();
        if (ok > 0) this.consecutiveFailures = 0;
        this.log(`🪫 ${slot.email} 页面显示积分不足，已将未完成任务退回队列，关闭浏览器换下一个账号`, 'warn');
        await this.closeSlot(slot, 'exhausted', '积分不足');
      } else if (ok > 0) {
        this.consecutiveFailures = 0;
      } else if (bad >= 2 && !msg.stopped) {
        // 一批里 2 条以上全部失败，大概率是账号本身有问题（单条失败多半是描述词/图片问题，不算账号失败）
        await this.failAccount(slot, `本批 ${bad} 条全部失败`);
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
    const targetOutDir = this.getEffectiveOutputDir(true);
    let src: string | null = null;
    for (let i = 0; i < 45 && !src; i++) {
      const dirs = getProfileDownloadDirs(slot.profileRoot, targetOutDir);
      src = locateDownloaded(dirs, rel);
      if (!src) await new Promise((r) => setTimeout(r, 2000));
    }
    if (!src) {
      slot.chunkFail++;
      slot.failCount++;
      this.addSlotFailReason(slot, `${row.groupName}：下载目录未找到视频`);
      this.failRow(row, `插件报告成功，但在下载目录里没找到视频：${join(slot.downloadDir, rel)}`, true, slot.accountId);
      this.log(`⚠️ ${row.groupName} 下载文件没找到（${slot.downloadDir}）`, 'warn');
      this.syncSlotProgress(slot);
      this.save();
      this.emit();
      return;
    }
    try {
      const keepOld = !!row.forceRegenerate && row.replaceOld === false;
      const dst = moveToOutput(src, targetOutDir, row.groupName, keepOld ? 'keep' : 'replace');
      row.status = 'done';
      row.outputPath = dst;
      row.message = '';
      row.uploadAttempts = 0;
      row.uploadFailedAccountIds = [];
      row.failedAccountIds = [];
      row.updatedAt = now();
      if (row.forceRegenerate) row.regenCount = (row.regenCount || 0) + 1;
      if (row.forceRegenerate || row.reviewStatus === 'reject') row.reviewStatus = undefined;
      row.forceRegenerate = false;
      slot.chunkSuccess++;
      slot.doneCount++;
      const rec = this.record(slot.accountId);
      rec.projectGenerated = (rec.projectGenerated || 0) + 1;
      rec.totalGenerated = (rec.totalGenerated || 0) + 1;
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
      this.log(`🎬 ${outputFileName(row.groupName)} 已保存（${slot.email}，已完成 ${slot.doneCount}/${slot.assignedTotal || slot.doneCount}）`, 'success');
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

  private raiseAlert(title: string, message: string) {
    this.paused = true;
    this.alert = { title, message, ts: now() };
    this.log(`🔔 ${title}`, 'error');
    try { shell.beep(); } catch { }
    try {
      if (Notification.isSupported()) new Notification({ title: `Flow 批量：${title}`, body: message.slice(0, 200), silent: false }).show();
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

    const existingPid = singletonPid(profileRoot);
    if (existingPid) {
      if (process.platform === 'darwin') {
        await execText('/usr/bin/osascript', [
          '-e',
          `tell application "System Events" to set frontmost of (every process whose unix id is ${existingPid}) to true`,
        ]).catch(() => {});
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
    if (this.settings.showSwitcher !== false) {
      import('@main/helpers/browserSwitcherManager').then((m) => m.openBrowserSwitcher()).catch(() => { });
    }

    const msg = `已单纯打开 ${email}（进入上次 Flow 项目页，不执行任何自动操作、不会清空或删除任何内容）`;
    this.log(`👀 ${msg}`, 'success');
    return { ok: true, email, alreadyOpen: false, message: msg };
  }

  private async launchAccount(accountId: number): Promise<boolean> {
    const recCheck = this.record(accountId);
    const tkCheck = todayKey();
    const isAbnormalToday =
      (recCheck.abnormalCount || 0) > 0 &&
      !recCheck.abnormalRelieved &&
      (recCheck.lastAbnormalDay === tkCheck || (recCheck.lastAbnormalAt != null && todayKey(recCheck.lastAbnormalAt) === tkCheck));
    if (isAbnormalToday) {
      this.accountStates[accountId] = { state: 'cooldown', message: '🚨 今日已触发异常限制，当天暂停使用（次日自动复测）' };
      return false;
    }
    const acc = await db.Account.getAccountById(accountId).catch(() => null);
    const email = acc?.email || '';
    if (!email) {
      this.accountStates[accountId] = { state: 'skipped', message: '账号不存在' };
      return false;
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

    const rec = this.record(accountId);
    const url = toChineseFlowUrl(rec.lastProjectUrl);
    const port = await getPort();
    const autoPopups = Boolean(this.settings.autoDismissPopups);
    const bgLaunch = Boolean(this.settings.backgroundLaunch);
    ensureSilentDownloadPrefs(profileRoot, autoPopups);
    const slot: Slot = {
      accountId, email, phase: 'launching', port, profileRoot,
      downloadDir: getProfileDownloadDir(profileRoot),
      points: null, doneCount: 0, failCount: 0, returnedCount: 0, failReasons: [], assignedTotal: 0, chunkRowIds: [], chunkPaths: {},
      chunkSuccess: 0, chunkFail: 0, finalizing: new Map(), startedAt: now(), lastProgressAt: now(), busy: false,
      triedLastUrl: !!rec.lastProjectUrl, newProjectTries: 0, worked: false,
    };
    this.slots.set(accountId, slot);
    this.accountStates[accountId] = { state: 'active', assignedCount: 0, doneCount: 0, failCount: 0, returnedCount: 0, failReasons: [] };
    rec.lastRunAt = now();
    this.log(`🌐 启动 ${email}${rec.lastProjectUrl ? '（打开上次的项目）' : (this.settings.autoCreateFirstProject ? '（首次运行，将自动新建项目）' : '（首次运行，等待手动进入项目）')}${bgLaunch ? ' [后台静默]' : ''}`);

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
        // 多个窗口互相遮挡时也要保持运行，否则插件的定时器与 Angular 渲染会被降速导致卡住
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
    if (this.settings.showSwitcher !== false) {
      import('@main/helpers/browserSwitcherManager').then((m) => m.openBrowserSwitcher()).catch(() => { });
    }
    slot.phase = 'waiting_plugin';
    slot.message = '等待插件连接（请确认这个浏览器已安装 FlowCue 插件）';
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

  private async closeSlot(slot: Slot, state: FlowAccountRunState, message?: string) {
    if (!this.slots.has(slot.accountId)) return;
    const pid = slot.pid;
    const actuallyWorked = slot.worked && slot.assignedTotal > 0;
    // 关闭浏览器前，先确保所有正在落盘或正在下载中的视频文件全部完成（仅在真正提交过任务、非手动停止且浏览器存活时执行）
    if (this.running && actuallyWorked && pid && isPidAlive(pid)) {
      if (slot.finalizing.size > 0) {
        slot.phase = 'probing';
        slot.message = '⏳ 正在等待视频保存完成后再关闭浏览器…';
        this.emit();
        try { await Promise.all([...slot.finalizing.values()]); } catch { }
      }
      for (let waitIdx = 0; waitIdx < 60 && this.running && isPidAlive(pid); waitIdx++) {
        let activeCount = 0;
        if (slot.clientId && this.server.clients.has(slot.clientId)) {
          try {
            const dlRes = await this.server.call(slot.clientId, 'get_active_downloads', {}, 4000);
            activeCount = Number(dlRes?.data?.count) || 0;
          } catch { }
        }
        const dirs = getProfileDownloadDirs(slot.profileRoot, this.getEffectiveOutputDir(false));
        const hasCr = hasActiveCrdownload(dirs);
        if (activeCount <= 0 && !hasCr && slot.finalizing.size === 0) break;
        if (waitIdx === 0) {
          this.log(`⏳ ${slot.email} 检测到仍有视频文件正在下载中，等待下载完成后再关闭浏览器…`);
        }
        slot.phase = 'probing';
        slot.message = `⏳ 正在等待浏览器内文件下载完成（${waitIdx * 2}s）后再关闭…`;
        this.emit();
        await new Promise((r) => setTimeout(r, 2000));
        if (slot.finalizing.size > 0) {
          try { await Promise.all([...slot.finalizing.values()]); } catch { }
        }
      }
    }
    // 关闭浏览器前，再读取一次最终剩余积分（仅在真正提交过任务且插件连接存活、非手动停止时执行）
    if (this.running && actuallyWorked && slot.clientId && this.server.clients.has(slot.clientId) && pid && isPidAlive(pid)) {
      slot.phase = 'probing';
      slot.message = '关闭前读取最终剩余积分…';
      this.emit();
      try {
        const res = await this.server.call(slot.clientId, 'get_points', { force: true }, 15_000);
        const v = res?.data?.remaining_points;
        const finalPts = typeof v === 'number' ? v : (v != null && !isNaN(Number(v)) ? Number(v) : null);
        const rt = normalizeResetTime24h(res?.data?.reset_time);
        const rec = this.record(slot.accountId);
        if (rt) rec.pointsResetTime = rt;
        if (finalPts != null) {
          slot.points = finalPts;
          rec.lastPoints = finalPts;
          if (finalPts < Math.max(1, this.settings.costPerTask)) rec.exhaustedAt = now();
          else rec.exhaustedAt = undefined;
          this.log(`🔢 ${slot.email} 关闭前最终积分：${finalPts}${rt ? `（每日 ${rt} 更新）` : ''}`);
        }
      } catch (e: any) {
        this.log(`⚠️ ${slot.email} 关闭前读取积分未响应：${e?.message || e}`, 'warn');
      }
    }
    slot.phase = 'closing';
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
    parts.push('已关闭浏览器');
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
    if (pid && isPidAlive(pid)) {
      try {
        await Promise.race([closeChromeProcess(pid), new Promise((r) => setTimeout(r, 20000))]);
      } catch { }
      if (isPidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM'); } catch { }
      }
    }
    try { taskManager.unregisterExternalBrowser(slot.accountId, pid); } catch { }
    try { if (emailToPidMap.get(slot.email) === pid) emailToPidMap.delete(slot.email); } catch { }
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

  /** 读取每个浏览器当前页面链接，并记住最后所在的 Flow 项目 */
  private async refreshPages() {
    await Promise.all([...this.slots.values()].map(async (slot) => {
      if (!slot.pid || slot.phase === 'launching' || slot.phase === 'closing') return;
      const pages: CdpPage[] = await listPages(slot.port);
      if (!pages.length) return;
      const flow = pages.find((p) => extractProjectId(p.url)) || pages.find((p) => isFlowUrl(p.url)) || pages[0];
      slot.currentUrl = flow.url;
      slot.pageWsUrl = flow.webSocketDebuggerUrl;
      if (this.settings.autoDismissPopups && slot.pageWsUrl && isFlowUrl(flow.url)) {
        await evaluate(slot.pageWsUrl, dismissFlowOnboardingExpression, 3000).catch(() => { });
      }
      const pid = extractProjectId(flow.url);
      if (pid) {
        const rec = this.record(slot.accountId);
        const url = toChineseFlowUrl(flow.url);
        if (rec.lastProjectUrl !== url) {
          rec.lastProjectUrl = url;
          rec.projectGenerated = 0;
          this.save();
        }
      }
    }));
  }

  private async checkSlotHealth(slot: Slot) {
    if (slot.phase === 'closing' || slot.phase === 'launching') return;
    if (slot.pid && !isPidAlive(slot.pid)) {
      if (!slot.worked) {
        this.releaseChunk(slot, '浏览器被关闭', false);
        await this.closeSlot(slot, 'skipped', '浏览器被关闭（还没开始工作）');
        this.log(`⏭ ${slot.email} 浏览器被关闭`, 'warn');
      } else {
        await this.failAccount(slot, '浏览器意外关闭/崩溃');
      }
      return;
    }
    const url = slot.currentUrl || '';
    if (/^https:\/\/accounts\.google\.com\//i.test(url) && /signin|ServiceLogin|v3\/signin/i.test(url)) {
      await this.failAccount(slot, '登录已失效（跳到了谷歌登录页），请在 Hedra 里重新登录这个账号');
      return;
    }
    if ((slot.phase === 'running' || slot.phase === 'uploading') && this.settings.stuckMinutes > 0) {
      const idle = now() - slot.lastProgressAt;
      if (idle > this.settings.stuckMinutes * 60_000) {
        if (slot.clientId) this.server.notify(slot.clientId, 'stop_tasks', {});
        await this.failAccount(slot, `超过 ${this.settings.stuckMinutes} 分钟没有任何进度`);
      }
    }
  }

  private onProjectPage(slot: Slot) {
    return !!extractProjectId(slot.currentUrl);
  }

  private async advance(slot: Slot) {
    if (!this.running || slot.phase === 'closing' || slot.phase === 'running' || slot.phase === 'uploading' || slot.phase === 'launching') return;

    // 1) 等插件
    if (!slot.clientId || !this.server.clients.has(slot.clientId)) {
      slot.clientId = undefined;
      slot.phase = 'waiting_plugin';
      slot.message = '等待插件连接（请确认这个浏览器已安装 FlowCue 插件，并停留在 Flow 页面）';
      // 页面不在 Flow（比如被手动导航走了）→ 拉回去
      if (slot.pageWsUrl && slot.currentUrl && !isFlowUrl(slot.currentUrl) && !/accounts\.google\.com/.test(slot.currentUrl)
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

    if (this.paused) {
      slot.phase = 'idle';
      slot.message = '已暂停';
      return;
    }

    // 3) 每 N 条新建项目，避免项目里视频太多变卡
    const rec = this.record(slot.accountId);
    const everyN = this.settings.newProjectEvery;
    if (everyN > 0 && (rec.projectGenerated || 0) >= everyN) {
      this.log(`🆕 ${slot.email} 当前项目已生成 ${rec.projectGenerated} 条，自动新建项目`);
      rec.projectGenerated = 0;
      // 不要再跳回旧项目；重新允许自动点「新建项目」
      slot.triedLastUrl = true;
      slot.newProjectTries = 0;
      this.save();
      if (slot.pageWsUrl) await navigate(slot.pageWsUrl, toChineseFlowUrl()).catch(() => { });
      return;
    }

    // 若有待生成行的素材路径缺失或文件被移动/替换，自动在已选素材文件夹中重新匹配
    const missingAssetRows = this.data.rows.filter(
      (r) => r.status === 'pending' && (!r.imagePath || !existsSync(r.imagePath)),
    );
    if (missingAssetRows.length && this.settings.materialDir) {
      findAssets(missingAssetRows, this.settings.materialDir);
    }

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
        if (!this.hasRunningWork()) await this.closeSlot(slot, 'finished', '任务已全部完成');
        return;
      }
      // 全局还有待重试任务，但当前账号已测试失败过这些任务，必须换其他账号测试 → 关闭当前浏览器腾出槽位
      this.log(`🔄 ${slot.email} 剩余 ${allPending.length} 条待重试任务需换其他账号测试，关闭当前浏览器切换新账号`);
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'skipped', '剩余重试任务需换其他账号');
      return;
    }

    // 3.5) 每个账号每次运行只领一轮：达到上限就关浏览器换下一个账号
    const cap = Math.max(1, this.settings.maxPerAccount || 4);
    if (slot.assignedTotal >= cap) {
      if (slot.finalizing.size) {
        slot.phase = 'idle';
        slot.message = '等视频保存完再关闭浏览器…';
        return;
      }
      this.log(`✅ ${slot.email} 本次已领 ${slot.assignedTotal} 条（每个账号上限 ${cap}），关闭浏览器换下一个账号`);
      await this.closeSlot(slot, 'finished', `已达本次上限 ${cap} 条`);
      return;
    }

    // 4) 读积分
    slot.phase = 'probing';
    slot.message = '读取积分…';
    this.emit();
    let points: number | null = null;
    try {
      const res = await this.server.call(slot.clientId, 'get_points', {}, 25_000);
      const v = res?.data?.remaining_points;
      points = typeof v === 'number' ? v : (v != null && !isNaN(Number(v)) ? Number(v) : null);
      const rt = normalizeResetTime24h(res?.data?.reset_time);
      if (rt) rec.pointsResetTime = rt;
    } catch (e: any) {
      this.log(`⚠️ ${slot.email} 读取积分失败：${e?.message || e}`, 'warn');
    }
    slot.points = points;
    rec.lastPoints = points;
    const cost = Math.max(1, this.settings.costPerTask);
    if (points != null && points < cost) {
      rec.exhaustedAt = now();
      this.log(`🪫 ${slot.email} 剩余积分 ${points}，不够生成 1 条（每条 ${cost}），关闭浏览器换下一个账号`);
      this.save();
      await this.closeSlot(slot, 'exhausted', `积分不足（剩 ${points}）`);
      return;
    }
    if (points != null && points >= cost) {
      rec.exhaustedAt = undefined;
    }
    const want = Math.min(
      points != null
        ? Math.min(Math.floor(points / cost), Math.max(1, this.settings.maxPerChunk))
        : Math.max(1, this.settings.fallbackChunk),
      cap - slot.assignedTotal,
    );

    // 5) 领取任务前：清空当前项目里的所有媒体，让选素材面板里只剩本批要用的图片
    if (this.settings.clearBeforeBatch) {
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
      // 如果本浏览器已经跑过上一批任务，且旧项目里的媒体未能清空，自动新建一个干净项目，防止上一批的旧图与下一批任务串图
      if (slot.worked && clearRemain > 0 && slot.newProjectTries < 3) {
        this.log(`🗂 ${slot.email} 上一批旧素材未能清空（剩 ${clearRemain} 个），自动新建干净项目隔离批次…`);
        rec.lastProjectUrl = undefined;
        rec.projectGenerated = 0;
        this.save();
        await this.ensureProject(slot);
        return;
      }
    }

    // 5) 领取任务（严格按当前账号过滤已失败行，并排除任何正在其他槽位运行的行，杜绝自动重试时重复分配）
    const chunk = this.dispatchable(slot.accountId).slice(0, want);
    if (!chunk.length) {
      slot.phase = 'idle';
      return;
    }
    const chunkId = `hf${now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    slot.chunkId = chunkId;
    slot.chunkRowIds = chunk.map((r) => r.id);
    slot.chunkPaths = {};
    slot.chunkSuccess = 0;
    slot.chunkFail = 0;
    for (const r of chunk) {
      r.status = 'assigned';
      r.accountId = slot.accountId;
      r.accountEmail = slot.email;
      const upTry = (r.uploadAttempts || 0) + 1;
      r.message = (r.uploadAttempts || 0) > 0
        ? `📤 正在用 ${slot.email} 测试上传原图（第 ${upTry}/5 个账号）…`
        : `📤 正在用 ${slot.email} 上传图片到 Flow…`;
      if ((!r.imagePath || !existsSync(r.imagePath)) && this.settings.materialDir) {
        findAssets([r], this.settings.materialDir);
      }
      // 上传短名字副本（HF005_xxxxxx.jpg），避免 Flow 资源面板把长名字截断后选不上，且同一张图名字固定不变
      if (r.flippedPath && existsSync(r.flippedPath)) slot.chunkPaths[r.id] = r.flippedPath;
      else {
        try { slot.chunkPaths[r.id] = makeUploadCopy(r.imagePath!, getFlowPoolDir()); } catch { slot.chunkPaths[r.id] = r.imagePath!; }
      }
      r.uploadName = basename(slot.chunkPaths[r.id]);
    }
    this.save();

    // 6) 上传图片
    slot.phase = 'uploading';
    slot.lastProgressAt = now();
    slot.message = `上传 ${chunk.length} 张图片…`;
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
      this.releaseChunk(slot, '浏览器不在项目页，已退回队列', false);
      slot.phase = 'idle';
      return;
    }
    const okRows = chunk.filter((r) => !failedRows.includes(r));
    for (const r of failedRows) {
      const rejectMsg = this.settings.autoFlipOnReject
        ? '图片上传被拒/超时（已自动水平翻转重传，仍然失败）'
        : '图片上传被拒/超时（可点「翻转」手动翻转后再试）';
      this.failUploadRow(r, slot.accountId, rejectMsg);
      slot.chunkFail++;
      slot.failCount++;
      this.addSlotFailReason(slot, `${r.groupName}：图片上传被拒/超时`);
    }
    slot.chunkRowIds = okRows.map((r) => r.id);
    if (!okRows.length) {
      slot.chunkId = undefined;
      this.syncSlotProgress(slot);
      this.save();
      this.log(`⏭ ${slot.email} 本批图片全部上传失败/超时，关闭当前浏览器并换下一个账号（防止残留图片与后续任务串图）`, 'warn');
      await this.closeSlot(slot, slot.doneCount > 0 ? 'finished' : 'error', '本批图片上传未成功，已关闭换号');
      return;
    }

    // 7) 提交生成
    const s = this.settings;
    const tasks = okRows.map((r, i) => {
      const p = slot.chunkPaths[r.id];
      return {
        prompt: r.prompt,
        image_name: basename(p),
        local_image_path: p,
        download_path: `HedraFlow/${groupFolderName(r.groupName)}/${outputFileName(r.groupName)}`,
        flatFilename: outputFileName(r.groupName),
        duration: s.duration,
        aspect_ratio: s.aspectRatio,
        model: s.model,
        mode: s.mode,
        resolution: s.resolution,
        interval: s.interval,
        count: 1,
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
    slot.assignedTotal += okRows.length;
    for (const r of okRows) {
      r.status = 'running';
      r.message = `生成中（${slot.email}）`;
    }
    slot.phase = 'running';
    slot.lastProgressAt = now();
    this.syncSlotProgress(slot);
    this.log(`📨 ${slot.email} 领取 ${okRows.length} 条（当前积分 ${points ?? '未知'}）`);
    this.save();
    // busy 保持为 true，直到 hosted_batch_finished
  }

  /** 上传本批图片，返回上传失败（翻转后仍失败）的行；'not_project' 表示页面不对 */
  private async uploadChunk(slot: Slot, chunk: FlowRow[]): Promise<FlowRow[] | 'not_project'> {
    const call = async (paths: string[]) => {
      const res = await this.server.call(slot.clientId!, 'upload_images', {
        paths, timeout_seconds: Math.min(300, 60 + paths.length * 15), upload_id: slot.chunkId,
      }, (Math.min(300, 60 + paths.length * 15) + 60) * 1000);
      return res?.data || {};
    };
    let data: any;
    try {
      data = await call(chunk.map((r) => slot.chunkPaths[r.id]));
    } catch (e: any) {
      throw new Error(`上传图片失败：${e?.message || e}`);
    }
    slot.lastProgressAt = now();
    const failed: string[] = Array.isArray(data.failed) ? data.failed : [];
    const errors = data.errors || {};
    if (failed.length && failed.every((p) => /不在 Flow 项目页面/.test(String(errors[p] || errors._all || '')))) return 'not_project';
    if (!failed.length) return [];

    // 默认不自动翻转，只有开启 autoFlipOnReject 时才自动水平翻转重传
    if (!this.settings.autoFlipOnReject) {
      return chunk.filter((r) => failed.includes(slot.chunkPaths[r.id]));
    }

    // 被拒的图片：水平翻转后重传一次
    const retryRows: FlowRow[] = [];
    for (const r of chunk) {
      if (!failed.includes(slot.chunkPaths[r.id])) continue;
      if (r.flippedPath && slot.chunkPaths[r.id] === r.flippedPath) continue; // 已经是翻转图
      try {
        const flipped = await flipImage(r.imagePath!, getFlowPoolDir());
        r.flippedPath = flipped;
        slot.chunkPaths[r.id] = flipped;
        r.uploadName = basename(flipped);
        retryRows.push(r);
        this.log(`🔁 ${r.imageName} 上传被拒，已水平翻转后重传`, 'warn');
      } catch (e: any) {
        this.log(`⚠️ ${r.imageName} 翻转失败：${e?.message || e}`, 'warn');
      }
    }
    let stillFailed = new Set(failed);
    if (retryRows.length) {
      try {
        const d2 = await call(retryRows.map((r) => slot.chunkPaths[r.id]));
        const f2: string[] = Array.isArray(d2.failed) ? d2.failed : [];
        for (const r of retryRows) {
          stillFailed.delete(r.imagePath!);
          if (f2.includes(slot.chunkPaths[r.id])) stillFailed.add(slot.chunkPaths[r.id]);
        }
      } catch {
        // 保持失败
      }
    }
    slot.lastProgressAt = now();
    return chunk.filter((r) => stillFailed.has(slot.chunkPaths[r.id]) || stillFailed.has(r.imagePath!));
  }

  /** 让浏览器进入一个 Flow 项目页 */
  private async ensureProject(slot: Slot) {
    const rec = this.record(slot.accountId);
    if (!slot.pageWsUrl) {
      slot.phase = 'need_project';
      slot.message = '读不到浏览器页面，请手动打开 Flow 项目';
      return;
    }
    if (rec.lastProjectUrl && !slot.triedLastUrl) {
      slot.triedLastUrl = true;
      slot.message = '打开上次的项目…';
      await navigate(slot.pageWsUrl, toChineseFlowUrl(rec.lastProjectUrl)).catch(() => { });
      return;
    }
    // 首次打开（没有记住的项目链接，且本次还未开始工作过）时，如果关闭了「首次自动建项目」开关，则停在首页等用户手动点
    if (!this.settings.autoCreateFirstProject && !rec.lastProjectUrl && !slot.worked) {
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
  private getAccountCooldownStatus(id: number): {
    inCooldown: boolean;
    untilTs: number;
    leftMs: number;
    resetTime?: string;
    refreshedSinceExhausted: boolean;
    message: string;
  } {
    const rec = this.record(id);
    const nowTs = now();
    const tk = todayKey(nowTs);
    // 0) 如果今天被标记了异常（且尚未手动清除），当天不再继续使用该账号，次日自动恢复复测
    const isAbnormalToday =
      (rec.abnormalCount || 0) > 0 &&
      !rec.abnormalRelieved &&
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
    for (const id of this.settings.accountIds) {
      if (this.accountStates[id]?.state === 'cooldown') {
        const cd = this.getAccountCooldownStatus(id);
        if (!cd.inCooldown) {
          if (cd.refreshedSinceExhausted) this.record(id).exhaustedAt = undefined;
          this.accountStates[id] = { state: 'queued', message: cd.message || undefined };
        } else {
          this.accountStates[id].message = cd.message;
        }
      }
    }
  }

  private async maybeLaunch() {
    if (this.launching) return;
    if (!this.running || this.paused || this.alert) return;
    this.launching = true;
    try {
      this.refreshCooldownAccounts();
      const s = this.settings;
      const pendingRows = this.dispatchable();
      const pendingCount = pendingRows.length;
      if (!pendingCount) return;
      const activeSlots = [...this.slots.values()].filter((x) => x.phase !== 'closing');
      const active = activeSlots.length;
      const capacity = Math.max(0, Math.min(10, s.maxConcurrent) - active);
      if (!capacity) return;
      if (activeSlots.some((x) => x.phase === 'launching')) return;

      // 已开但还没领到任务的浏览器：仅当该浏览器能执行当前待生成任务时，才算能分担一批
      const idleSlots = activeSlots.filter(
        (x) => !x.chunkRowIds.length && this.dispatchable(x.accountId).length > 0,
      ).length;
      const hasRetryWaitingForNewAccount =
        idleSlots === 0 && pendingRows.some((r) => (r.uploadAttempts || 0) > 0 || (r.attempts || 0) > 0);
      // 当场上没有任何运行中浏览器（active === 0），或有重试任务正等待换新号且当前无可用空闲浏览器时，不等待 batchIntervalSec，立即开启新浏览器！
      if (
        active > 0 &&
        !hasRetryWaitingForNewAccount &&
        this.lastBatchLaunchAt &&
        now() - this.lastBatchLaunchAt < Math.max(5, s.batchIntervalSec) * 1000
      ) {
        return;
      }

      const needed = Math.ceil(pendingCount / Math.max(1, s.maxPerChunk)) - idleSlots;
      const want = Math.min(Math.max(1, s.batchSize), capacity, needed);
      if (want <= 0) return;

      const rawQueue = s.accountIds.filter(
        (id) => this.accountStates[id]?.state === 'queued' && !this.slots.has(id) && this.dispatchable(id).length > 0,
      );
      if (!rawQueue.length) return;
      // 如果上一轮/刚才已经轮换到了某个账号，接着上次的位置往后选，到底部后再折返开头
      let queue = rawQueue;
      if (this.lastLaunchedAccountId) {
        const lastIdxInAll = s.accountIds.indexOf(this.lastLaunchedAccountId);
        if (lastIdxInAll >= 0) {
          const afterIds = new Set(s.accountIds.slice(lastIdxInAll + 1));
          const after = rawQueue.filter((id) => afterIds.has(id));
          const before = rawQueue.filter((id) => !afterIds.has(id));
          queue = [...after, ...before];
        }
      }
      this.lastBatchLaunchAt = now();
      let launched = 0;
      for (const id of queue) {
        if (launched >= want || !this.running) break;
        try {
          if (await this.launchAccount(id)) {
            this.lastLaunchedAccountId = id;
            this.data.settings.lastLaunchedAccountId = id;
            const launchedSlot = this.slots.get(id);
            if (launchedSlot) {
              // 让等待换号重试的行立刻在表格中显示已启动的新账号，不再看起来像卡住
              const waitingRetry = this.dispatchable(id).slice(0, Math.max(1, s.maxPerChunk));
              for (const r of waitingRetry) {
                if ((r.uploadAttempts || 0) > 0) {
                  r.message = `图片上传失败/被拒（已测 ${r.uploadAttempts}/5 个号，已启动新浏览器 ${launchedSlot.email} 准备第 ${(r.uploadAttempts || 0) + 1}/5 次测试…）`;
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
      if (launched) this.log(`🚀 本批启动 ${launched} 个浏览器（运行中 ${this.slots.size}/${Math.min(10, s.maxConcurrent)}）`);
    } finally {
      this.launching = false;
    }
  }

  private maybeFinish() {
    if (!this.running || this.slots.size) return;
    const pending = this.dispatchable().length;
    const queue = this.settings.accountIds.filter(
      (id) => this.accountStates[id]?.state === 'queued' && this.dispatchable(id).length > 0,
    );
    if (pending && queue.length) return;
    if (pending && this.paused) return;
    this.running = false;
    this.paused = false;
    this.activeTargetRowIds = null;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    this.server.stop();
    const done = this.data.rows.filter((r) => r.status === 'done').length;
    const failed = this.data.rows.filter((r) => r.status === 'failed').length;
    const msg = pending
      ? `账号已经轮换完，还有 ${pending} 行没生成（成功 ${done}，失败 ${failed}）`
      : `全部完成：成功 ${done} 条，失败 ${failed} 条`;
    this.log(`🎉 ${msg}`, pending ? 'warn' : 'success');
    try {
      if (Notification.isSupported()) new Notification({ title: 'Flow 批量', body: msg }).show();
    } catch { }
    this.save(true);
  }

  async shutdown() {
    try { await this.stop(); } catch { }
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
