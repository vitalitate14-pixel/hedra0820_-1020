export interface MuseMessageLink {
  text: string;
  url: string;
}

export interface MuseImageAttachment {
  /** 本地文件路径（选择文件或拖拽文件时优先走本地路径） */
  path?: string;
  /** 剪贴板粘贴图片时的 base64 DataURL */
  dataUrl?: string;
  /** 文件名，例如 screenshot.png */
  name: string;
  /** MIME 类型，例如 image/png */
  mimeType?: string;
}

export interface MusePickedImageItem {
  path: string;
  name: string;
  mimeType: string;
  previewDataUrl: string;
}

export interface MuseChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  links: MuseMessageLink[];
  updatedAt?: number;
}

export type MuseSourceMode = 'remembered' | 'live' | 'category' | 'merged';

/** 默认「未分组」桶 ID（所有尚未分配进自定义分组的账号均归属此组，保证一个账号只存在于一个组） */
export const MUSE_UNGROUPED_ID = '__UNGROUPED__';

/** 独立「归档/离职库」虚拟视图 ID（收录废物/他人占用·跳槽/停用员工，日常隐藏但永久封存原工号） */
export const MUSE_ARCHIVE_GROUP_ID = '__ARCHIVED__';

export type MuseArchiveKind = 'waste' | 'taken_over' | 'suspended';

export interface MuseArchivedWorkerRecord {
  kind: MuseArchiveKind;
  note?: string;
  archivedAt: number;
  preservedEmployeeName?: string;
  previousMuseGroupId?: string;
}

export type MuseGroupViewMode = 'tabs' | 'split';

export interface MuseAccountGroup {
  id: string;
  name: string;
  createdAt: number;
}

export interface MuseGroupSentLogItem {
  id: string;
  text: string;
  imageCount?: number;
  targetCount: number;
  okCount: number;
  targetSummary: string;
  sentAt: number;
}

export type MuseBatchWaitMode = 'ready' | 'interval';

export interface MuseBatchJobStatus {
  groupId: string;
  kind: 'open' | 'reload' | 'close';
  done: number;
  total: number;
  batchSize: number;
  stageText: string;
  startedAt: number;
}

export interface MusePoolSettings {
  sourceMode: MuseSourceMode;
  selectedCategory: string;
  gridCols: 2 | 3 | 4;
  sortBy: 'employee' | 'connected' | 'updated';
  staggerEnabled: boolean;
  staggerMs: number;
  showOfflineInCategory: boolean;
  /** 当有员工进入「需要批准」状态时，是否播放提示音 + 弹系统通知提醒（默认 true） */
  approvalSoundAlert?: boolean;
  /** 当检测到员工出现「需要批准」请求卡时，是否自动帮点「允许」（默认 false） */
  autoApproveRequests?: boolean;
  /** 当前选中的账号分组标签 ID（默认 '__UNGROUPED__'） */
  activeGroupId?: string;
  /** 分组视图模式：tabs = 顶部标签页切换，split = 多组同屏分栏 */
  groupViewMode?: MuseGroupViewMode;
  /** 多组同屏分栏模式下，每行并排显示几个分组面板（1~4，默认 2） */
  splitGroupCols?: 1 | 2 | 3 | 4;
  /** 分批打开/刷新浏览器时，每批同时操作几个（1~4，默认 2） */
  batchSize?: 1 | 2 | 3 | 4;
  /** 分批衔接方式：ready = 等本批加载就绪再下一批（默认），interval = 固定间隔秒数 */
  batchWaitMode?: MuseBatchWaitMode;
  /** ready 模式下单批最长等待兜底秒数（超时不关窗口，仅跳过等待继续开下一批，默认 15 秒） */
  batchTimeoutSec?: number;
  /** interval 模式下每批之间的固定间隔秒数（默认 4 秒） */
  batchIntervalSec?: number;
}

export interface MuseWorkerQuota {
  freeUsedPct?: number;
  freeResetText?: string;
  extraUsedPct?: number;
  extraRemainingText?: string;
  rawText?: string;
  checkedAt: number;
}

