import { ChromeBookmarks } from '@main/helpers/bookmarksTemplate';
import { AccountMeta } from '@main/helpers/metaStore';
import type { FlowPoolAccountSnapshot, FlowPoolAlert, FlowPoolSettings, FlowPoolState } from '@main/flowPool/types';
import type {
  MuseArchiveKind,
  MuseAutoAssignConfig,
  MuseBatchSendConfig,
  MuseImageAttachment,
  MusePatrolConfig,
  MusePickedImageItem,
  MusePoolSettings,
  MusePoolState,
  MuseScheduledTaskInput,
  MuseSendResultItem,
  MuseSheetSyncPreview,
  MuseTaskRecord,
  MuseWorkerCard,
} from '@main/musePool/types';
import type { MuseInvitePoolState } from '@main/modules/MuseInviteStore';
import type { FocusGuardStatus } from '@main/helpers/focusGuard';
import type { FirefoxPoolSettings, FirefoxPoolState } from '@main/firefoxPool/types';
import type { FirefoxBatchSignupConfig, FirefoxBatchSignupState } from '@main/firefoxPool/batchSignup';
import type {
  AuthSheetMonitorConfig,
  AuthSheetMonitorState,
  DesktopPetSettings,
  DesktopPetState,
} from '@main/musePool/authSheetTypes';
import type { FbBanCheckProgress, FbBanCheckRecord } from '@main/modules/FbBanEmailChecker';
import type { MuseCloudLinkRecord } from '@main/modules/MuseCloudLinkStore';
import type { EnableDevModeSummary } from '@main/modules/ChromeDevModeEnabler';
import type {
  BatchInstallExtensionProgress,
  BatchInstallExtensionSummary,
} from '@main/modules/ChromeExtensionBatchInstaller';
import type { PasswordBackupBatch } from '@main/modules/PasswordBackupStore';
import { message } from 'antd';

