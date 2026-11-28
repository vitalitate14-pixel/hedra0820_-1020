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

/** 单行任务的描述词版本记录（用于 V1 / V2 / V3 迭代改词对比） */
export interface PromptVersionEntry {
  /** 版本号（从 1 开始递增：1 = V1, 2 = V2, ...） */
  version: number;
  /** 该版本的完整描述词 */
  prompt: string;
  /** 创建/记录时间戳 */
  createdAt: number;
  /** 备注（如 "初始版本"、"改词重跑"） */
  note?: string;
}

/** 成片视频文件与所用描述词版本的对应关系 */
export interface VideoPromptRecord {
  version: number;
  prompt: string;
  createdAt?: number;
}

export type FlowWorkbenchKind = 'video' | 'image';
export type FlowImageModel = 'nano_banana_2_1' | 'nano_banana_pro' | 'nano_banana_2_lite';
export type FlowImageThinkingLevel = 'low' | 'medium' | 'high';
export type FlowImageAspectRatio = '9:16' | '16:9' | '1:1' | '3:4' | '4:3';
export type FlowImageDownloadRes = '1K' | '2K' | '4K';

export interface FlowRow {
  id: string;
  /** 图片名字（素材文件名；生图模式下留空表示 0 张参考图纯文生图） */
  imageName: string;
  /** 图片组名字（最终导出视频/图片名，不含扩展名） */
  groupName: string;
  /** 最终描述词 */
  prompt: string;
  /** 独立口播文案列（第 5 列 · 可选，仅用于审核/核对/搜索/VK剪辑；视频生成始终只使用 prompt） */
  spokenScript?: string;
  /** 「查找素材」匹配到的本地图片绝对路径 */
  imagePath?: string;
  /** 上传被拒后自动水平翻转生成的副本 */
  flippedPath?: string;
  /** 第二张图片名字（帧模式下作为尾帧；素材/生图模式下作为第 2 张参考图） */
  endImageName?: string;
  /** 「查找素材」匹配到的第二张本地图片绝对路径 */
  endImagePath?: string;
  /** 第二张图片水平翻转后的副本 */
  endFlippedPath?: string;
  /** 第二张图片上传到 Flow 时用的短名字副本 */
  endUploadName?: string;
  /** 第 3～N 张参考图名字（生图多参考图模式支持 0 / 1 / 多张参考图） */
  extraImageNames?: string[];
  /** 第 3～N 张参考图匹配到的本地绝对路径 */
  extraImagePaths?: string[];
  /** 第 3～N 张参考图上传到 Flow 时的短名字副本 */
  extraUploadNames?: string[];
  /** 单行生成模式覆盖（未设置时跟随全局 settings.mode；不会自动切换） */
  mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES';
  status: FlowRowStatus;
  /** 已尝试次数（生成失败一次 +1） */
  attempts: number;
  /** 图片上传已尝试失败的次数 */
  uploadAttempts?: number;
  /** 图片上传因弱网/未知超时连续失败的次数（满 5 次同样停止，防止死循环） */
  uploadTimeoutAttempts?: number;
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
  /** 与任务关联的所有有效成片版本。 */
  outputPaths?: string[];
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
  /** 当已生成片段被标为不合格并移入「审核批次_统一记录/不合格」目录后保留的视频路径（用于区分「有片段但不合格」与「未出片」） */
  rejectedOutputPath?: string;
  /** 最近一次经 VK 接口确认接收的时间。 */
  vkDeliveredAt?: number;
  /** VK 打回需要重新生成的状态：pending_regen=VK打回待重跑，running_regen=VK打回直接重跑中，synced_back=重跑完成已自动回传VK */
  vkReturnState?: 'pending_regen' | 'running_regen' | 'synced_back';
  /** 最近一次收到 VK 打回的时间戳 */
  vkReturnedAt?: number;
  /** VK 打回时是否顺带修改了描述词 */
  vkUpdatedPrompt?: boolean;
  /** VK 打回时是否顺带更换了图片 */
  vkUpdatedImage?: boolean;
  /** 所属任务标签 ID */
  tabId?: string;
  /** 最近一次成功上传或成功生成该行的账号 ID（重跑时优先复用该账号） */
  lastSuccessAccountId?: number;
  /** 多轮生成：本行目标生成遍数（默认 1） */
  roundTarget?: number;
  /** 多轮生成：本行已完成的有效遍数 */
  roundDone?: number;
  /** 本次生成任务提交到插件的时间戳（用于区分新一轮下载文件与上一轮旧文件） */
  taskSubmittedAt?: number;
  /** 当前正在执行的批次实际发送给插件的描述词（用于检测运行期间是否修改了描述词） */
  dispatchedPrompt?: string;
  /** 当前正在执行的批次实际发送给插件的图片标识（用于检测运行期间是否更换了图片） */
  dispatchedImageKey?: string;
  /** 运行期间修改了描述词/素材或标记了重跑，待当前批次结束后自动重新生成 */
  pendingRegenAfterRun?: boolean;
  /** 本次提交生成前已存在的旧成片路径列表（落盘查找新下载视频时严格排除，严防误命中旧文件） */
  preSubmitOutputPaths?: string[];
  /** 描述词历史版本列表（V1 / V2 / V3...），口播文案 spokenScript 保持不变 */
  promptVersions?: PromptVersionEntry[];
  /** 当前激活的描述词版本号（1 = V1, 2 = V2...） */
  activePromptVersion?: number;
  /** 当前正在执行的批次实际发送给插件的描述词版本号 */
  dispatchedPromptVersion?: number;
  /** 每个生成的视频文件路径对应的描述词版本记录（key 为视频绝对路径） */
  videoPromptVersions?: Record<string, VideoPromptRecord>;
}