export interface MuseWorkerCard {
  /** 唯一标识（已关联账号用 acc:<id>，未关联外部窗口用 client:<clientId>） */
  key: string;
  /** 所属账号分组 ID（互斥唯一，一个账号只属于一个分组；未分配账号为 '__UNGROUPED__'） */
  groupId: string;
  clientId?: string;
  instanceId?: string;
  accountId?: number;
  email: string;
  tags: string[];
  /** 当前账号所属的「软件账号组」（lowDb.groups 规范分组，不含 🚨异常账号 等非分组标签） */
  softwareGroups?: string[];
  noteText: string;
  /** 若已归档/离职，记录归档类型（waste=废物淘汰，taken_over=他人占用·跳槽，suspended=停用封存） */
  archiveKind?: MuseArchiveKind;
  archiveNote?: string;
  archiveAt?: number;
  pid?: number;
  /** 是否已连上 muse.ai 页面 */
  online: boolean;
  /** 浏览器进程是否已打开（即使尚未进入 muse.ai） */
  browserOpen: boolean;
  /** muse.ai 当前是否正在思考/执行任务（等待回复中） */
  working: boolean;
  /** muse.ai 聊天流底部是否正在显示三个跳动圆点（Assistant 正在输入） */
  typingBubble?: boolean;
  /** 进入本次等待回复状态的时间戳（用于前端显示实时已等待秒数） */
  workingSince?: number;
  /** muse.ai 输入框锁定提示（如“需要批准。你可以继续输入，但发送功能会暂停…”） */
  approvalHint?: string;
  /** 抓取到的待批准卡片具体请求内容摘要 */
  approvalDetail?: string;
  hasComposer: boolean;
  /** Muse 右侧状态文字（已连接 / 正在预热 / 正在连接… / 各种工作中文字） */
  museStatus?: string;
  /** 状态分类：loading / warming / connecting / ready / unknown / approval / disconnected / error / out_of_credits；旧插件没有此字段 */
  museStage?: string;
  /** 最近一次查到的 Muse 使用额度 */
  quota?: MuseWorkerQuota;
  /** 该浏览器当前打开了多少个 muse.ai 标签页（多个标签页会自动合并为同一张浏览器卡片） */
  tabCount?: number;
  url?: string;
  title?: string;
  /** 最终生效的员工名称/编号（手动选择优先，其次自动抓取） */
  employeeName: string;
  /** 用户手动指定的员工编号 */
  manualEmployeeName: string;
  /** 从 muse.ai 网页自动识别到的员工编号 */
  detectedEmployeeName: string;
  /** 待人工核实工号（已发送定号指令但等待回复超时，本地冻结防撞号，可一键确认固定或释放） */
  pendingVerifyEmployeeName?: string;
  pendingVerifyReason?: string;
  /** 当前正在自动分配工号槽位中的实时进度提示 */
  autoAssignStage?: string;
  /** 是否曾经连接过 muse.ai（已自动记住的老员工账号） */
  everConnected?: boolean;
  /** 上次在线连接 muse.ai 的时间戳 */
  lastOnlineAt?: number;
  messages: MuseChatMessage[];
  lastUpdatedAt: number;
  connectedAt?: number;
  lastSendError?: string;
  lastSentText?: string;
  lastSentAt?: number;
  /** 该账号最近一次批量任务记录（滑窗群发 / 定时 / 同步群发 / 手动发送等） */
  lastTask?: MuseTaskRecord;
  /** 若该账号已托管在 Firefox 多容器引擎中，携带对应实例与容器信息 */
  firefoxInfo?: {
    ffInstanceId: string;
    containerName: string;
    cookieStoreId?: string;
  };
}

/** 定时触发方式：loop = 每隔固定分钟循环，once = 单次倒计时，daily = 每天固定时间点（如 "09:00"） */
export type MuseScheduleRepeatMode = 'loop' | 'once' | 'daily';

/** 定时刷新网页策略：none = 不刷新，abnormal = 仅刷新未就绪/异常窗口，all = 全部已开窗口强制刷新 */
export type MuseScheduleRefreshMode = 'none' | 'abnormal' | 'all';