export type RenderMessage = {
  //  打开一个浏览器地址
  openLink(link: string): Promise<void>;
  //  新建独立副窗口（双开/多开视图，共享同一套数据库与后端服务）
  openSecondaryWindow(payload?: {
    route?: string;
  }): Promise<{ ok: boolean; windowId?: number; seq?: number; count?: number; error?: string }>;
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
      | 'google_2fa'
      | 'google_pwd'
      | 'email'
      | 'gmail'
      | 'firefox_gmail'
      | 'outlook'
      | 'flow'
      | 'heygen'
      | 'heygen_email'
      | 'dreamina'
      | 'dreamina_G'
      | 'hailuo_G'
      | 'dola_G'
      | 'runninghub'
      | 'runninghub_G'
      | 'grok'
      | 'grok_G'
      | 'kling_G'
      | 'minimax_audio_G'
      | 'elevenlabs'
      | 'elevenlabs_G'
      | 'vidu'
      | 'vidu_G'
      | 'pixverse'
      | 'pixverse_G'
      | 'byteplus'
      | 'byteplus_G'
      | 'runway'
      | 'runway_G'
      | 'colossyan'
      | 'colossyan_G'
      | 'chatgpt'
      | 'chatgpt_G'
      | 'leonardo'
      | 'leonardo_G'
      | 'muse'
      | 'muse_invite'
      | 'muse_connect'
      | 'muse_disconnect'
      | 'muse_collect'
      | 'muse_privacy'
      | 'muse_reset',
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
      autoCloseAfterDisconnect?: boolean;
      forceReCollect?: boolean;
      autoCloseAfterCollect?: boolean;
      autoCloseAfterPrivacy?: boolean;
      autoCloseAfterReset?: boolean;
      resetAgentName?: string;
      resetBrowserEngine?: 'chrome' | 'firefox';
      newPassword?: string;
      newPasswordMap?: Record<string, string>;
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
  renameAccountGroup(oldName: string, newName: string): Promise<{ count: number; groups: string[]; groupUrls: Record<string, string> }>;
  deleteAccountGroup(groupNames: string | string[]): Promise<{ count: number; groups: string[]; groupUrls: Record<string, string> }>;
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
  openBrowsersByIds(
    ids: number[],
    urlMap?: Record<number, string>,
    forceEngine?: 'chrome' | 'firefox',
  ): Promise<number[]>;
  closeBrowsersByIds(ids: number[], forceEngine?: 'chrome' | 'firefox'): Promise<void>;
  stopRunningTasks(ids: number[]): Promise<void>;

  // 焦点保安（macOS）：防止后台账号浏览器抢占焦点
  focusGuardStatus(): Promise<FocusGuardStatus>;
  focusGuardPause(minutes: number): Promise<FocusGuardStatus>;
  resetAccountStatus(ids: number[]): Promise<void>;
  getBrowserOpenStates(ids: number[]): Promise<Record<number, boolean>>;
  getBrowserEngineOpenStates(ids: number[]): Promise<Record<number, { chrome: boolean; firefox: boolean }>>;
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

  // 安全清理所有账号 Chrome 纯临时缓存（不触碰密码/Cookie/登录态/插件）
  cleanAllAccounts(params?: { clearAll?: boolean }): Promise<{
    statistics: Record<string, number>;
    size: number;
    failedNames: string[];
    scannedCount: number;
  }>;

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
  syncGroups(groups: string[], options?: { allowEmpty?: boolean }): Promise<boolean>;
  getGroups(): Promise<string[]>;
  syncGroupUrls(map: Record<string, string>, options?: { replace?: boolean }): Promise<boolean>;
  getGroupUrls(): Promise<Record<string, string>>;
  getPresetOpenLinks(): Promise<Array<{ id: string; name: string; url: string }>>;
  syncPresetOpenLinks(links: Array<{ id: string; name: string; url: string }>): Promise<boolean>;

  // Flow 批量（浏览器轮换池）
  flowPoolGetState(): Promise<FlowPoolState>;
  flowPoolGetAccountSnapshot(): Promise<FlowPoolAccountSnapshot>;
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
  flowPoolSetRows(
    rows: Array<{
      imageName: string;
      endImageName?: string;
      extraImageNames?: string[];
      mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES';
      groupName: string;
      prompt: string;
      spokenScript?: string;
    }>,
    mode: 'replace' | 'append',
    opts?: { keepOldVideo?: boolean; preserveSpokenScript?: boolean; promptNote?: string },
  ): Promise<{ added: number; total: number }>;
  flowPoolDeleteRows(ids: string[]): Promise<void>;
  flowPoolFindAssets(pickFolder?: boolean): Promise<{ found: number; missing: number; indexed: number; canceled?: boolean; dir?: string }>;
  flowPoolRefreshImages(): Promise<{ updated: number }>;
  flowPoolCheckGenerated(chooseFolder?: boolean): Promise<{ generated: number; canceled?: boolean; ambiguous?: number; folder?: string }>;
  flowPoolResetRows(ids: string[] | null, onlyFailed: boolean): Promise<{ reset: number }>;
  flowPoolCancelRegenerate(ids?: string[] | null): Promise<{ restored: number }>;
  flowPoolMarkProblemRows(
    rows: Array<{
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
  }): Promise<{ ok: boolean; row: any }>;
  flowPoolSwitchPromptVersion(payload: {
    rowId: string;
    version: number;
    markRegen?: boolean;
    autoStart?: boolean;
    keepOldVideo?: boolean;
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
    slot?: 'primary' | 'end';
  }): Promise<{ canceled: boolean; imagePath?: string; imageName?: string; uploadName?: string; slot?: 'primary' | 'end' }>;
  flowPoolSetRowEndImageByName(
    rowId: string,
    endImageName: string,
  ): Promise<{ endImageName?: string; endImagePath?: string; endUploadName?: string; matched?: boolean; ok?: boolean }>;
  flowPoolClearRowEndImage(rowId: string): Promise<{ ok: boolean }>;
  flowPoolSwapRowImages(rowId: string): Promise<{ ok: boolean }>;
  flowPoolSetRowsMode(
    ids: string[],
    mode?: 'VIDEO_FRAMES' | 'VIDEO_REFERENCES' | null,
  ): Promise<{ count: number }>;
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
  flowPoolFlipRows(ids: string[], flip: boolean, rerun: boolean, target?: 'primary' | 'end' | 'both'): Promise<{ count: number }>;
  flowPoolStart(fromStart?: boolean, targetRowIds?: string[] | null): Promise<{ ok: boolean }>;
  flowPoolStartSelected(ids: string[], mode: 'supplement' | 'regenerate', fromStart?: boolean): Promise<{ ok: boolean; count: number }>;
  flowPoolPause(): Promise<void>;
  flowPoolResume(): Promise<void>;
  flowPoolStop(stopAll?: boolean): Promise<void>;
  flowPoolSwitchWorkbenchKind(kind: 'video' | 'image' | 'gpt_image' | 'dola_video' | 'rh_video'): Promise<FlowPoolState>;
  flowPoolSwitchTaskTab(tabId: string): Promise<FlowPoolState>;
  flowPoolAddTaskTab(name?: string, kind?: 'video' | 'image' | 'gpt_image' | 'dola_video' | 'rh_video'): Promise<FlowPoolState>;
  flowPoolPickAudio(payload?: { rowId?: string; currentAudioPath?: string }): Promise<{ canceled: boolean; audioPath?: string; audioName?: string }>;
  flowPoolRenameTaskTab(tabId: string, name: string): Promise<FlowPoolState>;
  flowPoolMoveTaskTab(tabId: string, direction: number): Promise<FlowPoolState>;
  flowPoolDeleteTaskTab(tabId: string): Promise<FlowPoolState>;
  flowPoolSkipAccount(accountId: number): Promise<void>;
  flowPoolSkipAndMark(
    target: { accountId?: number; pid?: number; email?: string },
    opts?: { markAbnormal?: boolean; uncheckFromPool?: boolean; reason?: string },
  ): Promise<{ ok: boolean; email?: string; accountId?: number; abnormalCount?: number; unchecked?: boolean; message: string }>;
  flowPoolAckAlert(): Promise<void>;
  flowPoolClearAccountProject(accountId: number | number[]): Promise<void>;
  flowPoolClearCooldown(accountId: number | number[]): Promise<void>;
  flowPoolForceUseAccounts(accountId: number | number[]): Promise<{ count: number }>;
  flowPoolMarkAbnormal(accountId: number | number[], mode: 'inc' | 'clear'): Promise<{ count: number }>;
  flowPoolOpenPath(path: string): Promise<void>;
  flowPoolFirefoxStatus(): Promise<FlowPoolState['firefoxFlowStatus']>;
  flowPoolFirefoxLaunch(focus?: boolean): Promise<{ ok: boolean; status: FlowPoolState['firefoxFlowStatus'] }>;
  flowPoolFirefoxClose(): Promise<{ ok: boolean; status: FlowPoolState['firefoxFlowStatus'] }>;
  flowPoolFirefoxOpenAccount(accountId: number): Promise<{ ok: boolean; email: string; containerName: string; tabId: number }>;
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
  musePoolUpdateSoftwareGroup(payload: {
    keys: string[];
    groupName?: string;
    mode: 'replace' | 'toggle' | 'clear';
    createIfMissing?: boolean;
  }): Promise<{ state: MusePoolState; updatedCount: number; skippedNoAccountCount: number }>;
  musePoolSetArchiveStatus(payload: {
    keys: string[];
    kind: MuseArchiveKind | null;
    note?: string;
    syncSoftwareGroup?: string;
    closeBrowsers?: boolean;
  }): Promise<{ state: MusePoolState; affectedCount: number; closedCount: number }>;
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
  musePoolForgetWorker(payload: string | { key: string; releaseEmployeeId?: boolean }): Promise<MusePoolState>;
  musePoolRemoveMembers(payload: {
    keys: string[];
    mode: 'group_only' | 'forget_member';
    releaseEmployeeId?: boolean;
  }): Promise<MusePoolState>;
  musePoolListRememberedWorkers(): Promise<MuseWorkerCard[]>;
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
  /** 自动机器人值班轮巡（分批打开 + 驻留点允许 + 到时间间隔结束才关窗） */
  musePoolUpdatePatrolConfig(patch: Partial<MusePatrolConfig>): Promise<MusePoolState>;
  musePoolStartPatrol(payload: {
    targetKeys: string[];
    targetEmails?: string[];
    targetEmployeeIds?: string[];
    softwareCategory?: string;
    softwareCategories?: string[];
    groupId?: string;
    config?: Partial<MusePatrolConfig>;
  }): Promise<{ started: boolean; message?: string; state: MusePoolState }>;
  musePoolControlPatrol(payload: {
    action: 'stop' | 'pause' | 'resume' | 'next_wave_now';
    closeCurrentWave?: boolean;
  }): Promise<MusePoolState>;
  /** 员工卡片执行记录（展开时获取） */
  musePoolGetTaskHistory(key: string): Promise<Array<MuseTaskRecord & { fullText?: string }>>;
  /** 重发：已开窗的直接发，未开窗的走滑窗（发完就走） */
  musePoolResendTasks(payload: { keys: string[]; runId?: string }): Promise<{ started: boolean; message: string }>;
  /** AI 操作接口：状态 / 开关 / 重置口令 / 操作日志 */
  aiApiGetStatus(): Promise<{ enabled: boolean; port: number; maxTargetsPerCall: number }>;
  aiApiSetEnabled(payload: { enabled: boolean }): Promise<{ enabled: boolean; port: number }>;
  aiApiResetToken(): Promise<{ ok: boolean }>;
  aiApiGetLog(payload?: { limit?: number }): Promise<Array<Record<string, unknown>>>;
  /** 巡一遍：逐个在火狐窗口内切到未连上的标签页，让它连上群控 */
  musePoolPatrolConnect(payload: { keys: string[]; perTabWaitMs?: number }): Promise<{
    ok: boolean;
    message: string;
    total: number;
    alreadyConnected: number;
    connected: number;
    noComposer: string[];
    stillOffline: string[];
    noTab: string[];
  }>;
  /** 批量查询在线账号的 Muse 使用额度并保存到卡片显示（autoOpen=true 时自动打开未上线账号查完后关闭） */
  musePoolCheckQuota(payload: {
    keys: string[];
    delayMs?: number;
    autoOpen?: boolean;
    autoCloseOpened?: boolean;
    concurrency?: number;
  }): Promise<{
    ok: boolean;
    message: string;
    rateLimited: boolean;
    results: Array<{ key: string; emp: string; ok: boolean; quota?: any; error?: string }>;
  }>;
  /** 复查「🟡已发未响应」：读开着的窗口确认 Muse 是否已执行 */
  musePoolRecheckTasks(payload: { keys: string[]; runId?: string }): Promise<{
    ok: boolean;
    message: string;
    toOk: number;
    toErr: number;
    stillWarn: number;
    offline: number;
    unreadable: number;
  }>;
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

  // Firefox 多容器引擎（与 Chrome 双引擎共存，独立隔离状态）
  firefoxPoolGetState(): Promise<FirefoxPoolState>;
  firefoxPoolCheckLogin(accountId: number): Promise<{ status: 'logged_in' | 'login_required' | 'unknown'; error?: string }>;
  firefoxPoolCheckGoogleLogin(accountId: number): Promise<{ status: 'logged_in' | 'login_required' | 'unknown'; error?: string }>;
  firefoxPoolLoginGoogle(payload: {
    accountId: number;
    focusWindow?: boolean;
    closeTabAfterLogin?: boolean;
    timeoutSec?: number;
  }): Promise<{ ok: boolean; alreadyLoggedIn?: boolean; aborted?: boolean; error?: string }>;
  firefoxPoolCancelLoginGoogle(payload?: {
    accountIds?: number[];
  }): Promise<{ ok: boolean; cancelled: number }>;
  firefoxPoolUpdateSettings(patch: Partial<FirefoxPoolSettings>): Promise<FirefoxPoolState>;
  firefoxPoolAssignAccounts(payload: {
    accountIds: number[];
    targetInstanceId?: string;
    targetInstanceIds?: string[];
  }): Promise<{ assigned: number; state: FirefoxPoolState }>;
  firefoxPoolUnassignAccounts(accountIds: number[]): Promise<FirefoxPoolState>;
  firefoxPoolCreateInstance(): Promise<FirefoxPoolState>;
  firefoxPoolDeleteInstance(payload: { instanceId: string; trashProfile?: boolean }): Promise<FirefoxPoolState>;
  firefoxPoolRenameInstance(payload: { instanceId: string; name: string }): Promise<FirefoxPoolState>;
  firefoxPoolLaunchInstance(instanceId: string): Promise<{ ok: boolean; error?: string; state: FirefoxPoolState }>;
  firefoxPoolCloseInstance(instanceId: string): Promise<FirefoxPoolState>;
  firefoxPoolOpenAccountTab(payload: {
    accountId: number;
    url?: string;
    active?: boolean;
    focusWindow?: boolean;
    reuseOnlySameHost?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  firefoxPoolOpenLoginHelper(payload: {
    accountId: number;
    url?: string;
    focusWindow?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  firefoxPoolSyncMuseLogin(payload: {
    accountId: number;
    otpTimeoutSec?: number;
    focusWindow?: boolean;
    closeTabAfterLogin?: boolean;
  }): Promise<{ ok: boolean; alreadyLoggedIn?: boolean; aborted?: boolean; gmailNotLoggedIn?: boolean; error?: string }>;
  firefoxPoolCancelSyncMuseLogin(payload?: {
    accountIds?: number[];
  }): Promise<{ ok: boolean; cancelled: number }>;
  firefoxPoolCloseAccountTabs(accountIds: number[]): Promise<{ closed: number }>;
  firefoxPoolStartBatchSignup(
    config: Partial<FirefoxBatchSignupConfig>,
  ): Promise<{ ok: boolean; error?: string; state: FirefoxBatchSignupState }>;
  firefoxPoolStopBatchSignup(): Promise<FirefoxBatchSignupState>;
  firefoxPoolGetBatchSignupState(): Promise<FirefoxBatchSignupState>;
  firefoxPoolRecoverSignupContainers(payload?: {
    autoRedeemInvite?: boolean;
    allowedInviteCodes?: string[];
  }): Promise<{ ok: boolean; recovered: number; redeemed: number; details: string[]; error?: string }>;
  firefoxPoolPruneInstance(instanceId: string): Promise<{
    ok: boolean;
    unassignedAccounts: number;
    removedContainers: number;
    closedTabs: number;
    state: FirefoxPoolState;
    error?: string;
  }>;
  firefoxPoolBatchItemAction(payload: {
    index: number;
    action: 'focus_muse' | 'focus_mail' | 'resend_otp' | 'abandon';
  }): Promise<{ ok: boolean; message?: string; error?: string; state: FirefoxBatchSignupState }>;
  firefoxPoolImportExternalMuse(): Promise<{
    ok: boolean;
    imported: number;
    skipped: number;
    error?: string;
    state: FirefoxPoolState;
  }>;
  firefoxPoolRedeemUnredeemed(payload?: {
    allowedInviteCodes?: string[];
    accountIds?: number[];
  }): Promise<{ ok: boolean; total: number; redeemed: number; stillPending: number; error?: string }>;

  // 24-授权处理总表精准自动授权监控
  authSheetGetState(): Promise<AuthSheetMonitorState>;
  authSheetUpdateConfig(patch: Partial<AuthSheetMonitorConfig>): Promise<AuthSheetMonitorState>;
  authSheetScanNow(payload?: { executePending?: boolean }): Promise<AuthSheetMonitorState>;
  authSheetSelectTaskFilter(payload: {
    tab?: string;
    batch?: string;
  }): Promise<AuthSheetMonitorState>;
  authSheetTriggerRow(payload: {
    rowKey: string;
    force?: boolean;
  }): Promise<{ ok: boolean; message: string; state: AuthSheetMonitorState }>;
  authSheetMarkRowManual(payload: {
    rowKey: string;
  }): Promise<{ ok: boolean; message: string; state: AuthSheetMonitorState }>;
  authSheetMarkReportsRead(payload?: {
    reportKey?: string;
  }): Promise<AuthSheetMonitorState>;
  authSheetClearLogs(): Promise<AuthSheetMonitorState>;

  // 桌面宠物悬浮提醒窗
  petGetState(): Promise<DesktopPetState>;
  petOpen(): Promise<DesktopPetState>;
  petClose(): Promise<DesktopPetState>;
  petToggle(): Promise<DesktopPetState>;
  petDismissBubble(): Promise<DesktopPetState>;
  petShowBubble(): Promise<DesktopPetState>;
  petUpdateSettings(patch: Partial<DesktopPetSettings>): Promise<DesktopPetState>;
  petAckAlerts(alertId?: string): Promise<DesktopPetState>;
  petTestAlert(): Promise<DesktopPetState>;
  petOpenMainConsole(payload?: { openAuthModal?: boolean }): Promise<{ ok: boolean }>;

  /** 批量检测勾选账号情况（FB 封号邮件 / 邮箱登录状态 / Muse 额度，可按项勾选） */
  startFbBanCheck(payload: {
    accountIds: number[];
    concurrency?: number;
    tagName?: string;
    verificationTagName?: string;
    checkFbBan?: boolean;
    checkGmailLogin?: boolean;
    checkMuseQuota?: boolean;
  }): Promise<{ started: boolean; reason?: string }>;
  stopFbBanCheck(): Promise<boolean>;
  getFbBanCheckProgress(): Promise<FbBanCheckProgress | null>;
  getFbBanCheckHistory(): Promise<FbBanCheckRecord[]>;
  getMuseCloudLinkStatusMap(): Promise<Record<string, MuseCloudLinkRecord>>;
  enableChromeDevModeByIDs(ids: number[], opts?: { concurrency?: number }): Promise<EnableDevModeSummary>;
  pickUnpackedExtensionDir(defaultPath?: string): Promise<{
    canceled: boolean;
    path?: string;
    name?: string;
    version?: string;
    error?: string;
  }>;
  batchInstallUnpackedExtensionByIDs(
    ids: number[],
    opts: { extensionPath?: string; directConfirmDefaultDir?: boolean; concurrency?: number },
  ): Promise<BatchInstallExtensionSummary>;
  stopBatchInstallUnpackedExtension(): Promise<boolean>;
  getBatchInstallExtensionProgress(): Promise<BatchInstallExtensionProgress | null>;
  batchUpdateAccountPasswords(payload: {
    updates: Array<{ id: number; password: string }>;
    note?: string;
  }): Promise<{ updatedCount: number; batchId: string; backupFilePath: string; batch: PasswordBackupBatch }>;
  listPasswordBackups(): Promise<{ backupFilePath: string; batches: PasswordBackupBatch[] }>;
  listGoogle2FABackups(): Promise<{
    backupFilePath: string;
    records: Array<{
      ts: string;
      accountId?: number;
      email: string;
      oldSecret: string;
      newSecret: string;
      status: 'staged' | 'committed' | 'failed';
      note?: string;
      dbMatchesNew?: boolean;
      dbMatchesOld?: boolean;
    }>;
  }>;
  restorePasswordBackup(payload: {
    batchId: string;
    accountIds?: number[];
  }): Promise<{ restoredCount: number }>;
  batchUpdateAccount2FA(payload: {
    updates: Array<{ id: number; twoFactorCode: string }>;
    note?: string;
  }): Promise<{ updatedCount: number; backupFilePath: string }>;
  restoreGoogle2FABackup(payload: {
    accountId?: number;
    email?: string;
    secretToRestore: string;
    note?: string;
  }): Promise<{ restored: boolean }>;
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

  /** 账号 Chrome 插件变更（批量复制/安装后通知前端刷新插件列） */
  profileExtensionsChange(emails?: string[]): void;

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

  /** 24-授权处理总表精准自动授权：状态更新 */
  authSheetStateChange(state: AuthSheetMonitorState): void;

  /** 桌面宠物悬浮窗：状态更新 */
  petStateChange(state: DesktopPetState): void;

  /** 从桌面宠物一键唤起主控制台「24表精准授权」配置弹窗 */
  openAuthSheetModalFromPet(): void;

  /** 批量检测 FB 封号邮件进度更新 */
  fbBanCheckProgress(progress: FbBanCheckProgress): void;

  /** Muse / Google 云端关联状态更新 */
  museCloudLinkChange(): void;
};