export type FlowMultiRoundMode = 'by_round' | 'by_clip';

export interface FlowTaskTab {
  /** 任务标签唯一 ID（如 task_tab_1） */
  id: string;
  /** 任务标签名称（如 "任务 1"） */
  name: string;
  /** 任务类型：video=生视频（默认兼容老数据），image=生图 */
  kind?: FlowWorkbenchKind;
  /** 该标签独立的任务行列表 */
  rows: FlowRow[];
  /** 该标签独立的素材文件夹 */
  materialDir?: string;
  /** 该标签独立的输出批次子目录 */
  currentBatchSubdir?: string;
  /** 本任务固定的绝对保存目录，重启和重新执行均复用。 */
  fixedOutputDir?: string;
  mediaRoots?: string[];
  /** 该标签是否正在运行 */
  running?: boolean;
  /** 该标签是否已暂停 */
  paused?: boolean;
  /** 该标签当前限定执行的任务行 ID（用于选中补跑/重跑） */
  activeTargetRowIds?: string[] | null;
  /** 多轮生成：该标签本轮运行的目标遍数（默认 1） */
  targetRounds?: number;
  /** 多轮生成：整批按轮模式当前正在执行第几轮（1..targetRounds） */
  currentRound?: number;
  /** 多轮生成顺序模式：by_round=全部任务完成再下一轮（默认），by_clip=单个片段完成直接继续下一遍 */
  multiRoundMode?: FlowMultiRoundMode;
  createdAt?: number;
  startedAt?: number;
}