/** 定时关闭浏览器时机：none = 不关闭，only_close = 仅定时关闭浏览器，after_reply = 发完等回复完成后自动关窗，after_delay = 执行后延迟指定分钟关窗 */
export type MuseScheduleCloseMode = 'none' | 'only_close' | 'after_reply' | 'after_delay';

/** 关闭浏览器策略：force = 默认直接强制关闭（干脆释放内存），wait_working = 若正在回复中则等回复完再关（带最长等待兜底） */
export type MuseScheduleClosePolicy = 'force' | 'wait_working';

export interface MuseScheduledTask {
  id: string;
  /** 所属账号分组 ID（按组独立隔离，'all' 仅作用于该组内的员工） */
  groupId: string;
  /** 定时发送的消息内容（当配置了自动开号 / 刷新 / 关浏览器时允许留空） */
  text: string;
  /** 间隔时间（分钟，最低 1 分钟；loop / once 模式使用） */
  intervalMinutes: number;
  /** 触发模式：每隔 N 分钟循环 / 单次倒计时 / 每天固定时间点 */
  repeatMode: MuseScheduleRepeatMode;
  /** 每天固定执行时间，格式 "HH:mm"（如 "09:00"、"23:00"，repeatMode === 'daily' 时生效） */
  dailyTime?: string;
  /** 目标范围：all = 本组全部员工，custom = 本组内指定部分员工 */
  targetMode: 'all' | 'custom';
  /** 指定目标员工 key 列表 */
  targetKeys: string[];
  /** 指定目标员工编号或邮箱兜底标识（重连或未打开时仍可匹配） */
  targetLabels: string[];
  /** 执行前是否自动打开未上线的目标账号并进入 muse.ai */
  autoOpenOffline?: boolean;
  /** 执行前刷新网页模式：none = 不刷新，abnormal = 仅异常窗口刷新，all = 全部已开窗口强制刷新 */
  refreshMode?: MuseScheduleRefreshMode;
  /** 打开或刷新后等待网页输入框加载就绪的最长超时秒数（默认 45 秒） */
  readyTimeoutSec?: number;
  /** 关闭浏览器模式：none / only_close / after_reply / after_delay */
  closeMode?: MuseScheduleCloseMode;
  /** after_delay 模式下延迟多少分钟后关闭浏览器（默认 5 分钟） */
  closeDelayMinutes?: number;
  /** 关闭浏览器时的防误杀策略：默认 'force' 直接强制关闭；可选 'wait_working' 等回复完再关 */
  closePolicy?: MuseScheduleClosePolicy;
  /** 等待回复完成的最长兜底分钟数（默认 5 分钟，超时后强制关闭） */
  closeWaitMaxMinutes?: number;
  /** 是否开启 */
  enabled: boolean;
  /** 下次执行时间戳 (ms) */
  nextRunAt: number;
  /** 上次执行时间戳 (ms) */
  lastRunAt?: number;
  /** 累计已触发次数 */
  runCount: number;
  /** 上次执行结果简述 */
  lastResultText?: string;
  /** 当前正在执行中的实时阶段提示（仅内存态，用于前端实时展示进度） */
  runningStage?: string;
  createdAt: number;
}

export interface MuseScheduledTaskInput {
  id?: string;
  groupId?: string;
  text: string;
  intervalMinutes: number;
  repeatMode: MuseScheduleRepeatMode;
  dailyTime?: string;
  targetMode: 'all' | 'custom';
  targetKeys: string[];
  targetLabels?: string[];
  autoOpenOffline?: boolean;
  refreshMode?: MuseScheduleRefreshMode;
  readyTimeoutSec?: number;
  closeMode?: MuseScheduleCloseMode;
  closeDelayMinutes?: number;
  closePolicy?: MuseScheduleClosePolicy;
  closeWaitMaxMinutes?: number;
  enabled?: boolean;
  runImmediately?: boolean;
}

