/**
 * Flow 批量（浏览器轮换池）共享类型 —— 纯类型文件，可被 renderer 引用。
 */

/** 表格中一行任务（来自 AI 创作工具包「图＋词交付表格」格式） */
export type FlowRowStatus =
  | 'pending'   // 等待分配
  | 'assigned'  // 已分配给某个浏览器，等待上传/生成
  | 'running'   // 已提交到插件，生成中
  | 'done'      // 本次运行生成成功
  | 'generated' // 输出目录里已存在同名视频（检测到已生成）
  | 'failed';   // 多次重试后仍失败

export interface FlowRow {
  id: string;
  /** 图片名字（素材文件名） */
  imageName: string;
  /** 图片组名字（最终导出视频名，不含 .mp4） */
  groupName: string;
  /** 最终描述词 */
  prompt: string;
  /** 「查找素材」匹配到的本地图片绝对路径 */
  imagePath?: string;
  /** 上传被拒后自动水平翻转生成的副本 */
  flippedPath?: string;
  status: FlowRowStatus;
  /** 已尝试次数（生成失败一次 +1） */
  attempts: number;
  /** 图片上传已尝试失败的次数 */
  uploadAttempts?: number;
  /** 图片上传测试失败过的不同账号 ID 列表（满 5 个不同账号失败才标记为 failed） */
  uploadFailedAccountIds?: number[];
  /** 生成失败过的不同账号 ID 列表（自动重试时换不同账号测试，避免同一账号重复失败） */
  failedAccountIds?: number[];
  message?: string;
  /** 当前/最后一次执行它的账号 */
  accountId?: number;
  accountEmail?: string;
  /** 成功后的视频路径 */
  outputPath?: string;
  updatedAt?: number;
  /** 上传到 Flow 时用的短名字副本（如 HF3a9c1e2b.jpg） */
  uploadName?: string;
  /** 重新生成时是否替换旧视频（默认 true：旧视频挪进回收站；false：保留旧视频，新视频加 (1)(2)…） */
  replaceOld?: boolean;
  /** 重新生成成功的次数 */
  regenCount?: number;
  /** 已标记重新生成、还没生成成功 */
  forceRegenerate?: boolean;
  /** 素材审核状态：pass=合格，usable=勉强可用，reject=淘汰/不合格（与 🎬 素材快速审核 实时双向同步） */
  reviewStatus?: 'pass' | 'usable' | 'reject';
}

export interface FlowAccountBatchPreset {
  /** 批次唯一 ID（如 batch_1, batch_2...） */
  id: string;
  /** 批次名称（如 "第一批账号", "第二批账号", "第三批账号"...） */
  name: string;
  /** 该批次选择的参与分组标签列表 */
  groups: string[];
  /** 该批次记住的已勾选账号 ID 列表 */
  accountIds?: number[];
}

export interface FlowPoolSettings {
  /** 素材文件夹（查找素材时会搜索全部子文件夹） */
  materialDir: string;
  /** 视频保存文件夹（总根目录） */
  outputDir: string;
  /**
   * 视频保存目录分批结构：
   * - 'date_batch'（默认）：先按日期分文件夹，日期文件夹下再按每批任务开始时间建批次文件夹（如 2026-11-07/第1批_19-25/...）
   * - 'flat_date_batch'：外面直接用「日期-批次(开始时间)」分文件夹（如 2026-11-07_第1批_19-25/...）
   * - 'none'：不额外分日期/批次，直接保存在 outputDir 下
   */
  outputBatchMode?: 'date_batch' | 'flat_date_batch' | 'none';
  /** 当前这批任务对应的相对子目录（相对于 outputDir，如 "2026-11-07/第1批_19-25"）；每次覆盖粘贴新任务表时重置，点开始生成时按开始时间自动生成 */
  currentBatchSubdir?: string;
  /** 每批开始前先清空当前 Flow 项目里的所有媒体（让选素材面板里只有本批图片） */
  clearBeforeBatch: boolean;
  /** 成片悬浮预览倍速 */
  previewRate: number;
  /** 悬浮预览尺寸：large=大窗口（按屏幕高度），original=视频原始尺寸 */
  previewSize: 'large' | 'original';
  /** 悬浮预览是否有声音 */
  previewSound: boolean;
  /** 每个账号每次运行最多生成多少条（只领一轮，领完就关浏览器换号） */
  maxPerAccount: number;
  /** 轮换池打开浏览器时自动弹出「浏览器悬浮工具」 */
  showSwitcher: boolean;
  model: string;
  aspectRatio: '9:16' | '16:9';
  duration: number;
  mode: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES';
  resolution: string;
  /** 插件里每条任务之间的间隔（秒） */
  interval: number;
  /** 每条视频消耗积分 */
  costPerTask: number;
  /** 单个浏览器每批最多分配多少条 */
  maxPerChunk: number;
  /** 读不到积分时，按多少条分配 */
  fallbackChunk: number;
  /** 单批启动浏览器数 */
  batchSize: number;
  /** 同时运行浏览器上限 */
  maxConcurrent: number;
  /** 两批浏览器之间至少间隔（秒） */
  batchIntervalSec: number;
  /** 单条任务最多重试次数（不含第一次） */
  maxRetries: number;
  /** 浏览器多少分钟没有任何进度视为卡死 */
  stuckMinutes: number;
  /** 连续多少个账号失败后暂停并报警 */
  alertThreshold: number;
  /** 积分用完的账号多少小时内不再使用 */
  exhaustedCooldownHours: number;
  /** 同一个 Flow 项目累计生成多少条后自动新建项目（0 = 不自动新建） */
  newProjectEvery: number;
  /** 图片上传被拒时是否自动水平翻转重传（默认 false：不自动翻转，需手动点翻转） */
  autoFlipOnReject?: boolean;
  /** 首次打开（无已保存项目链接时）是否自动点击「新建项目」（默认 false：停在首页等手动点完进入项目页后再自动继续） */
  autoCreateFirstProject?: boolean;
  /** 是否自动放行 Chrome 本地网络访问权限弹窗并自动点击「开始使用」等更新公告弹窗（默认 false） */
  autoDismissPopups?: boolean;
  /** 新开浏览器是否后台静默启动，不置顶/不抢焦点（默认 false） */
  backgroundLaunch?: boolean;
  /** 生成完成后是否自动调起 VideoKit 素材快速审核并传入当前输出目录与生成资料（默认 true） */
  /** 账号池参与轮换的分组（记住选择，非空时只显示这些分组的账号） */
  enabledGroups?: string[];
  /** 账号池排除不参与的分组（记住选择，带这些标签的账号不显示也不参与） */
  excludedGroups?: string[];
  /** 账号批次预设列表（第一批账号、第二批账号…，后面批次重复的账号以第一批/前序批次为准自动去重） */
  accountBatches?: FlowAccountBatchPreset[];
  /** 当前选中的账号批次 ID */
  activeBatchId?: string;
  /** 点「开始」时的默认选号起点：continue=接着上次进度往后选，from_start=每次从头第1个开始 */
  startOrderMode?: 'continue' | 'from_start';
  /** 上一次最后启动的账号 ID（用于「接着上次进度」续跑） */
  lastLaunchedAccountId?: number;
  /** 参与轮换的账号 ID（按顺序轮换） */
  accountIds: number[];
}