export interface FlowTaskTabSummary {
  id: string;
  name: string;
  kind?: FlowWorkbenchKind;
  materialDir: string;
  currentBatchSubdir: string;
  running: boolean;
  paused: boolean;
  total: number;
  pending: number;
  runningCount: number;
  done: number;
  failed: number;
  forceRegen: number;
  missing: number;
  vkReturnPending?: number;
  vkReturnRunning?: number;
  targetRounds?: number;
  currentRound?: number;
  multiRoundMode?: FlowMultiRoundMode;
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
  /** 生成批次对应的 VK 推送目录，供重启后复用。 */
  vkPushBatchDirs?: Record<string, string>;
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
  /** 打开浏览器后进入 Flow 项目主界面的超时秒数（超时仍未进入主界面则自动关闭释放名额；0 = 不限时） */
  enterFlowTimeoutSec?: number;
  /** 检测到账号验证、登录失效、账号停用或未注册/地区受限等无法进入主界面的状态时，直接快速关闭释放名额（默认 true） */
  autoCloseInvalidAccount?: boolean;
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
  /** 多轮生成遍数（默认 1 遍；设 2/3… 遍时文件放同一目录并自动加 (1)(2)… 后缀） */
  generateRounds?: number;
  /** 多轮生成执行顺序：by_round=所有任务都完成再进行下一轮（默认），by_clip=单个片段完成直接开始下一遍 */
  multiRoundMode?: FlowMultiRoundMode;
  /** 上一次最后启动的账号 ID（用于「接着上次进度」续跑） */
  lastLaunchedAccountId?: number;
  /** 工作台当前模式：video=生视频（默认），image=生图（顶部切换，共享同一套账号池） */
  workbenchKind?: FlowWorkbenchKind;
  /** 生图模型（Nano Banana 2.1 / Pro / 2 Lite） */
  imageModel?: FlowImageModel;
  /** 生图思考等级（仅 Nano Banana 2.1 生效） */
  imageThinkingLevel?: FlowImageThinkingLevel;
  /** 生图默认尺寸（默认 9:16） */
  imageAspectRatio?: FlowImageAspectRatio;
  /** 生图单次输出张数（x1 / x2 / x3 / x4） */
  imageCount?: 1 | 2 | 3 | 4;
  /** 生图下载清晰度（默认 2K，可手动调整 1K / 2K / 4K 并持久化） */
  imageDownloadRes?: FlowImageDownloadRes;
  /** 2K/4K 下载失败时是否降级保底保存 1K 原图（默认 false：不兜底，原地重试 2K/4K 下载，免费号锁 2K 则自动换号） */
  imageFallback1k?: boolean;
  /** 生图单账号页内并发数（1～6，默认 3：拿到回执即连发下一条） */
  imagePerAccountConcurrency?: number;
  /** 生图单账号连续提交错峰间隔（秒，默认 2） */
  imageSubmitDelaySec?: number;
  /** 生图单账号每次最多执行条数（0=不限制，持续生图直到该号额度耗尽自动换号） */
  imageMaxPerAccount?: number;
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
  /** 当前 Flow 项目（lastProjectUrl）内已成功上传过的图片短文件名列表（用于同图/重跑直接复用免上传） */
  projectUploadedImages?: string[];
  /** 生图：上次触发每日生图额度耗尽的时间（无积分可读，按实际报错冷却） */
  imageExhaustedAt?: number;
  /** 生图：累计完成生成任务条数 */
  imageTotalGenerated?: number;
  /** 生图：当天日期与当天完成条数 */
  imageDayKey?: string;
  imageDayGenerated?: number;
  /** 生图：上次生图使用的项目链接与已上传参考图列表 */
  lastImageProjectUrl?: string;
  imageProjectUploadedImages?: string[];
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
  kind?: FlowWorkbenchKind;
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
  /** 是否有任意任务标签正在运行（包括后台标签） */
  anyTabRunning?: boolean;
  /** 多任务标签汇总列表 */
  taskTabs?: FlowTaskTabSummary[];
  /** 当前选中的任务标签 ID */
  activeTaskTabId?: string;
  currentTaskOutputDir?: string;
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
  /** 最近一次收到 VK 打回的通知摘要（供前端自动选中打回行并展示联动横幅） */
  lastVkReturnReceipt?: {
    ts: number;
    matchedIds: string[];
    tabIds: string[];
    updatedPromptCount: number;
    autoStart: boolean;
  } | null;
}

/** 轻量账号快照（供账号主页展示积分、每日更新点数时间、最近使用，不触发素材扫描） */
export interface FlowPoolAccountSnapshot {
  accountRecords: Record<number, FlowAccountRecord>;
  accountStates: Record<number, FlowAccountStateInfo>;
  slots: Array<Pick<FlowSlotView, 'accountId' | 'points' | 'phase'>>;
  costPerTask: number;
  exhaustedCooldownHours: number;
}