export interface MuseAutoAssignConfig {
  /** 单次最多分配多少个账号（默认 10；0 表示全部不限，避免都不回复时一次打开过多窗口） */
  maxAssignCount: number;
  /** 新开窗口累计超时未回（保留不关）达到多少个时自动暂停后续队列（默认 6；0 表示不限制） */
  maxTimeoutOpenLimit: number;
  /** 同时并发处理的窗口槽位数（1~6，默认 4） */
  concurrency: number;
  /** 单窗口打开等待输入框就绪超时秒数（15~120，默认 40） */
  readyTimeoutSec: number;
  /** 发送后等待 AI 回复超时秒数（20~300，默认 60） */
  replyTimeoutSec: number;
  /** 首轮回复超时后是否自动刷新页面并追问是否收到（默认 true） */
  reloadAndFollowupOnTimeout?: boolean;
  /** 刷新追问后继续等待回复秒数（20~300，默认 120） */
  followupWaitSec?: number;
  /** 取号方式：from_start = 从指定工号起顺延跳过已占；fill_gaps = 从 员工001 起自动补空缺 */
  numberMode: 'from_start' | 'fill_gaps';
  /** 指定起始工号（如 '员工022'，留空则自动取最大已占工号 + 1） */
  startFromEmployee: string;
  /** 是否启用在线 Google 总表（01-员工名单）双端占用校验与老号邮箱自动认亲 */
  syncOnlineSheet: boolean;
  /** 在线工作总表链接 */
  onlineSheetUrl: string;
  /** 回应锁定后是否保持原本未开的窗口继续开着（默认 false = 自动关窗省内存） */
  keepWindowOpen: boolean;
  /** 未开账号若超时/掉登录是否也自动关窗释放内存（默认 true） */
  closeOnTimeoutOrFail: boolean;
  /** 打开未开浏览器时是否后台静默打开不抢焦点（默认 true） */
  backgroundOpen: boolean;
  /** 是否将「仅网页自动识别但未点🔒固定」的账号也纳入本次自动定号（默认 true） */
  includeUnlockedDetected: boolean;
  /** 发送给 AI 的定号话术模板（支持 {{工号}} 变量替换） */
  promptTemplate: string;
}

export interface MuseAutoAssignSlotStatus {
  slotIndex: number;
  key: string;
  email: string;
  wasOpen: boolean;
  assignedEmployee?: string;
  phase: 'opening' | 'sending' | 'waiting_reply' | 'reloading' | 'waiting_followup' | 'closing';
  stageText: string;
  startedAt: number;
}

export interface MuseAutoAssignLogEntry {
  id: string;
  key: string;
  email: string;
  employeeName?: string;
  status: 'locked' | 'matched_sheet' | 'pending_verify' | 'failed' | 'skipped';
  detail: string;
  at: number;
}

export interface MuseAutoAssignJobStatus {
  running: boolean;
  stopping?: boolean;
  startedAt: number;
  finishedAt?: number;
  total: number;
  done: number;
  lockedCount: number;
  sheetMatchedCount: number;
  pendingVerifyCount: number;
  failedCount: number;
  skippedCount: number;
  concurrency: number;
  nextCandidateEmployee: string;
  sheetSyncSummary?: string;
  /** 对应的执行记录批次 ID */
  runId?: string;
  slots: MuseAutoAssignSlotStatus[];
  recentLogs: MuseAutoAssignLogEntry[];
}