/** 每个账号在轮换池里的长期记录（与 Hedra 原有的分组网址/打开逻辑完全独立） */
export interface FlowAccountRecord {
  /** 上次运行时所在的 Flow 项目链接（已规范为简体中文链接） */
  lastProjectUrl?: string;
  /** 该项目里已经生成的条数（用于「每 N 条新建项目」） */
  projectGenerated?: number;
  /** 积分用完的时间 */
  exhaustedAt?: number;
  lastPoints?: number | null;
  lastError?: string;
  lastRunAt?: number;
  totalGenerated?: number;
  /** 当天日期（YYYY-MM-DD）与当天成功生成条数，用于「今天用过」标记 */
  dayKey?: string;
  dayGenerated?: number;
  /** 最近一次用完（关浏览器）的时间 */
  lastUsedAt?: number;
  /** 每日更新点数的时间（24h 制 HH:mm，如 "16:25"） */
  pointsResetTime?: string;
  /** 累计触发「异常活动」安全拦截的次数（同一自然日内不论报多少次只记 1 次） */
  abnormalCount?: number;
  /** 最近一次触发「异常活动」安全拦截的时间 */
  lastAbnormalAt?: number;
  /** 最近一次计入异常次数的日期（YYYY-MM-DD，用于当天去重只记 1 次） */
  lastAbnormalDay?: string;
  /** 若前一天异常，第二天（或跨日后）运行正常且未再发现异常，自动标记为「异常暂时缓解」 */
  abnormalRelieved?: boolean;
  /** 最近一次标记为「异常暂时缓解」的时间 */
  abnormalRelievedAt?: number;
}

export type FlowSlotPhase =
  | 'launching'      // 正在启动浏览器
  | 'waiting_plugin' // 浏览器已打开，等待插件连接（不设超时）
  | 'need_project'   // 等待进入 Flow 项目页（自动新建失败时需要手动点）
  | 'probing'        // 读取积分
  | 'uploading'      // 上传图片
  | 'running'        // 生成中
  | 'idle'           // 本批完成，准备分配下一批
  | 'closing';

export interface FlowSlotView {
  accountId: number;
  email: string;
  phase: FlowSlotPhase;
  pid?: number;
  debugPort?: number;
  pluginConnected: boolean;
  points: number | null;
  currentUrl?: string;
  assignedTotal: number;
  doneCount: number;
  failCount: number;
  returnedCount: number;
  failReasons: string[];
  rowIds: string[];
  message?: string;
  startedAt: number;
  lastProgressAt: number;
}

export type FlowAccountRunState =
  | 'queued'     // 等待轮到
  | 'active'     // 正在运行（见 slot）
  | 'finished'   // 本轮已用完/完成
  | 'exhausted'  // 积分不足
  | 'error'      // 出错
  | 'skipped'    // 手动跳过/浏览器已被手动打开
  | 'cooldown';  // 冷却中（之前积分用完）

export interface FlowAccountStateInfo {
  state: FlowAccountRunState;
  message?: string;
  assignedCount?: number;
  doneCount?: number;
  failCount?: number;
  returnedCount?: number;
  failReasons?: string[];
  points?: number | null;
}

export interface FlowLogItem {
  ts: number;
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

export interface FlowPoolAlert {
  title: string;
  message: string;
  ts: number;
}

export interface FlowPoolState {
  running: boolean;
  paused: boolean;
  /** 插件通信服务是否在监听 */
  serverListening: boolean;
  serverError?: string;
  settings: FlowPoolSettings;
  rows: FlowRow[];
  slots: FlowSlotView[];
  accountStates: Record<number, FlowAccountStateInfo>;
  accountRecords: Record<number, FlowAccountRecord>;
  consecutiveFailures: number;
  alert?: FlowPoolAlert | null;
  logs: FlowLogItem[];
  /** 未匹配到任何账号的插件连接数（例如手动打开的浏览器） */
  strayClients: number;
}
