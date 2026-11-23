/**
 * 24-授权处理总表精准自动授权 & 桌面宠物提醒悬浮窗 —— 纯类型定义文件。
 * 约束：仅包含纯 TypeScript type / interface，禁止引入任何 Node / Electron 运行时模块，
 * 以确保可被 renderer 通过 `@mainTypes` 安全复用。
 */

export type TaskStatusBucket = 'done' | 'making' | 'problem' | 'modified' | 'pending';

export type TaskEmployeeFilterKey = 'all' | TaskStatusBucket;

export interface TaskEmployeeStatItem {
  employeeId: string;
  count: number;
  sampleTaskIds: string[];
}

export interface TaskTabOptionItem {
  key: string;
  label: string;
  kind: 'summary' | 'task' | 'result';
  totalValid?: number;
  doneCount?: number;
  problemCount?: number;
}

export interface TaskBatchOptionItem {
  batchId: string;
  totalValid: number;
  doneCount: number;
  makingCount: number;
  problemCount: number;
  modifiedCount: number;
  pendingMakeCount: number;
}

export type DesktopPetBubbleMode = 'on_alert' | 'always' | 'never';

export interface AuthSheetMonitorConfig {
  /** 是否开启后台自动轮询「24-授权处理总表」并按需精准开窗点允许 */
  enabled: boolean;
  /** 共享工作总表链接 */
  sheetUrl: string;
  /** 授权处理分页名称（默认 24-授权处理总表） */
  authTabName: string;
  /** 主任务进度分页名称（默认 17-短口播任务表，用于桌面宠物实时展示进度） */
  taskTabName: string;
  /** 总管半小时汇报分页名称（默认 25-总管汇报给负责人） */
  reportTabName: string;
  /** 当前选择的进度监控分页（支持单分页名称或 '__ALL_TASKS__' / '__ALL_TABS__'） */
  selectedTaskTab?: string;
  /** 当前选择的批次号筛选（'__ALL__' 表示全部批次） */
  selectedBatch?: string;
  /** 轮询间隔秒数（10 ~ 600，默认 30） */
  pollIntervalSec: number;
  /** 同时最多精准拉起处理的员工窗口数（1 ~ 5，默认 2） */
  concurrency: number;
  /** 打开窗口等待 Muse 输入框就绪的超时秒数（15 ~ 180，默认 45） */
  readyTimeoutSec: number;
  /** 发话唤起授权后驻留盯梢并自动点允许的最长秒数（20 ~ 300，默认 90） */
  guardAfterPromptSec: number;
  /** 若同时存在「始终允许」和「允许一次」，优先点击「始终允许」 */
  preferAlwaysAllow: boolean;
  /** 打开未开启浏览器时是否后台静默打开不抢焦点（默认 true） */
  backgroundOpen: boolean;
  /** 授权点击完成且员工执行收尾后，是否自动关闭本次新打开的浏览器（默认 true；原本已手动开着的不关） */
  autoCloseOpenedWindow: boolean;
  /** 发给员工的话术末尾是否附加“完成授权后顺手把24表D列改回已授权”的联动提示（默认 true） */
  workerWritebackEnabled: boolean;
  /** 可选：点完允许后同步通知外部回写服务（如 Apps Script Webhook HTTPS 地址）将D列改回已授权 */
  writebackWebhookUrl: string;
}

export type AuthSheetRowLocalState =
  | 'idle'
  | 'queued'
  | 'opening'
  | 'prompting'
  | 'guarding'
  | 'approved'
  | 'closing'
  | 'failed';

export interface AuthSheetRowItem {
  rowKey: string;
  rowNumber: number;
  dateTime: string;
  employeeId: string;
  issue: string;
  sheetStatus: string;
  wakePrompt: string;
  note: string;
  localState: AuthSheetRowLocalState;
  localDetail?: string;
  approvedCount: number;
  attempts: number;
  lastTriedAt?: number;
  sheetWritebackDone?: boolean;
  matchedWorkerKey?: string;
  matchedEmail?: string;
}

export interface TaskSheet17Summary {
  fetchedAt: number;
  totalValid: number;
  doneCount: number;
  makingCount: number;
  problemCount: number;
  modifiedCount: number;
  pendingMakeCount: number;
  otherCount: number;
  selectedTab: string;
  selectedBatch: string;
  availableTabs: TaskTabOptionItem[];
  availableBatches: TaskBatchOptionItem[];
  employeesByStatus: Record<TaskEmployeeFilterKey, TaskEmployeeStatItem[]>;
  unassignedCountByStatus: Record<TaskEmployeeFilterKey, number>;
}

export interface AuthSheetLogEntry {
  id: string;
  at: number;
  rowNumber?: number;
  employeeId?: string;
  kind: 'info' | 'opening' | 'prompt_sent' | 'approved' | 'writeback' | 'closed' | 'failed';
  detail: string;
}

export interface SupervisorReportItem {
  /** 唯一键，优先使用汇报编号，兜底 rowIndex + reportedAt */
  reportKey: string;
  rowIndex: number;
  reportId: string;
  reportedAt: string;
  title: string;
  fullContent: string;
  progressSummary: string;
  actionItems: string;
  ownerReply: string;
  read: boolean;
}

export interface AuthSheetMonitorState {
  config: AuthSheetMonitorConfig;
  polling: boolean;
  scanningNow: boolean;
  lastPollAt?: number;
  lastPollError?: string;
  pendingCount: number;
  activeCount: number;
  totalApprovedClicks: number;
  totalApprovedRows: number;
  rows: AuthSheetRowItem[];
  task17?: TaskSheet17Summary | null;
  reports: SupervisorReportItem[];
  unreadReportCount: number;
  recentLogs: AuthSheetLogEntry[];
}

export type PetAlertSource =
  | 'auth_pending'
  | 'auth_working'
  | 'auth_done'
  | 'muse_approval'
  | 'flow_alert'
  | 'manual_verify'
  | 'supervisor_report'
  | 'test';

export type PetAlertSeverity = 'info' | 'working' | 'warn' | 'urgent' | 'success';

export interface PetAlertItem {
  id: string;
  at: number;
  source: PetAlertSource;
  severity: PetAlertSeverity;
  title: string;
  detail: string;
  employeeId?: string;
  workerKey?: string;
  email?: string;
  rowKey?: string;
  reportKey?: string;
  acknowledged?: boolean;
}

export type DesktopPetColor = 'blue' | 'purple' | 'pink' | 'mint' | 'gold' | 'navy';

export interface DesktopPetSettings {
  autoOpenOnLaunch: boolean;
  soundEnabled: boolean;
  nativeNotificationEnabled: boolean;
  bubbleMode: DesktopPetBubbleMode;
  idleColor: DesktopPetColor;
  alertColor: DesktopPetColor;
  x?: number;
  y?: number;
  anchorRight?: number;
  anchorBottom?: number;
}

export type DesktopPetMood = 'chill' | 'working' | 'alert' | 'celebrate';

export interface DesktopPetState {
  open: boolean;
  expanded: boolean;
  bubbleVisible: boolean;
  settings: DesktopPetSettings;
  mood: DesktopPetMood;
  headline: string;
  subline: string;
  badgeCount: number;
  soundSeq: number;
  lastSoundKind?: 'pending' | 'urgent' | 'success';
  authEnabled: boolean;
  pendingAuthCount: number;
  activeAuthCount: number;
  task17?: TaskSheet17Summary | null;
  unreadReportCount: number;
  reports: SupervisorReportItem[];
  pendingRows: AuthSheetRowItem[];
  alerts: PetAlertItem[];
}
