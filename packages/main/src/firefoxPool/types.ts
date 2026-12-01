export interface FirefoxPoolSettings {
  /** 总开关：关闭时全软件（账号页 + Muse 工作台）100% 走原独立 Chrome，绝不自动拉起 Firefox */
  enabled: boolean;
  /** 自定义 Firefox 可执行文件路径（为空时自动优先识别 Firefox Developer Edition） */
  firefoxExecutablePath?: string;
  /** 每个 Firefox 实例最多分配多少个账号容器（默认 35，可自定义 5~120） */
  maxAccountsPerBrowser: number;
}

export interface FirefoxAccountBinding {
  accountId: number;
  email: string;
  ffInstanceId: string;
  containerName: string;
  cookieStoreId?: string;
  assignedAt: number;
  /** 最近一次确认该火狐容器已登录 Muse (hatch_sess) 的时间戳 */
  museSyncedAt?: number;
  museLoginStatus?: 'logged_in' | 'login_required' | 'unknown';
  museLoginCheckedAt?: number;
  /** 最近一次确认该火狐容器已登录 Google / Gmail 邮箱的时间戳（与 Muse 同步登录严格区分） */
  googleLoggedInAt?: number;
  googleLoginStatus?: 'logged_in' | 'login_required' | 'unknown';
  googleLoginCheckedAt?: number;
}

export interface FirefoxInstanceRecord {
  id: string;
  name: string;
  profileDir: string;
  createdAt: number;
}

export interface FirefoxLiveTabInfo {
  tabId: number;
  windowId: number;
  cookieStoreId: string;
  containerName: string;
  url: string;
  title: string;
  active: boolean;
  discarded?: boolean;
}

export interface FirefoxLiveContainerInfo {
  cookieStoreId: string;
  name: string;
  color?: string;
  icon?: string;
  hasMuseSession?: boolean;
  hasGoogleSession?: boolean;
}

export interface FirefoxInstanceInfo {
  id: string;
  name: string;
  profileDir: string;
  running: boolean;
  pid?: number;
  controllerConnected: boolean;
  controllerClientId?: string;
  assignedCount: number;
  onlineTabCount: number;
  containers: FirefoxLiveContainerInfo[];
  tabs: FirefoxLiveTabInfo[];
}

export interface FirefoxPoolData {
  settings: FirefoxPoolSettings;
  instances: FirefoxInstanceRecord[];
  bindings: Record<string, FirefoxAccountBinding>;
}

export interface FirefoxPoolState {
  settings: FirefoxPoolSettings;
  resolvedExecutablePath: string;
  executableExists: boolean;
  /** 若当前指向普通正式版 Firefox（无法持久加载未签名扩展），返回警告提示 */
  editionWarning?: string;
  extensionDir: string;
  profilesRoot: string;
  instances: FirefoxInstanceInfo[];
  bindings: Record<string, FirefoxAccountBinding>;
  /** 可用于托管/分配的软件全量账号清单（由 IPC 层附带填充） */
  accounts?: Array<{
    id: number;
    email: string;
    employeeName?: string;
    everConnected?: boolean;
    online?: boolean;
  }>;
}
