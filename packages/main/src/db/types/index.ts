export enum AccountStatusEnum {
  WAITING = 'waiting',
  RUNNING = 'running',
  WAITING_FOR_ACTION = 'waiting_for_action',
  ERROR = 'error',
  SUCCESS = 'success',
}

export type SettingsType = {
  chromeExecutablePath: string;
  runFlag: boolean;
  autoCloseBrowserOnSuccess?: boolean;
  autoCloseBrowserOnSuccessDelaySec?: number;
  // 账号管理批量任务同时运行的浏览器最大并发数（1~20，默认 2）
  maxConcurrentTasks?: number;
  // Google reCAPTCHA 出现时，是否保留浏览器供用户手动完成验证
  allowManualGoogleRecaptcha?: boolean;
  // 后台静默登录：不抢焦点，只有需要人工验证时才置顶（默认开启）
  backgroundLogin?: boolean;
  // 焦点保安：后台运行的账号浏览器若自己跳到前台 / 露出窗口，立即藏回去（默认开启，仅 macOS）
  focusGuardEnabled?: boolean;
  // 自动排列相关设置
  autoArrange?: boolean;
  gridCols?: number;
  gridRows?: number;
  // 显示相关设置
  fontSize?: number;          // 全局字体大小（px）
  rowHeight?: number;         // 列表/表格行高（px）
  rowHeightCompact?: number;  // 精简模式行高（px）
  defaultPageSize?: number;   // 每页默认数量
  // 主题相关设置
  primaryColor?: string;      // 主色（十六进制）
  borderWidth?: number;       // 边框宽度（px）
  contentMaxWidth?: number;   // 页面最大内容宽度（px）
  radiusBase?: number;        // 基础圆角（px）
  spacingBase?: number;       // 基础间距（px）
  // 可选标签/高亮颜色
  tagBg?: string;
  tagText?: string;
  tagBorder?: string;
  highlightBg?: string;
  highlightText?: string;
  // 分组标签颜色
  groupTagBg?: string;
  groupTagText?: string;
  groupTagBorder?: string;
  // 其他样式设置
  fieldTagBg?: string | null;
  fieldTagText?: string | null;
  fieldTagBorder?: string | null;
  cellPaddingY?: number;
  btnHeight?: number;
  btnRadius?: number;
  btnShadow?: string;
  menuSelectedBg?: string;
  menuHoverBg?: string;
  menuSelectedColor?: string;
  avatarSize?: number;
  badgeSize?: number;
  // 自定义扩展插件目录
  extensionsPath?: string;
  enableNoteWidget?: boolean;
};
