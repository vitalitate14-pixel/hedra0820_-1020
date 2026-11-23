import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import {
  MUSE_ARCHIVE_GROUP_ID,
  MUSE_UNGROUPED_ID,
  type MuseAccountGroup,
  type MuseArchiveKind,
  type MuseArchivedWorkerRecord,
  type MuseAutoAssignConfig,
  type MuseBatchSendConfig,
  type MuseGroupSentLogItem,
  type MusePatrolConfig,
  type MusePoolSettings,
  type MuseScheduleCloseMode,
  type MuseScheduleClosePolicy,
  type MuseScheduleRefreshMode,
  type MuseScheduleRepeatMode,
  type MuseScheduledTask,
  type MuseWorkerQuota,
} from './types';

export function normalizeDailyTime(raw?: string): string {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{1,2})$/);
  if (!m) return '09:00';
  const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const mm = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function computeNextDailyRunAt(dailyTime?: string, fromMs = Date.now()): number {
  const norm = normalizeDailyTime(dailyTime);
  const [hh, mm] = norm.split(':').map((v) => parseInt(v, 10));
  const d = new Date(fromMs);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= fromMs) {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

export function computeNextTaskRunAt(
  cfg: {
    repeatMode: MuseScheduleRepeatMode;
    intervalMinutes: number;
    dailyTime?: string;
  },
  fromMs = Date.now(),
): number {
  if (cfg.repeatMode === 'daily') {
    return computeNextDailyRunAt(cfg.dailyTime, fromMs);
  }
  const mins = Math.max(1, Math.round(Number(cfg.intervalMinutes) || 15));
  return fromMs + mins * 60 * 1000;
}

export interface MuseRememberedWorker {
  key: string;
  accountId?: number;
  email: string;
  lastEmployeeName: string;
  instanceId?: string;
  userDataDir?: string;
  lastOnlineAt: number;
  lastUrl: string;
}

export interface MusePendingVerifyRecord {
  employeeName: string;
  email?: string;
  reason: string;
  assignedAt: number;
}

export interface MusePoolPersisted {
  settings: MusePoolSettings;
  /** 用户创建的账号分组列表（互斥唯一：每个账号最多只归属其中一个组，其余账号归属 '__UNGROUPED__'） */
  groups: MuseAccountGroup[];
  /** 绑定键（acc:123 / email:xxx / dir:xxx / inst:MB-XXXX） -> 唯一所属分组 ID */
  workerGroupBindings: Record<string, string>;
  /** 每个分组各自独立的群发记录（groupId -> 最近发送记录列表） */
  groupSentLogs: Record<string, MuseGroupSentLogItem[]>;
  /** 绑定键（acc:123 / email:xxx / inst:MB-XXXX） -> 手动选择的员工名称 */
  employeeBindings: Record<string, string>;
  /** 已发送定号指令但等待回复超时、待人工确认核实的工号（防重复派发撞号） */
  pendingVerifyBindings: Record<string, MusePendingVerifyRecord>;
  /** 历史所有已发出过定号信息的工号（即使超时无回复/人工解绑也绝不再次自动分配给其他号） */
  retiredSentEmployees: string[];
  /** 一键自动分配固定工号的持久化配置 */
  autoAssignConfig: MuseAutoAssignConfig;
  /** 滑动并发群发（控窗限流 + 超时刷新追问 + 自动关窗）配置 */
  batchSendConfig?: MuseBatchSendConfig;
  /** 自动机器人值班轮巡（分批打开 + 驻留点允许 + 到时间间隔结束才关窗）配置 */
  patrolConfig?: MusePatrolConfig;
  /** 浏览器实例 ID (MB-XXXXXX) -> 软件账号 ID 的持久映射，避免并发重连时进程解析超时分裂成外部浏览器 */
  instanceAccountMap?: Record<string, number>;
  /** 自动记住的所有曾经连上过 muse.ai 的员工账号信息，方便下次查看谁没上线并一键打开 */
  rememberedWorkers: Record<string, MuseRememberedWorker>;
  /** 用户额外自定义的员工编号选项 */
  customEmployeeOptions: string[];
  /** 常用快捷发送话术模板（所有分组共享） */
  quickTemplates: string[];
  /** 定时群发任务列表（按组独立隔离） */
  scheduledTasks: MuseScheduledTask[];
  /** 归档/离职员工封存记录（bindKey -> 归档类型/时间/封存工号/原Muse排班组） */
  archivedWorkers: Record<string, MuseArchivedWorkerRecord>;
  /** 最近一次查到的各账号 Muse 使用额度（key -> quota） */
  workerQuotas?: Record<string, MuseWorkerQuota>;
}

export const DEFAULT_ONLINE_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1Vt-eG46DaNsaNyoMBAUmnMICEwh9aHutiX-krGhB3z8/edit';

export const DEFAULT_AUTO_ASSIGN_FAST_TEMPLATE = `现在正式分配给你的永久唯一工号是：{{工号}}
请你立即记住该工号（后续所有签到、领单及在各制作表「制作人」列登记一律只用 {{工号}}）。
注意：暂时不用填表（稍后我会通知填表），现在不要调用任何工具，也不要回复或询问其他任何内容，记住了请立刻马上只回复一句话：“记住了，我是{{工号}}”`;

export const DEFAULT_AUTO_ASSIGN_SHEET_TEMPLATE = `【工号绑定指令】
现在正式分配给你的永久唯一工号是：{{工号}}
请你立即记住该工号（后续所有签到、领单及在各制作表「制作人」列登记一律只用 {{工号}}）。
请现在打开在线工作总表（https://docs.google.com/spreadsheets/d/1Vt-eG46DaNsaNyoMBAUmnMICEwh9aHutiX-krGhB3z8/edit）的「01-员工名单」分页，找到 {{工号}} 这一行，在 B列填入「{{工号}}」、C列填入你当前 Google 邮箱、F列在岗状态设为「空闲」（若已有个人固定总文件夹一并贴入 H列，严禁改动他人行或范例行）。
填好后立即回复我：“{{工号}} 已记住并完成签到”。`;

export const DEFAULT_AUTO_ASSIGN_CONFIG: MuseAutoAssignConfig = {
  maxAssignCount: 10,
  maxTimeoutOpenLimit: 6,
  concurrency: 4,
  readyTimeoutSec: 40,
  replyTimeoutSec: 60,
  reloadAndFollowupOnTimeout: true,
  followupWaitSec: 120,
  numberMode: 'from_start',
  startFromEmployee: '',
  syncOnlineSheet: true,
  onlineSheetUrl: DEFAULT_ONLINE_SHEET_URL,
  keepWindowOpen: false,
  closeOnTimeoutOrFail: false,
  backgroundOpen: true,
  includeUnlockedDetected: true,
  promptTemplate: DEFAULT_AUTO_ASSIGN_FAST_TEMPLATE,
};

export function sanitizeAutoAssignConfig(raw?: Partial<MuseAutoAssignConfig>): MuseAutoAssignConfig {
  const merged = {
    ...DEFAULT_AUTO_ASSIGN_CONFIG,
    ...(raw || {}),
  };
  const mac = Number(merged.maxAssignCount);
  merged.maxAssignCount =
    merged.maxAssignCount === undefined || !Number.isFinite(mac) || mac < 0
      ? 10
      : Math.min(500, Math.round(mac));
  const mto = Number(merged.maxTimeoutOpenLimit);
  merged.maxTimeoutOpenLimit =
    merged.maxTimeoutOpenLimit === undefined || !Number.isFinite(mto) || mto < 0
      ? 6
      : Math.min(100, Math.round(mto));
  const conc = Number(merged.concurrency);
  merged.concurrency = Number.isFinite(conc) ? Math.min(6, Math.max(1, Math.round(conc))) : 4;
  const rto = Number(merged.readyTimeoutSec);
  merged.readyTimeoutSec = Number.isFinite(rto) ? Math.min(180, Math.max(15, Math.round(rto))) : 40;
  const pto = Number(merged.replyTimeoutSec);
  merged.replyTimeoutSec = Number.isFinite(pto) ? Math.min(300, Math.max(20, Math.round(pto))) : 60;
  merged.reloadAndFollowupOnTimeout = merged.reloadAndFollowupOnTimeout !== false;
  const fto = Number(merged.followupWaitSec);
  merged.followupWaitSec = Number.isFinite(fto) ? Math.min(300, Math.max(20, Math.round(fto))) : 120;
  merged.numberMode = merged.numberMode === 'fill_gaps' ? 'fill_gaps' : 'from_start';
  merged.startFromEmployee = String(merged.startFromEmployee || '').trim();
  merged.syncOnlineSheet = merged.syncOnlineSheet !== false;
  merged.onlineSheetUrl = String(merged.onlineSheetUrl || DEFAULT_ONLINE_SHEET_URL).trim();
  merged.keepWindowOpen = Boolean(merged.keepWindowOpen);
  merged.closeOnTimeoutOrFail = Boolean(merged.closeOnTimeoutOrFail);
  merged.backgroundOpen = merged.backgroundOpen !== false;
  merged.includeUnlockedDetected = merged.includeUnlockedDetected !== false;
  const tpl = String(merged.promptTemplate || '').trim();
  merged.promptTemplate = tpl || DEFAULT_AUTO_ASSIGN_FAST_TEMPLATE;
  return merged;
}

export const DEFAULT_BATCH_SEND_FOLLOWUP_PROMPT =
  '请问你收到我刚才发的消息了吗？如果收到了请回复确认一下。';

export const DEFAULT_BATCH_SEND_CONFIG: MuseBatchSendConfig = {
  concurrency: 10,
  maxSendCount: 0,
  readyTimeoutSec: 45,
  firstReplyWaitSec: 60,
  followupWaitSec: 120,
  followUpPrompt: DEFAULT_BATCH_SEND_FOLLOWUP_PROMPT,
  closeOnReply: true,
  closeOnFinalTimeout: true,
  keepAlreadyOpenWindows: false,
  backgroundOpen: true,
  closeDelaySec: 6,
  autoRetryRounds: 3,
  keepFailedOpenAfterFinalRetry: false,
  pipelineSend: false,
  maxOpenWindows: 10,
  confirmTimeoutSec: 300,
};

export function sanitizeBatchSendConfig(raw?: Partial<MuseBatchSendConfig>): MuseBatchSendConfig {
  const merged = {
    ...DEFAULT_BATCH_SEND_CONFIG,
    ...(raw || {}),
  };
  const conc = Number(merged.concurrency);
  merged.concurrency = Number.isFinite(conc) ? Math.min(20, Math.max(1, Math.round(conc))) : 10;
  const maxC = Number(merged.maxSendCount);
  merged.maxSendCount =
    merged.maxSendCount === undefined || !Number.isFinite(maxC) || maxC < 0
      ? 0
      : Math.min(2000, Math.round(maxC));
  const rto = Number(merged.readyTimeoutSec);
  merged.readyTimeoutSec = Number.isFinite(rto) ? Math.min(180, Math.max(15, Math.round(rto))) : 45;
  const fwait = Number(merged.firstReplyWaitSec);
  merged.firstReplyWaitSec = Number.isFinite(fwait) ? Math.min(300, Math.max(20, Math.round(fwait))) : 60;
  const uwait = Number(merged.followupWaitSec);
  merged.followupWaitSec = Number.isFinite(uwait) ? Math.min(300, Math.max(20, Math.round(uwait))) : 120;
  const fp = String(merged.followUpPrompt || '').trim();
  merged.followUpPrompt = fp || DEFAULT_BATCH_SEND_FOLLOWUP_PROMPT;
  merged.closeOnReply = merged.closeOnReply !== false;
  merged.closeOnFinalTimeout = merged.closeOnFinalTimeout !== false;
  merged.keepAlreadyOpenWindows = merged.keepAlreadyOpenWindows === true;
  merged.backgroundOpen = merged.backgroundOpen !== false;
  merged.noWaitReply = merged.noWaitReply === true;
  const closeDelayRaw = merged.closeDelaySec === undefined ? 6 : Number(merged.closeDelaySec);
  merged.closeDelaySec = Number.isFinite(closeDelayRaw)
    ? Math.min(60, Math.max(2, Math.round(closeDelayRaw)))
    : 6;
  const retryRoundsRaw = merged.autoRetryRounds === undefined ? 3 : Number(merged.autoRetryRounds);
  merged.autoRetryRounds = Number.isFinite(retryRoundsRaw)
    ? Math.min(10, Math.max(0, Math.round(retryRoundsRaw)))
    : 3;
  merged.keepFailedOpenAfterFinalRetry = merged.keepFailedOpenAfterFinalRetry === true;
  merged.pipelineSend = merged.pipelineSend === true;
  const maxOpenRaw = merged.maxOpenWindows === undefined ? merged.concurrency : Number(merged.maxOpenWindows);
  merged.maxOpenWindows = Number.isFinite(maxOpenRaw) ? Math.min(100, Math.max(merged.concurrency, Math.round(maxOpenRaw))) : merged.concurrency;
  const confirmRaw = merged.confirmTimeoutSec === undefined ? 300 : Number(merged.confirmTimeoutSec);
  merged.confirmTimeoutSec = Number.isFinite(confirmRaw) ? Math.min(900, Math.max(30, Math.round(confirmRaw))) : 300;
  return merged;
}

export const DEFAULT_PATROL_ASK_PROMPT =
  '是否有需要我允许的？如果有，可以现在再次发送请求，我马上帮你点允许授权；如果你自己可以处理则不用发给我授权，简短回复一句即可。';

export const DEFAULT_PATROL_CONFIG: MusePatrolConfig = {
  waveSize: 15,
  openConcurrency: 4,
  readyTimeoutSec: 45,
  stayMinutes: 5,
  roundRestMinutes: 0,
  stopMode: 'rounds',
  maxRounds: 6,
  maxHours: 4,
  autoAskEnabled: true,
  askPrompt: DEFAULT_PATROL_ASK_PROMPT,
  skipAskWhenWorking: true,
  preferAlwaysAllow: true,
  keepAlreadyOpenWindows: true,
  backgroundOpen: true,
};

export function sanitizePatrolConfig(raw?: Partial<MusePatrolConfig>): MusePatrolConfig {
  const merged = {
    ...DEFAULT_PATROL_CONFIG,
    ...(raw || {}),
  };
  const ws = Number(merged.waveSize);
  merged.waveSize = Number.isFinite(ws) ? Math.min(50, Math.max(1, Math.round(ws))) : 15;
  const oc = Number(merged.openConcurrency);
  merged.openConcurrency = Number.isFinite(oc) ? Math.min(10, Math.max(1, Math.round(oc))) : 4;
  const rto = Number(merged.readyTimeoutSec);
  merged.readyTimeoutSec = Number.isFinite(rto) ? Math.min(180, Math.max(15, Math.round(rto))) : 45;
  const stay = Number(merged.stayMinutes);
  merged.stayMinutes = Number.isFinite(stay)
    ? Math.min(120, Math.max(0.5, Math.round(stay * 10) / 10))
    : 5;
  const rest = Number(merged.roundRestMinutes);
  merged.roundRestMinutes =
    merged.roundRestMinutes === undefined || !Number.isFinite(rest) || rest < 0
      ? 0
      : Math.min(120, Math.round(rest * 10) / 10);
  merged.stopMode =
    merged.stopMode === 'hours' || merged.stopMode === 'infinite' ? merged.stopMode : 'rounds';
  const mr = Number(merged.maxRounds);
  merged.maxRounds = Number.isFinite(mr) ? Math.min(999, Math.max(1, Math.round(mr))) : 6;
  const mh = Number(merged.maxHours);
  merged.maxHours = Number.isFinite(mh)
    ? Math.min(168, Math.max(0.5, Math.round(mh * 10) / 10))
    : 4;
  merged.autoAskEnabled = merged.autoAskEnabled !== false;
  const ap = String(merged.askPrompt || '').trim();
  merged.askPrompt = ap || DEFAULT_PATROL_ASK_PROMPT;
  merged.skipAskWhenWorking = merged.skipAskWhenWorking !== false;
  merged.preferAlwaysAllow = merged.preferAlwaysAllow !== false;
  merged.keepAlreadyOpenWindows = merged.keepAlreadyOpenWindows !== false;
  merged.backgroundOpen = merged.backgroundOpen !== false;
  return merged;
}

export const DEFAULT_MUSE_SETTINGS: MusePoolSettings = {
  sourceMode: 'remembered',
  selectedCategory: 'muse',
  gridCols: 3,
  sortBy: 'employee',
  staggerEnabled: true,
  staggerMs: 400,
  showOfflineInCategory: true,
  approvalSoundAlert: true,
  autoApproveRequests: false,
  activeGroupId: MUSE_UNGROUPED_ID,
  groupViewMode: 'tabs',
  splitGroupCols: 2,
  batchSize: 2,
  batchWaitMode: 'ready',
  batchTimeoutSec: 15,
  batchIntervalSec: 4,
};

export const DEFAULT_QUICK_TEMPLATES: string[] = [
  '汇报一下当前任务进度，做完的把云盘和回填行号发出来。',
  '继续按规则领下一单，做完后自检台词并回填表格。',
  '检查字幕样式有没有问题。你定时看表了吗',
  '有没有重影。字幕有没有乱',
];

export function buildDefaultEmployeeOptions(custom: string[] = []): string[] {
  const base: string[] = [];
  for (let i = 1; i <= 120; i++) {
    base.push(`员工${String(i).padStart(3, '0')}`);
  }
  const merged = new Set<string>([...custom.filter(Boolean), ...base]);
  return Array.from(merged);
}

export function getMusePoolDir(): string {
  const dir = join(app.getPath('userData'), 'muse-pool');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getStateFilePath(): string {
  return join(getMusePoolDir(), 'state.json');
}

export function loadMusePoolStore(): MusePoolPersisted {
  const file = getStateFilePath();
  if (!existsSync(file)) {
    return {
      settings: { ...DEFAULT_MUSE_SETTINGS },
      groups: [],
      workerGroupBindings: {},
      groupSentLogs: {},
      employeeBindings: {},
      pendingVerifyBindings: {},
      retiredSentEmployees: [],
      autoAssignConfig: { ...DEFAULT_AUTO_ASSIGN_CONFIG },
      batchSendConfig: { ...DEFAULT_BATCH_SEND_CONFIG },
      patrolConfig: { ...DEFAULT_PATROL_CONFIG },
      instanceAccountMap: {},
      rememberedWorkers: {},
      customEmployeeOptions: [],
      quickTemplates: [...DEFAULT_QUICK_TEMPLATES],
      scheduledTasks: [],
      archivedWorkers: {},
    };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const hasRememberedField = raw && typeof raw === 'object' && 'rememberedWorkers' in raw;
    const mergedSettings: MusePoolSettings = {
      ...DEFAULT_MUSE_SETTINGS,
      ...(raw?.settings || {}),
    };
    // 首次升级到支持「记住已连员工」版本时，默认切到已记住员工视图，方便直接看谁在线/谁未上线
    if (!hasRememberedField) {
      mergedSettings.sourceMode = 'remembered';
    }
    const rawBatchSize = Number(mergedSettings.batchSize);
    mergedSettings.batchSize = (
      rawBatchSize >= 1 && rawBatchSize <= 4 ? Math.round(rawBatchSize) : 2
    ) as 1 | 2 | 3 | 4;
    mergedSettings.batchWaitMode =
      mergedSettings.batchWaitMode === 'interval' ? 'interval' : 'ready';
    mergedSettings.batchTimeoutSec = Math.min(
      120,
      Math.max(5, Math.round(Number(mergedSettings.batchTimeoutSec) || 15)),
    );
    mergedSettings.batchIntervalSec = Math.min(
      60,
      Math.max(1, Math.round(Number(mergedSettings.batchIntervalSec) || 4)),
    );
    const now = Date.now();

    const seenGroupIds = new Set<string>();
    const groups: MuseAccountGroup[] = [];
    if (Array.isArray(raw?.groups)) {
      for (const g of raw.groups) {
        if (!g || typeof g !== 'object') continue;
        const id = String(g.id || '').trim();
        const name = String(g.name || '').trim();
        if (!id || !name || id === MUSE_UNGROUPED_ID || seenGroupIds.has(id)) continue;
        seenGroupIds.add(id);
        groups.push({
          id,
          name,
          createdAt: Number(g.createdAt) || now,
        });
      }
    }

    const workerGroupBindings: Record<string, string> = {};
    if (raw?.workerGroupBindings && typeof raw.workerGroupBindings === 'object') {
      for (const [k, v] of Object.entries(raw.workerGroupBindings)) {
        const gid = String(v || '').trim();
        if (k && gid && seenGroupIds.has(gid)) {
          workerGroupBindings[k] = gid;
        }
      }
    }

    const groupSentLogs: Record<string, MuseGroupSentLogItem[]> = {};
    if (raw?.groupSentLogs && typeof raw.groupSentLogs === 'object') {
      for (const [gid, arr] of Object.entries(raw.groupSentLogs)) {
        if (gid !== MUSE_UNGROUPED_ID && !seenGroupIds.has(gid)) continue;
        if (!Array.isArray(arr)) continue;
        groupSentLogs[gid] = arr
          .filter((item: any) => item && typeof item === 'object')
          .slice(0, 30)
          .map((item: any): MuseGroupSentLogItem => ({
            id: String(item.id || `glog_${now}_${Math.random().toString(36).slice(2, 7)}`),
            text: String(item.text || ''),
            imageCount: item.imageCount ? Number(item.imageCount) : undefined,
            targetCount: Math.max(0, Number(item.targetCount) || 0),
            okCount: Math.max(0, Number(item.okCount) || 0),
            targetSummary: String(item.targetSummary || ''),
            sentAt: Number(item.sentAt) || now,
          }));
      }
    }

    if (
      !mergedSettings.activeGroupId ||
      (mergedSettings.activeGroupId !== MUSE_UNGROUPED_ID &&
        mergedSettings.activeGroupId !== '__ALL_GROUPS__' &&
        mergedSettings.activeGroupId !== MUSE_ARCHIVE_GROUP_ID &&
        !seenGroupIds.has(mergedSettings.activeGroupId))
    ) {
      mergedSettings.activeGroupId = groups[0]?.id || MUSE_UNGROUPED_ID;
    }
    if (mergedSettings.groupViewMode !== 'split') {
      mergedSettings.groupViewMode = 'tabs';
    }
    const splitCols = Number(mergedSettings.splitGroupCols) || 2;
    mergedSettings.splitGroupCols = (splitCols >= 1 && splitCols <= 4 ? splitCols : 2) as 1 | 2 | 3 | 4;

    const scheduledTasks: MuseScheduledTask[] = Array.isArray(raw?.scheduledTasks)
      ? raw.scheduledTasks
          .filter((t: any) => t && typeof t === 'object')
          .map((t: any): MuseScheduledTask => {
            const intervalMinutes = Math.max(1, Number(t.intervalMinutes) || 15);
            const repeatMode: MuseScheduleRepeatMode =
              t.repeatMode === 'once' ? 'once' : t.repeatMode === 'daily' ? 'daily' : 'loop';
            const dailyTime = normalizeDailyTime(t.dailyTime);
            const autoOpenOffline = Boolean(t.autoOpenOffline);
            const refreshMode: MuseScheduleRefreshMode =
              t.refreshMode === 'all' ? 'all' : t.refreshMode === 'abnormal' ? 'abnormal' : 'none';
            const readyTimeoutSec = Math.min(240, Math.max(10, Number(t.readyTimeoutSec) || 45));
            const closeMode: MuseScheduleCloseMode =
              t.closeMode === 'only_close'
                ? 'only_close'
                : t.closeMode === 'after_reply'
                  ? 'after_reply'
                  : t.closeMode === 'after_delay'
                    ? 'after_delay'
                    : 'none';
            const closeDelayMinutes = Math.min(1440, Math.max(1, Number(t.closeDelayMinutes) || 5));
            const closePolicy: MuseScheduleClosePolicy =
              t.closePolicy === 'wait_working' ? 'wait_working' : 'force';
            const closeWaitMaxMinutes = Math.min(120, Math.max(1, Number(t.closeWaitMaxMinutes) || 5));

            const enabled = Boolean(t.enabled);
            let nextRunAt = Number(t.nextRunAt) || 0;
            // 重启恢复时若上次定时点已过期，从当前时间重新计算下一个执行点，避免启动瞬间补发旧任务
            if (enabled && nextRunAt <= now) {
              nextRunAt = computeNextTaskRunAt({ repeatMode, intervalMinutes, dailyTime }, now);
            }
            const rawGid = String(t.groupId || '').trim();
            const groupId = rawGid && seenGroupIds.has(rawGid) ? rawGid : MUSE_UNGROUPED_ID;
            return {
              id: String(t.id || `sched_${now}_${Math.random().toString(36).slice(2, 7)}`),
              groupId,
              text: String(t.text || '').trim(),
              intervalMinutes,
              repeatMode,
              dailyTime,
              targetMode: t.targetMode === 'custom' ? 'custom' : 'all',
              targetKeys: Array.isArray(t.targetKeys) ? t.targetKeys.map(String).filter(Boolean) : [],
              targetLabels: Array.isArray(t.targetLabels) ? t.targetLabels.map(String).filter(Boolean) : [],
              autoOpenOffline,
              refreshMode,
              readyTimeoutSec,
              closeMode,
              closeDelayMinutes,
              closePolicy,
              closeWaitMaxMinutes,
              enabled,
              nextRunAt,
              lastRunAt: t.lastRunAt ? Number(t.lastRunAt) : undefined,
              runCount: Math.max(0, Number(t.runCount) || 0),
              lastResultText: t.lastResultText ? String(t.lastResultText) : undefined,
              createdAt: Number(t.createdAt) || now,
            };
          })
          .filter(
            (t) =>
              Boolean(t.text) ||
              Boolean(t.autoOpenOffline) ||
              (t.refreshMode && t.refreshMode !== 'none') ||
              (t.closeMode && t.closeMode !== 'none'),
          )
      : [];
    const pendingVerifyBindings: Record<string, MusePendingVerifyRecord> = {};
    if (typeof raw?.pendingVerifyBindings === 'object' && raw.pendingVerifyBindings) {
      for (const [k, v] of Object.entries(raw.pendingVerifyBindings as Record<string, any>)) {
        const emp = String(v?.employeeName || '').trim();
        if (!k || !emp) continue;
        pendingVerifyBindings[k] = {
          employeeName: emp,
          email: v?.email ? String(v.email).trim() : undefined,
          reason: String(v?.reason || '等待回复超时，待人工确认').trim(),
          assignedAt: Number(v?.assignedAt) || now,
        };
      }
    }
    const archivedWorkers: Record<string, MuseArchivedWorkerRecord> = {};
    if (typeof raw?.archivedWorkers === 'object' && raw.archivedWorkers) {
      for (const [k, v] of Object.entries(raw.archivedWorkers as Record<string, any>)) {
        const cleanK = String(k || '').trim();
        const rawKind = v?.kind;
        const kind: MuseArchiveKind | null =
          rawKind === 'waste' || rawKind === 'taken_over' || rawKind === 'suspended'
            ? rawKind
            : null;
        if (!cleanK || !kind) continue;
        const note = typeof v?.note === 'string' ? v.note.trim() : '';
        const preservedEmployeeName =
          typeof v?.preservedEmployeeName === 'string' ? v.preservedEmployeeName.trim() : '';
        const previousMuseGroupId =
          typeof v?.previousMuseGroupId === 'string' ? v.previousMuseGroupId.trim() : '';
        archivedWorkers[cleanK] = {
          kind,
          ...(note ? { note } : {}),
          archivedAt: Number(v?.archivedAt) || now,
          ...(preservedEmployeeName ? { preservedEmployeeName } : {}),
          ...(previousMuseGroupId ? { previousMuseGroupId } : {}),
        };
      }
    }
    return {
      settings: mergedSettings,
      groups,
      workerGroupBindings,
      groupSentLogs,
      employeeBindings: typeof raw?.employeeBindings === 'object' && raw.employeeBindings ? raw.employeeBindings : {},
      pendingVerifyBindings,
      retiredSentEmployees: Array.isArray(raw?.retiredSentEmployees)
        ? Array.from(new Set(raw.retiredSentEmployees.map(String).filter(Boolean)))
        : [],
      autoAssignConfig: sanitizeAutoAssignConfig(raw?.autoAssignConfig),
      batchSendConfig: sanitizeBatchSendConfig(raw?.batchSendConfig),
      patrolConfig: sanitizePatrolConfig(raw?.patrolConfig),
      instanceAccountMap:
        typeof raw?.instanceAccountMap === 'object' && raw.instanceAccountMap ? raw.instanceAccountMap : {},
      rememberedWorkers:
        typeof raw?.rememberedWorkers === 'object' && raw.rememberedWorkers ? raw.rememberedWorkers : {},
      customEmployeeOptions: Array.isArray(raw?.customEmployeeOptions) ? raw.customEmployeeOptions.map(String).filter(Boolean) : [],
      quickTemplates: Array.isArray(raw?.quickTemplates) && raw.quickTemplates.length
        ? raw.quickTemplates.map(String).filter(Boolean)
        : [...DEFAULT_QUICK_TEMPLATES],
      scheduledTasks,
      archivedWorkers,
      workerQuotas:
        typeof raw?.workerQuotas === 'object' && raw.workerQuotas ? raw.workerQuotas : {},
    };
  } catch {
    return {
      settings: { ...DEFAULT_MUSE_SETTINGS },
      groups: [],
      workerGroupBindings: {},
      groupSentLogs: {},
      employeeBindings: {},
      pendingVerifyBindings: {},
      retiredSentEmployees: [],
      autoAssignConfig: { ...DEFAULT_AUTO_ASSIGN_CONFIG },
      batchSendConfig: { ...DEFAULT_BATCH_SEND_CONFIG },
      patrolConfig: { ...DEFAULT_PATROL_CONFIG },
      instanceAccountMap: {},
      rememberedWorkers: {},
      customEmployeeOptions: [],
      quickTemplates: [...DEFAULT_QUICK_TEMPLATES],
      scheduledTasks: [],
      archivedWorkers: {},
    };
  }
}

export function saveMusePoolStore(data: MusePoolPersisted): void {
  try {
    const file = getStateFilePath();
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
    renameSync(tmp, file);
  } catch (err) {
    console.error('[MusePoolStore] save error:', err);
  }
}