export interface MuseBatchSendConfig {
  /** 同时发送的窗口槽位数（1~20，默认 10） */
  concurrency: number;
  /** 单次最多发送多少个账号（0 表示不限，默认 0；支持设 200 等） */
  maxSendCount: number;
  /** 单窗口打开等待输入框就绪超时秒数（15~120，默认 45） */
  readyTimeoutSec: number;
  /** 首次发送后等待 AI 回复的秒数（20~300，默认 60 = 1分钟）；超时未回则刷新页面并追问 */
  firstReplyWaitSec: number;
  /** 刷新页面并追问后继续等待回复的秒数（20~300，默认 120 = 2分钟）；仍未回复则自动关窗 */
  followupWaitSec: number;
  /** 卡住未回复时刷新后发送的追问话术 */
  followUpPrompt: string;
  /** 收到 AI 回复后是否自动关闭窗口（默认 true） */
  closeOnReply: boolean;
  /** 刷新追问后仍超时未回复时是否自动关闭窗口（默认 true） */
  closeOnFinalTimeout: boolean;
  /** 是否保留启动前原本就已经打开的窗口不被自动关闭（默认 true） */
  keepAlreadyOpenWindows: boolean;
  /** 打开未开浏览器时是否后台静默打开不抢焦点（默认 true） */
  backgroundOpen: boolean;
  /** 发完就走：确认 Muse 已开始执行后立即关窗换下一个，不等回复（默认 false） */
  noWaitReply?: boolean;
  /** 发送确认后自动关闭窗口前的驻留复核秒数（2~60，默认 6 秒；确保插件抓到真实上屏状态并检测失败/重试按钮） */
  closeDelaySec?: number;
  /** 一轮发送结束后对失败/未成功账号自动重试的最多轮数（0~10，默认 3；0 表示不自动重试） */
  autoRetryRounds?: number;
  /** 重试满轮后若仍发送失败，是否保留最后一组失败账号窗口不关闭（默认 true） */
  keepFailedOpenAfterFinalRetry?: boolean;
  /**
   * 流水线发送（默认 true）：消息一发出就让出槽位，马上开下一个窗口发送；
   * 已发出的窗口在后台继续等确认，确认到就关，没确认到最多等 confirmTimeoutSec 秒
   */
  pipelineSend?: boolean;
  /** 流水线模式下同时开着的窗口总上限（含后台等确认的，5~100，默认 40） */
  maxOpenWindows?: number;
  /** 流水线模式下发出后等待确认 Muse 开始执行的最长秒数（30~900，默认 300 = 5 分钟） */
  confirmTimeoutSec?: number;
}

// ==================== 员工卡片执行记录 ====================

export type MuseTaskSource =
  | 'batch_send'
  | 'scheduled'
  | 'broadcast'
  | 'manual'
  | 'auto_assign'
  | 'resend'
  | 'patrol'
  | 'ai';

/**
 * 单个账号在一次批量任务中的状态
 * - queued 排队未开始 / running 进行中 / busy_wait Muse 正忙等空闲后补发
 * - started 已确认 Muse 开始执行 / replied 已回复
 * - sent_no_response 对话里已出现消息但 Muse 没开始响应
 * - failed 没发出去 / skipped 跳过 / interrupted 任务停止或中断，未执行
 */
export type MuseTaskStatus =
  | 'queued'
  | 'running'
  | 'busy_wait'
  | 'started'
  | 'replied'
  | 'sent_no_response'
  | 'failed'
  | 'skipped'
  | 'interrupted';

/** 卡片筛选用的大类：ok 成功 / warn 已发未响应 / err 没发出 / wait 未开始或进行中 */
export type MuseTaskBucket = 'ok' | 'warn' | 'err' | 'wait';

export interface MuseTaskRecord {
  id: string;
  runId: string;
  key: string;
  source: MuseTaskSource;
  sourceLabel: string;
  /** 发送内容预览（完整内容保存在 run 里） */
  textPreview: string;
  /** 按序派单等每个账号内容不同时，单独保存该账号的完整内容 */
  text?: string;
  status: MuseTaskStatus;
  /** 进行中的阶段说明 */
  stage?: string;
  /** 失败 / 跳过原因 */
  reason?: string;
  /** 回复摘要 */
  reply?: string;
  /** 三步发送确认：① 输入框清空 ② 对话里出现消息 ③ Muse 开始执行 */
  steps?: { cleared?: boolean; appeared?: boolean; started?: boolean };
  /** 排队位置（queued 时有效） */
  queuePos?: number;
  createdAt: number;
  updatedAt: number;
}

export interface MuseTaskRunSummary {
  id: string;
  source: MuseTaskSource;
  sourceLabel: string;
  textPreview: string;
  startedAt: number;
  finishedAt?: number;
  total: number;
  counts: Record<MuseTaskBucket, number>;
  /** 每个账号在这次任务里的状态大类（用于按任务筛选卡片） */
  bucketByKey: Record<string, MuseTaskBucket>;
}

export interface MuseBatchSendSlotStatus {
  slotIndex: number;
  key: string;
  email: string;
  employeeName?: string;
  wasOpen: boolean;
  phase:
    | 'opening'
    | 'sending'
    | 'waiting_reply'
    | 'reloading'
    | 'waiting_followup'
    | 'closing';
  stageText: string;
  startedAt: number;
}

