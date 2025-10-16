import { ChromeBookmarks } from '@main/helpers/bookmarksTemplate';
import { AccountMeta } from '@main/helpers/metaStore';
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
  (path: string): Promise<boolean>;

  runAccountsByIDs(ids: number[], type: 'google' | 'email' | 'gmail' | 'flow' | 'heygen'): Promise<void>;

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

  // 标签/备注
  getAccountMeta(ids: number[]): Promise<Record<number, AccountMeta>>;
  setAccountMeta({
    id,
    tags,
    note,
  }: {
    id: number;
    tags?: string[];
    note?: string;
  }): Promise<string>;

  // 打开/关闭/获取状态
  openBrowsersByIds(ids: number[], urlMap?: Record<number, string>): Promise<number[]>;
  closeBrowsersByIds(ids: number[]): Promise<void>;
  getBrowserOpenStates(ids: number[]): Promise<Record<number, boolean>>;
  getProfileReadyStates(ids: number[]): Promise<Record<number, boolean>>;

  // 删除账号
  deleteAccountsAndProfiles(
    ids: number[],
  ): Promise<{ removed: number; errors: Array<{ id: number; error: string }> }>;

  // 小工具
  // 写入内容到剪贴板
  writeToClipboard(str: string) : Promise<void>;

  // 设置：窗口自动排列
  getAppSettings(): Promise<{
    chromeExecutablePath: string;
    runFlag: boolean;
    autoArrange?: boolean;
    gridCols?: number;
    gridRows?: number;
    baseDataPath?: string;
  }>;
  updateAppSettings(payload: Partial<{
    chromeExecutablePath: string;
    runFlag: boolean;
    autoArrange?: boolean;
    gridCols?: number;
    gridRows?: number;
    baseDataPath?: string;
  }>): Promise<void>;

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
  getSystemProfileMeta(directories: string[]): Promise<Record<string, { tags: string[]; note: string }>>;
  setSystemProfileMeta(payload: { directory: string; tags?: string[]; note?: string }): Promise<void>;

  // 样式中心窗口（独立）
  openStyleCenterWindow(): Promise<boolean>;
};

export type MainMessage = {
  //  前端显示消息
  showMessage(type: keyof typeof message, msg: string): void;
  //  告诉前端有新的错误信息（logger）
  haveNewError(): void;

  reloadTasks(): void;

  // 通知前端账号数据有变化
  accountDataChange(): void;
};
