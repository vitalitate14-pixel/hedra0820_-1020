import { ChromeBookmarks } from '@main/helpers/bookmarksTemplate';
import { AccountMeta } from '@main/helpers/metaStore';
import type { FlowPoolAlert, FlowPoolSettings, FlowPoolState } from '@main/flowPool/types';
import type {
  MuseAutoAssignConfig,
  MuseBatchSendConfig,
  MuseImageAttachment,
  MusePickedImageItem,
  MusePoolSettings,
  MusePoolState,
  MuseScheduledTaskInput,
  MuseSendResultItem,
  MuseSheetSyncPreview,
  MuseTaskRecord,
} from '@main/musePool/types';
import type { MuseInvitePoolState } from '@main/modules/MuseInviteStore';
import type { FocusGuardStatus } from '@main/helpers/focusGuard';
import { message } from 'antd';

export type RenderMessage = {
  //  打开一个浏览器地址
  openLink(link: string): Promise<void>;
  //  获取一些需要注入到 renderer 的 window 变量上的值
  getInjectGlobalVars(): Promise<any>;

  //  尝试根据系统不同，猜测 chrome 浏览器位置
  guessChromeExecutablePath(): Promise<string | undefined>;

  //  检查浏览器路径是否存在且可执行
  browserPathExistAndExecutable(path: string): Promise<boolean>;

  runAccountsByIDs(
    ids: number[],
    type:
      | 'google'
      | 'email'
      | 'gmail'
      | 'flow'
      | 'heygen'
      | 'dreamina'
      | 'dreamina_G'
      | 'hailuo_G'
      | 'muse'
      | 'muse_invite'
      | 'muse_connect'
      | 'muse_collect',
    targetUrl?: string,
    runOptions?: {
      autoCloseAfterSignup?: boolean;
      forceReRedeem?: boolean;
      autoCloseAfterRedeem?: boolean;
      allowedCodes?: string[];
      perCodeRoundLimit?: number;
      tempMaxUses?: number;
      batchId?: string;
      autoCloseAfterConnect?: boolean;
      forceReCollect?: boolean;
      autoCloseAfterCollect?: boolean;
    },
  ): Promise<void>;

  //  根据账号 ID 置顶浏览器（已移除）

  checkFileExist(filePath: string): Promise<boolean>;

  showFileInFinder(filePath: string): Promise<void>;

  installVpnExtIfNeeded(): Promise<void>;

  checkIfNeedInstallVpnExt(): Promise<boolean>;

  // 路径/模板
  getBaseDataPath(): Promise<string>;
  setBaseDataPath(payload: { path: string }): Promise<any>;
  pickBaseDataPath(): Promise<any>;
  getPresetBookmarks(): Promise<{ where: string; data: ChromeBookmarks }>;
  savePresetBookmarks(payload: { entries: Array<{ name: string; url: string }> }): Promise<any>;
  importPresetBookmarks(): Promise<any>;
  applyBookmarksToIds(ids: number[]): Promise<any>;

  // 扩展插件
  openExtensionFolder(): Promise<void>;
  pickExtensionsPath(): Promise<{ path: string } | null>;
  getLocalExtensions(): Promise<Array<{ id: string; name: string; version: string; folder: string; path: string; icon?: string; manifestKeySource: 'manifest' | 'stored' | 'generated' }>>;
  installLocalExtensions(payload: { extensionFolders: string[] }): Promise<{ email: string; success: boolean; error?: string }[]>;
  installExtensionFromPath(payload: { extensionPaths: string[]; targetEmail: string }): Promise<{ success: boolean; installedCount: number }>;

  // 标签/备注
  getAccountMeta(ids: number[]): Promise<Record<number, AccountMeta>>;
  renameAccountGroup(oldName: string, newName: string): Promise<{ count: number }>;
  setAccountMeta({
    id,
    tags,
    note,
    badges,
    thumbnails,
    lastOpenTimeByGroup,
    runningGroups,
  }: {
    id: number;
    tags?: string[];
    note?: string;
    badges?: string[];
    thumbnails?: Array<{ id: string; data: string; label?: string }>;
    lastOpenTimeByGroup?: Record<string, number>;
    runningGroups?: string[];
  }): Promise<string>;

  // 打开/关闭/获取状态
  openBrowsersByIds(ids: number[], urlMap?: Record<number, string>): Promise<number[]>;
  closeBrowsersByIds(ids: number[]): Promise<void>;
  stopRunningTasks(ids: number[]): Promise<void>;

  // 焦点保安（macOS）：防止后台账号浏览器抢占焦点
  focusGuardStatus(): Promise<FocusGuardStatus>;
  focusGuardPause(minutes: number): Promise<FocusGuardStatus>;
  resetAccountStatus(ids: number[]): Promise<void>;
  getBrowserOpenStates(ids: number[]): Promise<Record<number, boolean>>;
  getProfileReadyStates(ids: number[]): Promise<Record<number, boolean>>;

  // 登录状态检测（离线读取 Cookies 数据库）
  checkLoginSessions(ids: number[]): Promise<Array<{
    id: number;
    email: string;
    status: 'logged_in' | 'expired' | 'no_cookie' | 'no_profile' | 'error';
    label: string;
    cookieCount: number;
    earliestExpiry: number;
    latestExpiry: number;
    googleStatus: 'logged_in' | 'expired' | 'no_cookie' | 'no_profile' | 'error';
    googleLabel: string;
    detail?: string;
  }>>;

  // 删除账号
  deleteAccountsAndProfiles(
    ids: number[],
  ): Promise<{ removed: number; errors: Array<{ id: number; error: string }> }>;

  // 小工具
  // 写入内容到剪贴板
  writeToClipboard(str: string): Promise<void>;

  // 设置：窗口自动排列
  getAppSettings(): Promise<{
    chromeExecutablePath: string;
    runFlag: boolean;
    autoArrange?: boolean;
    gridCols?: number;
    gridRows?: number;
    baseDataPath?: string;
    enableNoteWidget?: boolean;
  }>;
  updateAppSettings(payload: Partial<{
    chromeExecutablePath: string;
    runFlag: boolean;
    autoArrange?: boolean;
    gridCols?: number;
    gridRows?: number;
    baseDataPath?: string;
    extensionsPath?: string;
    enableNoteWidget?: boolean;
  }>): Promise<void>;

  toggleNoteWidget(payload: { email?: string; systemDir?: string }): Promise<void>;

  // macOS: 触发一次最小 AppleScript 以引出自动化授权弹窗
  triggerMacAutomationCheck(): Promise<{ ok: boolean; note?: string; error?: string }>;

  // 系统 Chrome 用户配置列表（不改动现有账号体系）
  getSystemChromeProfiles(): Promise<Array<{
    directory: string; // 例如 Default / Profile 1
    name?: string;     // 展示名称
    gaiaName?: string; // 谷歌账号名（如果能读取到）
    email?: string;    // 读取到的邮箱（如果能读取到）
    userName?: string; // user_name（如果能读取到）
    avatarUrl?: string; // 头像 URL（如果能读取到）
  }>>;

  // 系统 Chrome 用户：打开/关闭/状态
  openSystemProfiles(directories: string[], urlMap?: Record<string, string>): Promise<Record<string, number>>;
  closeSystemProfiles(directories: string[]): Promise<void>;
  getSystemProfileOpenStates(directories: string[]): Promise<Record<string, boolean>>;

  // 系统 Chrome 用户：标签/备注
  getSystemProfileMeta(directories: string[]): Promise<Record<string, { tags: string[]; note: string; badges?: string[]; thumbnails?: Array<{ id: string; data: string; label?: string }> }>>;
  setSystemProfileMeta(payload: { directory: string; tags?: string[]; note?: string; badges?: string[]; thumbnails?: Array<{ id: string; data: string; label?: string }> }): Promise<void>;
  getSystemProfileExtensions(directories: string[]): Promise<Record<string, { id: string; name: string; version: string; path: string; icon?: string; installTime?: string }[]>>;

  // 样式中心窗口（独立）
  openStyleCenterWindow(): Promise<boolean>;

  // 批量复制浏览器数据
  getProfileBookmarks(email: string): Promise<{ path: string; count: number; bookmarks: { id: string; title: string; url: string; folder: string }[] }>;
  getProfileExtensions(email: string): Promise<{ id: string; name: string; version: string; path: string; icon?: string; installTime?: string }[]>;
  replicateBrowserData(payload: {
    sourceEmail: string;
    targetEmails: string[];
    options: {
      bookmarks: boolean;
      preferences: boolean;
      extensions: string[]; // extension IDs
      extensionData: boolean;
      selectedBookmarkIds?: string[];
    };
  }): Promise<{ email: string; success: boolean; error?: string }[]>;

  // 批量安装本地插件
  selectLocalExtensionFolder(): Promise<{ id: string; name: string; version: string; path: string; icon?: string } | null>;
  batchInstallLocalExtension(payload: {
    sourcePath: string;
    targetEmails: string[];
  }): Promise<{ email: string; success: boolean; error?: string }[]>;

  // 按 profile 名称读取/复制插件（批量复制插件）
  getExtensionsByProfile(profile: string): Promise<any[]>;
  copyExtensionsToProfile(
    ext_list: any,
    template_profile: string,
    targetProfiles: string[],
    needCopyExtData?: boolean,
  ): Promise<void>;

  // 浏览器历史记录
  getBrowserHistory(payload: {
    email: string;
    limit?: number;
    offset?: number;
    search?: string;
    startDate?: string;
    endDate?: string;
    domain?: string;
  }): Promise<Array<{
    id: number;
    url: string;
    title: string;
    visitCount: number;
    lastVisitTime: string;
    lastVisitTimestamp: number;
  }>>;
  getBrowserHistoryStats(email: string): Promise<{
    totalUrls: number;
    totalVisits: number;
    topDomains: { domain: string; count: number }[];
    recentHours24: number;
    latestVisitTime: string | null;
    latestVisitTimestamp: number | null;
  } | null>;
  getBrowserHistorySummary(email: string): Promise<{
    totalUrls: number;
    latestVisitTimestamp: number | null;
  } | null>;
  searchAllAccountsHistory(payload: {
    emails: string[];
    searchTerm: string;
    limit?: number;
  }): Promise<Array<{ email: string; entry: { url: string; title: string; lastVisitTime: string } }>>;

  // 使用记录
  getUsageRecords(payload?: {
    accountId?: number;
    email?: string;
    action?: string;
    group?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
    offset?: number;
  }): Promise<Array<{
    id: string;
    accountId: number;
    email: string;
    action: string;
    timestamp: number;
    group: string;
    duration?: number;
    loginType?: string;
    error?: string;
  }>>;
  getUsageStats(payload?: { accountId?: number; email?: string }): Promise<{
    totalOpens: number;
    totalDuration: number;
    lastOpenTime: number | null;
    lastCloseTime: number | null;
    opensByGroup: Record<string, number>;
    opensByDay: { date: string; count: number }[];
  }>;
  getTodayUsageStats(): Promise<{
    totalOpens: number;
    uniqueAccounts: number;
    totalDuration: number;
  }>;
  getRecentlyActiveAccounts(limit?: number): Promise<Array<{
    email: string;
    lastOpen: number;
    openCount: number;
  }>>;

  // 系统浏览器书签（全量读取所有已安装浏览器的书签）
  scanSystemBrowserBookmarks(): Promise<Array<{
    browser: string;
    profile?: string;
    profileName?: string;
    accountEmail?: string;
    accountAvatar?: string;
    bookmarkCount: number;
    bookmarks: Array<{
      name: string;
      url: string;
      folder: string;
      dateAdded?: number;
    }>;
  }>>;
  detectInstalledBrowsers(): Promise<Array<{
    name: string;
    profiles: number;
    hasBookmarks: boolean;
  }>>;
  // 应用管理的账号浏览器书签（自定义路径下的 Profiles）
  scanAccountBrowserBookmarks(): Promise<Array<{
    browser: string;
    profile?: string;
    profileName?: string;
    accountEmail?: string;
    accountAvatar?: string;
    bookmarkCount: number;
    bookmarks: Array<{
      name: string;
      url: string;
      folder: string;
      dateAdded?: number;
    }>;
  }>>;
  /** 在指定浏览器 profile 中打开 URL */
  openUrlInBrowserProfile(url: string, browser?: string, profileDir?: string): Promise<boolean>;
  /** 在指定浏览器 profile 书签文件中删除一个书签 */
  deleteBookmarkInBrowserProfile(payload: {
    url: string;
    name?: string;
    browser?: string;
    profileDir?: string;
    folderPath?: string;
  }): Promise<{ ok: boolean; removed: number; reason?: string; filePath?: string }>;
  /** 从 userData 文件加载书签存储 */
  loadBookmarkStore(): Promise<{ bookmarks: any[]; categories: any[]; counter: number } | null>;
  /** 将书签存储写入 userData 文件 */
  saveBookmarkStore(data: { bookmarks: any[]; categories: any[]; counter: number }): Promise<boolean>;
  /** 开始监听浏览器书签文件变化 */
  startWatchBrowserBookmarks(): Promise<boolean>;
  /** 停止监听浏览器书签文件变化 */
  stopWatchBrowserBookmarks(): Promise<boolean>;

  // 分组与分组网址同步
  syncGroups(groups: string[]): Promise<boolean>;
  getGroups(): Promise<string[]>;
  syncGroupUrls(map: Record<string, string>): Promise<boolean>;
  getGroupUrls(): Promise<Record<string, string>>;
  getPresetOpenLinks(): Promise<Array<{ id: string; name: string; url: string }>>;
  syncPresetOpenLinks(links: Array<{ id: string; name: string; url: string }>): Promise<boolean>;

  // Flow 批量（浏览器轮换池）
  flowPoolGetState(): Promise<FlowPoolState>;
  flowPoolGetVkBatchGroups(): Promise<string[]>;
  flowPoolGetVkBatches(): Promise<Array<{ path: string; name: string; groups: string[] }>>;
  flowPoolBindTaskOutputFolder(): Promise<{ canceled: boolean; folder?: string }>;
  flowPoolOrganizeTaskMedia(execute?: boolean, sourceRoot?: string): Promise<{ count: number; moved: number; root: string; total: number }>;
  flowPoolUpdateSettings(patch: Partial<FlowPoolSettings>): Promise<FlowPoolSettings>;
  flowPoolPickFolder(kind: 'material' | 'output'): Promise<string | null>;
  flowPoolOpenFolder(kind: 'material' | 'output' | 'output_batch'): Promise<string>;
  flowPoolNewBatchFolder(): Promise<{ batchSubdir: string; fullPath: string }>;
  flowPoolOrganizeOutputDir(): Promise<{ movedFolders: number; batchSubdir: string; fullPath: string }>;
  flowPoolSetReplaceOld(ids: string[], value: boolean): Promise<void>;
  flowPoolSetRows(rows: Array<{ imageName: string; groupName: string; prompt: string; spokenScript?: string }>, mode: 'replace' | 'append'): Promise<{ added: number; total: number }>;
  flowPoolDeleteRows(ids: string[]): Promise<void>;
  flowPoolFindAssets(pickFolder?: boolean): Promise<{ found: number; missing: number; indexed: number; canceled?: boolean; dir?: string }>;
  flowPoolRefreshImages(): Promise<{ updated: number }>;
  flowPoolCheckGenerated(chooseFolder?: boolean): Promise<{ generated: number; canceled?: boolean; ambiguous?: number; folder?: string }>;
  flowPoolResetRows(ids: string[] | null, onlyFailed: boolean): Promise<{ reset: number }>;
  flowPoolCancelRegenerate(ids?: string[] | null): Promise<{ restored: number }>;
  flowPoolMarkProblemRows(
    rows: Array<{
      imageName?: string;
      groupName?: string;
      prompt?: string;
      spokenScript?: string;
      suiteName?: string;
      keepExistingPrompt?: boolean;
    }>,
    opts?: { appendUnmatched?: boolean; autoStart?: boolean; fromStart?: boolean },
  ): Promise<{
    matchedIds: string[];
    addedIds: string[];
    matchedCount: number;
    addedCount: number;
    updatedPromptCount: number;
    updatedImageCount: number;
    unmatchedCount: number;
  }>;
  flowPoolVisualReviewScan(customDir?: string, onlyCurrentTasks?: boolean, includeOldVersions?: boolean): Promise<{
    rootDir: string;
    batchName: string;
    files: Array<{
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
    }>;
    statuses: Record<string, 'pass' | 'usable' | 'reject'>;
    filteredToCurrentTasks?: boolean;
    matchedTaskCount?: number;
    totalInDirCount?: number;
  }>;
  flowPoolPickReviewFolder(defaultDir?: string): Promise<string | null>;
  flowPoolVisualReviewSave(payload: {
    rootDir?: string;
    batchName?: string;
    statuses: Record<string, string>;
  }): Promise<{ reviewPath: string; batchName: string; skipped?: boolean }>;
  flowPoolVisualReviewMove(payload: {
    rootDir?: string;
    batchName?: string;
    statuses: Record<string, string>;
    mode: 'selected' | 'reject';
    preserveHierarchy?: boolean;
    groupKey?: string;
  }): Promise<{ movedCount: number; statuses: Record<string, 'pass' | 'usable' | 'reject'>; batchName: string }>;
  flowPoolUpdateRowFromReview(payload: {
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
  }): Promise<{ ok: boolean; row: any }>;
  flowPoolSplitRow(payload: {
    sourceRowId: string;
    imagePath?: string;
    imageName?: string;
    groupName?: string;
    prompt?: string;
    sourcePrompt?: string;
    autoStart?: boolean;
    fromStart?: boolean;
  }): Promise<{ ok: boolean; newRow: any; sourceRow: any }>;
  flowPoolPickRowImage(payload?: {
    rowId?: string;
    currentImagePath?: string;
  }): Promise<{ canceled: boolean; imagePath?: string; imageName?: string; uploadName?: string }>;
  flowPoolListSiblingImages(payload?: {
    imagePath?: string;
    groupName?: string;
  }): Promise<Array<{ path: string; name: string }>>;
  flowPoolSetRowReviewStatus(
    rowIds: string[],
    status?: 'pass' | 'usable' | 'reject' | null,
  ): Promise<{ updated: number }>;
  flowPoolOpenAccountManual(payload: {
    accountId?: number;
    email?: string;
  }): Promise<{ ok: boolean; email: string; alreadyOpen?: boolean; message: string }>;
  flowPoolPushToVideoKit(payload?: {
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
  }): Promise<{
    ok: boolean;
    received?: boolean;
    receiptMessage?: string;
    delivery: 'http' | 'file-bridge' | 'launched';
    launched?: boolean;
    launchedTarget?: string;
    alreadyRunning?: boolean;
    suiteCount: number;
    clipCount: number;
    rowCount: number;
    outputDir: string;
    folders: string[];
  }>;
  flowPoolGetVkBridgeStatus(): Promise<{
    connected: boolean;
    mode?: 'dev' | 'packaged';
    port?: number;
    taskCount?: number;
    hedraPort: number;
    instances?: Array<{
      instanceId: string;
      mode: 'dev' | 'packaged';
      port?: number;
      taskCount?: number;
      taskNames?: string[];
      label: string;
    }>;
  }>;
  flowPoolFlipRows(ids: string[], flip: boolean, rerun: boolean): Promise<{ count: number }>;
  flowPoolStart(fromStart?: boolean, targetRowIds?: string[] | null): Promise<{ ok: boolean }>;
  flowPoolStartSelected(ids: string[], mode: 'supplement' | 'regenerate', fromStart?: boolean): Promise<{ ok: boolean; count: number }>;
  flowPoolPause(): Promise<void>;
  flowPoolResume(): Promise<void>;
  flowPoolStop(stopAll?: boolean): Promise<void>;
  flowPoolSwitchTaskTab(tabId: string): Promise<FlowPoolState>;
  flowPoolAddTaskTab(name?: string): Promise<FlowPoolState>;
  flowPoolRenameTaskTab(tabId: string, name: string): Promise<FlowPoolState>;
  flowPoolDeleteTaskTab(tabId: string): Promise<FlowPoolState>;
  flowPoolSkipAccount(accountId: number): Promise<void>;
  flowPoolSkipAndMark(
    target: { accountId?: number; pid?: number; email?: string },
    opts?: { markAbnormal?: boolean; uncheckFromPool?: boolean; reason?: string },
  ): Promise<{ ok: boolean; email?: string; accountId?: number; abnormalCount?: number; unchecked?: boolean; message: string }>;
  flowPoolAckAlert(): Promise<void>;
  flowPoolClearAccountProject(accountId: number | number[]): Promise<void>;
  flowPoolClearCooldown(accountId: number | number[]): Promise<void>;
  flowPoolMarkAbnormal(accountId: number | number[], mode: 'inc' | 'clear'): Promise<{ count: number }>;
  flowPoolOpenPath(path: string): Promise<void>;
  flowPoolReadClipboard(): Promise<{ html: string; text: string }>;
  flowPoolWriteClipboard(payload: { text: string; html?: string }): Promise<{ ok: boolean }>;
  flowPoolCopyImageToClipboard(imagePath: string): Promise<{ ok: boolean; name: string; path: string }>;

  // Muse 群控
  musePoolGetState(): Promise<MusePoolState>;
  musePoolRefresh(): Promise<MusePoolState>;
  musePoolUpdateSettings(patch: Partial<MusePoolSettings>): Promise<MusePoolState>;
  musePoolSetEmployeeName(payload: { key: string; employeeName: string }): Promise<MusePoolState>;
  musePoolSaveQuickTemplates(templates: string[]): Promise<MusePoolState>;
  musePoolSaveGroup(payload: {
    id?: string;
    name: string;
    memberKeys?: string[];
    switchToGroup?: boolean;
  }): Promise<MusePoolState>;
  musePoolDeleteGroup(groupId: string): Promise<MusePoolState>;
  musePoolAssignWorkersGroup(payload: { keys: string[]; groupId: string }): Promise<MusePoolState>;
  musePoolClearGroupSentLogs(groupId: string): Promise<MusePoolState>;
  musePoolSendMessages(payload: {
    items: Array<{ key: string; text: string; images?: MuseImageAttachment[] }>;
    options?: {
      staggerEnabled?: boolean;
      staggerMs?: number;
      groupId?: string;
      logText?: string;
      imageCount?: number;
    };
  }): Promise<MuseSendResultItem[]>;
  musePoolPickImages(): Promise<MusePickedImageItem[]>;
  musePoolRespondApproval(payload: {
    keys: string[];
    decision: 'allow' | 'reject';
  }): Promise<{
    okCount: number;
    results: Array<{ key: string; employeeName: string; ok: boolean; buttonText?: string; error?: string }>;
  }>;
  musePoolStopTasks(keys: string[]): Promise<{ stopped: number }>;
  musePoolFocusWindow(key: string): Promise<{ ok: boolean; error?: string }>;
  musePoolOpenAccounts(accountIds: number[]): Promise<{ opened: number }>;
  musePoolOpenWorkers(
    payload: string[] | { keys: string[]; groupId?: string },
  ): Promise<{ opened: number; stopped?: boolean }>;
  musePoolReloadWorkers(
    payload: string[] | { keys: string[]; groupId?: string },
  ): Promise<{ reloaded: number; stopped?: boolean }>;
  musePoolCloseWorkers(
    payload: string[] | { keys: string[]; groupId?: string },
  ): Promise<{ closed: number; stopped?: boolean }>;
  musePoolCancelBatchJob(groupId?: string): Promise<{ cancelled: boolean }>;
  musePoolForgetWorker(key: string): Promise<MusePoolState>;
  musePoolOpenExternalUrl(url: string): Promise<void>;
  musePoolSaveScheduledTask(input: MuseScheduledTaskInput): Promise<MusePoolState>;
  musePoolToggleScheduledTask(payload: { id: string; enabled: boolean }): Promise<MusePoolState>;
  musePoolDeleteScheduledTask(id: string): Promise<MusePoolState>;
  musePoolRunScheduledTaskNow(id: string): Promise<{
    state: MusePoolState;
    okCount: number;
    totalCount: number;
  }>;
  musePoolPreviewSheetSync(payload?: { sheetUrl?: string }): Promise<MuseSheetSyncPreview>;
  musePoolUpdateAutoAssignConfig(patch: Partial<MuseAutoAssignConfig>): Promise<MusePoolState>;
  musePoolStartAutoAssign(payload: {
    targetKeys: string[];
    config?: Partial<MuseAutoAssignConfig>;
  }): Promise<{ started: boolean; message?: string; state: MusePoolState }>;
  musePoolStopAutoAssign(payload?: { skipSlotKey?: string }): Promise<MusePoolState>;
  musePoolUpdateBatchSendConfig(patch: Partial<MuseBatchSendConfig>): Promise<MusePoolState>;
  musePoolStartBatchSend(payload: {
    targetKeys: string[];
    targetEmails?: string[];
    targetEmployeeIds?: string[];
    softwareCategory?: string;
    softwareCategories?: string[];
    text: string;
    images?: MuseImageAttachment[];
    groupId?: string;
    config?: Partial<MuseBatchSendConfig>;
  }): Promise<{ started: boolean; message?: string; state: MusePoolState }>;
  musePoolStopBatchSend(payload?: { skipSlotKey?: string }): Promise<MusePoolState>;
  musePoolRetryBatchSend(): Promise<{ started: boolean; message?: string; state: MusePoolState }>;
  /** 员工卡片执行记录（展开时获取） */
  musePoolGetTaskHistory(key: string): Promise<Array<MuseTaskRecord & { fullText?: string }>>;
  /** 重发：已开窗的直接发，未开窗的走滑窗（发完就走） */
  musePoolResendTasks(payload: { keys: string[]; runId?: string }): Promise<{ started: boolean; message: string }>;
  musePoolResolvePendingVerify(payload: {
    key: string;
    action: 'confirm_lock' | 'release';
  }): Promise<MusePoolState>;

  // Muse 批量邀请码池与邀约码收集管理
  museInviteGetState(): Promise<MuseInvitePoolState>;
  museInviteAddCodes(payload: {
    rawText: string;
    maxUses?: number;
  }): Promise<{ added: number; skipped: number; state: MuseInvitePoolState }>;
  museInviteRemoveCode(code: string): Promise<MuseInvitePoolState>;
  museInviteUpdateMaxUses(payload: {
    code?: string;
    maxUses: number;
  }): Promise<MuseInvitePoolState>;
  museInviteClearExhausted(): Promise<MuseInvitePoolState>;
  museInviteResetAccounts(emails: string[]): Promise<MuseInvitePoolState>;
  museInviteRemoveCollected(code: string): Promise<MuseInvitePoolState>;
  museInviteClearCollected(): Promise<MuseInvitePoolState>;
  museInviteTransferCollectedToPool(payload?: {
    maxUses?: number;
  }): Promise<{ added: number; skipped: number; updated: number; state: MuseInvitePoolState }>;
};

export type MainMessage = {
  widgetLinksChange(): void;
  //  前端显示消息
  showMessage(type: keyof typeof message, msg: string): void;
  //  告诉前端有新的错误信息（logger）
  haveNewError(): void;

  reloadTasks(): void;

  // 通知前端账号数据有变化
  accountDataChange(): void;

  // 通知前端某个账号的标签、备注或用途标识有变化
  accountMetaChange(id?: number): void;

  // 通知前端全局分组发生变化
  groupsChange(groups?: string[]): void;

  /** 浏览器书签文件发生变化 */
  bookmarkFileChanged(): void;

  /** Flow 批量：状态变化 */
  flowPoolStateChange(state: FlowPoolState): void;
  /** Flow 批量：连续失败报警 */
  flowPoolAlert(alert: FlowPoolAlert): void;

  /** Muse 群控：状态变化 */
  musePoolStateChange(state: MusePoolState): void;

  /** Muse 邀请码池状态变化 */
  museInvitePoolChange(state: MuseInvitePoolState): void;

  /** Mini 浏览器悬浮窗：打开/关闭或自动弹出开关变化 */
  miniSwitcherStateChange(state: { open: boolean; autoOpen: boolean }): void;
};