export interface MuseBatchSendLogEntry {
  id: string;
  key: string;
  email: string;
  employeeName?: string;
  status: 'replied' | 'followup_replied' | 'timeout_closed' | 'failed' | 'skipped' | 'started' | 'no_response';
  detail: string;
  at: number;
}

export interface MuseBatchSendJobStatus {
  running: boolean;
  stopping?: boolean;
  groupId?: string;
  startedAt: number;
  finishedAt?: number;
  total: number;
  done: number;
  repliedCount: number;
  followupRepliedCount: number;
  timeoutClosedCount: number;
  failedCount: number;
  skippedCount: number;
  /** 发完就走模式：已确认 Muse 开始执行的数量 */
  startedCount?: number;
  /** 发完就走模式：消息已出现但 Muse 未开始响应的数量 */
  noResponseCount?: number;
  /** 本次是否为发完就走模式 */
  noWaitReply?: boolean;
  /** 对应的执行记录批次 ID */
  runId?: string;
  concurrency: number;
  promptPreview: string;
  lastText?: string;
  retryableKeys?: string[];
  /** 当前所处轮次：0 = 首轮发送，1..N = 第 1..N 轮失败自动重试 */
  retryRound?: number;
  /** 本次配置的最多自动重试轮数（默认 3） */
  maxRetryRounds?: number;
  /** 当前轮次需要处理的账号总数 */
  roundTotal?: number;
  /** 当前轮次已处理完成的账号数 */
  roundDone?: number;
  /** 重试满轮后仍发送失败并保留未关闭窗口的账号 keys */
  keptOpenFailedKeys?: string[];
  slots: MuseBatchSendSlotStatus[];
  recentLogs: MuseBatchSendLogEntry[];
}

// ==================== 自动机器人值班轮巡（驻留点允许 · 到点才关窗） ====================

export type MusePatrolStopMode = 'rounds' | 'hours' | 'infinite';

export interface MusePatrolConfig {
  /** 每批打开并驻留的浏览器数量（1~50，默认 15） */
  waveSize: number;
  /** 打开这批浏览器时的启动并发步长（1~10，默认 4，防瞬间拉起过多浏览器卡顿） */
  openConcurrency: number;
  /** 单窗口打开等待输入框就绪超时秒数（15~180，默认 45） */
  readyTimeoutSec: number;
  /** 每批浏览器保持开启驻留的时间间隔（分钟，支持 0.5~120，默认 5；到时间间隔结束才统一关窗！） */
  stayMinutes: number;
  /** 整轮所有批次全部巡完后，进入下一轮前的休息分钟数（0~120，默认 0 表示无缝进下一轮） */
  roundRestMinutes: number;
  /** 值班结束条件：rounds 按轮数 / hours 按小时 / infinite 持续值班直到手动停 */
  stopMode: MusePatrolStopMode;
  /** stopMode === 'rounds' 时的总轮数（1~999，默认 6） */
  maxRounds: number;
  /** stopMode === 'hours' 时的总小时数（0.5~168，默认 4） */
  maxHours: number;
  /** 打开后若当前没有现成待点允许，是否自动发送询问消息（默认 true） */
  autoAskEnabled: boolean;
  /** 自动询问话术 */
  askPrompt: string;
  /** 执行中员工免打扰：打开时若员工正在输出/干活且无授权锁，不发询问打断，仅静默驻留盯梢点允许（默认 true） */
  skipAskWhenWorking: boolean;
  /** 遇到「始终允许」与「允许一次」同时存在时，优先点击「始终允许」（默认 true） */
  preferAlwaysAllow: boolean;
  /** 保留每批启动前原本就已手动打开的窗口，在驻留到点时不自动关闭（默认 true） */
  keepAlreadyOpenWindows: boolean;
  /** 后台静默打开浏览器不抢当前焦点（默认 true） */
  backgroundOpen: boolean;
}

export interface MusePatrolWorkerState {
  key: string;
  email: string;
  employeeName?: string;
  wasOpen: boolean;
  phase:
    | 'queued'
    | 'opening'
    | 'inspecting'
    | 'asking'
    | 'guarding'
    | 'closing'
    | 'done'
    | 'failed';
  stageText: string;
  approvedCount: number;
  asked: boolean;
  replied: boolean;
  lastActionAt?: number;
}

export interface MusePatrolLogEntry {
  id: string;
  round: number;
  waveIndex: number;
  key?: string;
  email?: string;
  employeeName?: string;
  kind: 'approved' | 'asked' | 'replied_ok' | 'wave_summary' | 'failed' | 'info';
  detail: string;
  at: number;
}

export interface MusePatrolJobStatus {
  running: boolean;
  paused: boolean;
  stopping: boolean;
  startedAt: number;
  finishedAt?: number;
  /** stopMode === 'hours' 时的结束时间戳 */
  endDeadlineAt?: number;
  stopMode: MusePatrolStopMode;
  maxRounds: number;
  maxHours: number;
  currentRound: number;
  currentWaveIndex: number;
  totalWavesPerRound: number;
  totalTargets: number;
  waveSize: number;
  stayMinutes: number;
  roundRestMinutes: number;
  phase:
    | 'opening_wave'
    | 'guarding_wave'
    | 'closing_wave'
    | 'round_rest'
    | 'paused'
    | 'stopped';
  phaseStartedAt: number;
  /** 当前批次驻留到点统一关窗的时间戳（供前端每秒倒计时） */
  waveCloseAt?: number;
  /** 轮间休息结束进入下一轮的时间戳 */
  nextRoundAt?: number;
  totalApprovedClicks: number;
  totalApprovedWorkers: number;
  totalAskedCount: number;
  totalRepliedCount: number;
  totalWavesCompleted: number;
  groupId?: string;
  currentWaveWorkers: MusePatrolWorkerState[];
  recentLogs: MusePatrolLogEntry[];
}

export interface MuseSheetSyncPreview {
  ok: boolean;
  message: string;
  sheetOccupiedEmployees: string[];
  localLockedEmployees: string[];
  pendingVerifyEmployees: string[];
  emailToEmployee: Record<string, string>;
  matchedUnboundCount: number;
  suggestedNextEmployee: string;
}

export interface MusePoolState {
  serverListening: boolean;
  serverPort: number;
  serverError?: string;
  settings: MusePoolSettings;
  groups: MuseAccountGroup[];
  groupSentLogs: Record<string, MuseGroupSentLogItem[]>;
  categories: string[];
  /** 来自软件全局账号库（lowDb.groups）的软件账号分组全量列表 */
  softwareGroups: string[];
  /** 软件账号库各分类/分组的账号总数与当前在线数（即使尚未被 Muse 记住或读取也包含在内） */
  softwareCategoryStats?: Array<{ name: string; total: number; online: number }>;
  /** 在职已记住员工去重总数（无论当前处于何种来源筛选模式均反映常驻记忆池人数） */
  rememberedTotalCount?: number;
  /** 已封存历史工号列表（含已发定号但被释放/已归档/已忘记保留封存的工号） */
  retiredEmployeeIds?: string[];
  employeeOptions: string[];
  quickTemplates: string[];
  scheduledTasks: MuseScheduledTask[];
  /** 各分组当前正在执行中的手动分批开号/分批刷新/分批关窗实时进度（内存态） */
  batchJobByGroup?: Record<string, MuseBatchJobStatus>;
  /** 一键自动分配固定工号配置与实时运行状态 */
  autoAssignConfig: MuseAutoAssignConfig;
  autoAssignJob?: MuseAutoAssignJobStatus | null;
  /** 滑动并发群发（限流控窗 + 超时刷新追问 + 自动关窗）配置与实时状态 */
  batchSendConfig: MuseBatchSendConfig;
  batchSendJob?: MuseBatchSendJobStatus | null;
  /** 自动机器人值班轮巡（分批打开 + 驻留盯梢点允许 + 到点才关窗）配置与实时状态 */
  patrolConfig: MusePatrolConfig;
  patrolJob?: MusePatrolJobStatus | null;
  /** 最近的批量任务执行概况（新的在前） */
  taskRuns?: MuseTaskRunSummary[];
  workers: MuseWorkerCard[];
}

export interface MuseSendResultItem {
  key: string;
  employeeName: string;
  email: string;
  ok: boolean;
  error?: string;
}
