import { theme as antdTheme } from 'antd';
import type { ThemeConfig } from 'antd';
import { create } from 'zustand';

/**
 * 精选 8 套高对比主题配色：6 套浅色系 + 2 套全暗色系（暗夜曜石 / 深海暗夜）。
 * 全套显式定义派生 token，避免 AntD 自动推算出现发灰发脏的底色，全站 5 大模块同步联动。
 */
export type ThemePresetId =
  | 'office-blue'
  | 'deep-navy'
  | 'glacier-blue'
  | 'emerald-teal'
  | 'indigo-violet'
  | 'warm-paper'
  | 'dark-obsidian'
  | 'dark-midnight';

export interface ThemePreset {
  id: ThemePresetId;
  name: string;
  desc: string;
  swatch: string;
  swatchSecondary: string;
  isDark?: boolean;
  darkRail?: boolean;
  primary: string;
  primaryHover: string;
  primaryWeak: string;
  primaryWeakStrong: string;
  primaryBorder: string;
  primaryText: string;
  primaryRing: string;
  bgLayout: string;
  bgContainer: string;
  bgElevated: string;
  bgSubtle: string;
  bgHover: string;
  bgActive: string;
  headerBg: string;
  siderBg: string;
  sidebarBg: string;
  tableHeadBg: string;
  rowBg: string;
  rowEvenBg: string;
  rowHoverBg: string;
  rowSelBg: string;
  rowOpenBg: string;
  rowOpenSelBg: string;
  textStrong: string;
  textSecondary: string;
  textMuted: string;
  textSubtle: string;
  border: string;
  borderWeak: string;
  borderStrong: string;
  menuSelectedBg: string;
  menuSelectedColor: string;
}

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'office-blue',
    name: '晴空蓝',
    desc: '清爽飞书风浅灰 + 品牌蓝',
    swatch: '#2563EB',
    swatchSecondary: '#F2F5FA',
    primary: '#2563EB',
    primaryHover: '#1D4ED8',
    primaryWeak: '#EFF6FF',
    primaryWeakStrong: '#DBEAFE',
    primaryBorder: '#BFDBFE',
    primaryText: '#2563EB',
    primaryRing: 'rgba(37, 99, 235, 0.16)',
    bgLayout: '#F2F5FA',
    bgContainer: '#FFFFFF',
    bgElevated: '#FFFFFF',
    bgSubtle: '#EEF2F8',
    bgHover: 'rgba(31, 35, 41, 0.045)',
    bgActive: 'rgba(31, 35, 41, 0.08)',
    headerBg: '#FFFFFF',
    siderBg: '#F4F6FA',
    sidebarBg: '#F6F8FC',
    tableHeadBg: '#F3F6FB',
    rowBg: '#FFFFFF',
    rowEvenBg: '#F9FBFE',
    rowHoverBg: '#EFF5FF',
    rowSelBg: '#E4EEFF',
    rowOpenBg: '#EFFBF3',
    rowOpenSelBg: '#E3F6EC',
    textStrong: '#1F2329',
    textSecondary: '#4E5969',
    textMuted: '#646A73',
    textSubtle: '#8F959E',
    border: '#E2E7F0',
    borderWeak: '#EDF1F7',
    borderStrong: '#CBD4E1',
    menuSelectedBg: '#E6F0FF',
    menuSelectedColor: '#2563EB',
  },
  {
    id: 'deep-navy',
    name: '商务深蓝',
    desc: '深海蓝导航 + 钢蓝商务主界面',
    swatch: '#1E3A8A',
    swatchSecondary: '#0F1D36',
    darkRail: true,
    primary: '#1E40AF',
    primaryHover: '#1E3A8A',
    primaryWeak: '#E6EEFC',
    primaryWeakStrong: '#D3E1FA',
    primaryBorder: '#A9C2F2',
    primaryText: '#1E40AF',
    primaryRing: 'rgba(30, 64, 175, 0.2)',
    bgLayout: '#E4ECF7',
    bgContainer: '#FBFDFF',
    bgElevated: '#FFFFFF',
    bgSubtle: '#DFEAFA',
    bgHover: 'rgba(30, 64, 175, 0.055)',
    bgActive: 'rgba(30, 64, 175, 0.1)',
    headerBg: '#EDF3FC',
    siderBg: '#0F1D36',
    sidebarBg: '#E9F0FA',
    tableHeadBg: '#E0EAF8',
    rowBg: '#FBFDFF',
    rowEvenBg: '#F3F7FD',
    rowHoverBg: '#E6EFFC',
    rowSelBg: '#D8E6FB',
    rowOpenBg: '#EBF9F1',
    rowOpenSelBg: '#DCF3E7',
    textStrong: '#1E293B',
    textSecondary: '#475569',
    textMuted: '#64748B',
    textSubtle: '#8A99AE',
    border: '#C5D5EC',
    borderWeak: '#DCE6F5',
    borderStrong: '#A6BFE2',
    menuSelectedBg: 'rgba(59, 130, 246, 0.28)',
    menuSelectedColor: '#FFFFFF',
  },
  {
    id: 'glacier-blue',
    name: '冰川蓝灰',
    desc: '冷调冰蓝主界面 + 沉稳藏蓝',
    swatch: '#1D4ED8',
    swatchSecondary: '#DCE8F7',
    primary: '#1D4ED8',
    primaryHover: '#1E40AF',
    primaryWeak: '#E8F1FD',
    primaryWeakStrong: '#D4E4FC',
    primaryBorder: '#9EC2F8',
    primaryText: '#1D4ED8',
    primaryRing: 'rgba(29, 78, 216, 0.18)',
    bgLayout: '#E7F0FA',
    bgContainer: '#FFFFFF',
    bgElevated: '#FFFFFF',
    bgSubtle: '#E1ECFA',
    bgHover: 'rgba(29, 78, 216, 0.05)',
    bgActive: 'rgba(29, 78, 216, 0.09)',
    headerBg: '#F0F6FD',
    siderBg: '#E3EDF9',
    sidebarBg: '#ECF3FC',
    tableHeadBg: '#E3EEFA',
    rowBg: '#FFFFFF',
    rowEvenBg: '#F5F9FE',
    rowHoverBg: '#E8F2FD',
    rowSelBg: '#DBEAFE',
    rowOpenBg: '#ECFAF2',
    rowOpenSelBg: '#DDF4E8',
    textStrong: '#1E293B',
    textSecondary: '#475569',
    textMuted: '#64748B',
    textSubtle: '#8B9AB0',
    border: '#C6D8EF',
    borderWeak: '#DCE8F7',
    borderStrong: '#A5C2E6',
    menuSelectedBg: '#D2E3FA',
    menuSelectedColor: '#1D4ED8',
  },
  {
    id: 'emerald-teal',
    name: '翡翠青绿',
    desc: '淡青护眼主界面 + 清透青翠主色',
    swatch: '#0D9488',
    swatchSecondary: '#E3F4F1',
    primary: '#0D9488',
    primaryHover: '#0F766E',
    primaryWeak: '#E6FAF7',
    primaryWeakStrong: '#CCF5EF',
    primaryBorder: '#7AD9CC',
    primaryText: '#0F766E',
    primaryRing: 'rgba(13, 148, 136, 0.18)',
    bgLayout: '#ECF6F4',
    bgContainer: '#FFFFFF',
    bgElevated: '#FFFFFF',
    bgSubtle: '#E3F2EF',
    bgHover: 'rgba(13, 148, 136, 0.055)',
    bgActive: 'rgba(13, 148, 136, 0.1)',
    headerBg: '#F4FAF9',
    siderBg: '#E6F4F1',
    sidebarBg: '#EFF8F6',
    tableHeadBg: '#E7F4F1',
    rowBg: '#FFFFFF',
    rowEvenBg: '#F5FBFA',
    rowHoverBg: '#E9F8F5',
    rowSelBg: '#D8F3EE',
    rowOpenBg: '#ECFAF2',
    rowOpenSelBg: '#D9F3E5',
    textStrong: '#1E293B',
    textSecondary: '#475569',
    textMuted: '#64748B',
    textSubtle: '#899A97',
    border: '#CBE3DE',
    borderWeak: '#E1F0ED',
    borderStrong: '#A3CFC7',
    menuSelectedBg: '#D2F0EA',
    menuSelectedColor: '#0F766E',
  },
  {
    id: 'indigo-violet',
    name: '靛紫极简',
    desc: '淡紫灰主界面 + 现代靛紫主色',
    swatch: '#4F46E5',
    swatchSecondary: '#E7E7F8',
    primary: '#4F46E5',
    primaryHover: '#4338CA',
    primaryWeak: '#ECEEFF',
    primaryWeakStrong: '#DDE0FF',
    primaryBorder: '#B9BFFA',
    primaryText: '#4F46E5',
    primaryRing: 'rgba(79, 70, 229, 0.18)',
    bgLayout: '#ECECF8',
    bgContainer: '#FEFEFF',
    bgElevated: '#FFFFFF',
    bgSubtle: '#E6E7F7',
    bgHover: 'rgba(79, 70, 229, 0.05)',
    bgActive: 'rgba(79, 70, 229, 0.09)',
    headerBg: '#F3F3FC',
    siderBg: '#E8E9F7',
    sidebarBg: '#F0F1FA',
    tableHeadBg: '#E8E9F8',
    rowBg: '#FEFEFF',
    rowEvenBg: '#F6F6FD',
    rowHoverBg: '#ECEEFE',
    rowSelBg: '#E0E3FD',
    rowOpenBg: '#EFFBF3',
    rowOpenSelBg: '#E1F5EA',
    textStrong: '#1E2433',
    textSecondary: '#4E556B',
    textMuted: '#656C82',
    textSubtle: '#8E94A8',
    border: '#CECEE8',
    borderWeak: '#E2E2F3',
    borderStrong: '#B2B3DC',
    menuSelectedBg: '#DCDEFA',
    menuSelectedColor: '#4F46E5',
  },
  {
    id: 'warm-paper',
    name: '暖白纸感',
    desc: '暖米白纸感主界面 + 陶土暖棕',
    swatch: '#C26B34',
    swatchSecondary: '#EFE5D7',
    primary: '#C26B34',
    primaryHover: '#A85826',
    primaryWeak: '#FAF0E6',
    primaryWeakStrong: '#F4DFCC',
    primaryBorder: '#E7BE99',
    primaryText: '#B45D27',
    primaryRing: 'rgba(194, 107, 52, 0.18)',
    bgLayout: '#F1E9DD',
    bgContainer: '#FFFDF9',
    bgElevated: '#FFFDF9',
    bgSubtle: '#ECE2D3',
    bgHover: 'rgba(168, 88, 38, 0.055)',
    bgActive: 'rgba(168, 88, 38, 0.1)',
    headerBg: '#F7F1E7',
    siderBg: '#EDE3D5',
    sidebarBg: '#F4ECE0',
    tableHeadBg: '#EDE3D4',
    rowBg: '#FFFDF9',
    rowEvenBg: '#FAF5ED',
    rowHoverBg: '#F6EBDD',
    rowSelBg: '#F2E0CC',
    rowOpenBg: '#EEF9F0',
    rowOpenSelBg: '#E0F2E4',
    textStrong: '#29221B',
    textSecondary: '#594D41',
    textMuted: '#736557',
    textSubtle: '#998B7C',
    border: '#DDD0BC',
    borderWeak: '#EAE0D0',
    borderStrong: '#C8B59B',
    menuSelectedBg: '#EAD7C2',
    menuSelectedColor: '#A85826',
  },
  {
    id: 'dark-obsidian',
    name: '暗夜曜石',
    desc: '全暗色护眼碳黑 + 科技亮蓝',
    swatch: '#3B82F6',
    swatchSecondary: '#0D1117',
    isDark: true,
    darkRail: true,
    primary: '#3B82F6',
    primaryHover: '#60A5FA',
    primaryWeak: '#16243D',
    primaryWeakStrong: '#1E3357',
    primaryBorder: '#2C4D82',
    primaryText: '#60A5FA',
    primaryRing: 'rgba(59, 130, 246, 0.28)',
    bgLayout: '#0D1117',
    bgContainer: '#151B25',
    bgElevated: '#1B2331',
    bgSubtle: '#1C2433',
    bgHover: 'rgba(255, 255, 255, 0.055)',
    bgActive: 'rgba(255, 255, 255, 0.1)',
    headerBg: '#121822',
    siderBg: '#090D13',
    sidebarBg: '#111620',
    tableHeadBg: '#171E2B',
    rowBg: '#151B25',
    rowEvenBg: '#18202C',
    rowHoverBg: '#1E283A',
    rowSelBg: '#1B2E4B',
    rowOpenBg: '#102820',
    rowOpenSelBg: '#14362B',
    textStrong: '#EEF2F7',
    textSecondary: '#B8C4D6',
    textMuted: '#8B98AD',
    textSubtle: '#68778D',
    border: '#273142',
    borderWeak: '#1E2635',
    borderStrong: '#38465E',
    menuSelectedBg: 'rgba(59, 130, 246, 0.24)',
    menuSelectedColor: '#FFFFFF',
  },
  {
    id: 'dark-midnight',
    name: '深海暗夜',
    desc: '全暗色深海蓝黑 + 冰川青蓝',
    swatch: '#38BDF8',
    swatchSecondary: '#0A1222',
    isDark: true,
    darkRail: true,
    primary: '#0EA5E9',
    primaryHover: '#38BDF8',
    primaryWeak: '#102742',
    primaryWeakStrong: '#16365C',
    primaryBorder: '#21538A',
    primaryText: '#7DD3FC',
    primaryRing: 'rgba(14, 165, 233, 0.28)',
    bgLayout: '#0A1222',
    bgContainer: '#111D34',
    bgElevated: '#162542',
    bgSubtle: '#15233E',
    bgHover: 'rgba(148, 197, 255, 0.06)',
    bgActive: 'rgba(148, 197, 255, 0.11)',
    headerBg: '#0E182C',
    siderBg: '#070D19',
    sidebarBg: '#0D172B',
    tableHeadBg: '#13213B',
    rowBg: '#111D34',
    rowEvenBg: '#14223C',
    rowHoverBg: '#1A2B4C',
    rowSelBg: '#193560',
    rowOpenBg: '#0D2924',
    rowOpenSelBg: '#113731',
    textStrong: '#EDF3FC',
    textSecondary: '#B0C2DE',
    textMuted: '#8498B8',
    textSubtle: '#627798',
    border: '#223557',
    borderWeak: '#1A2A47',
    borderStrong: '#334C78',
    menuSelectedBg: 'rgba(56, 189, 248, 0.22)',
    menuSelectedColor: '#FFFFFF',
  },
];

const STORAGE_KEY = '__APP_THEME_PRESET__';

const LEGACY_STYLE_CENTER_KEYS = [
  '--fs-base', '--color-primary', '--border-width', '--content-max-width',
  '--radius-base', '--spacing-base', '--tag-bg', '--tag-text', '--tag-border',
  '--highlight-bg', '--highlight-text', '--group-tag-bg', '--group-tag-text',
  '--group-tag-border', '--table-row-height', '--table-cell-padding-y',
  '--btn-height', '--btn-radius', '--btn-shadow', '--menu-selected-bg',
  '--menu-hover-bg', '--menu-selected-color', '--avatar-size', '--badge-size',
  '--field-tag-bg', '--field-tag-text', '--field-tag-border',
];

export function getThemePresetById(id?: string | null): ThemePreset {
  return THEME_PRESETS.find((p) => p.id === id) || THEME_PRESETS[0];
}

function readStoredPresetId(): ThemePresetId {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && THEME_PRESETS.some((p) => p.id === raw)) {
      return raw as ThemePresetId;
    }
  } catch {}
  return 'office-blue';
}

export function buildAntdTheme(preset: ThemePreset): ThemeConfig {
  const isDark = Boolean(preset.isDark);
  return {
    algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: preset.primary,
      colorPrimaryHover: preset.primaryHover,
      colorPrimaryActive: preset.primaryHover,
      colorPrimaryBg: preset.primaryWeak,
      colorPrimaryBgHover: preset.primaryWeakStrong,
      colorPrimaryBorder: preset.primaryBorder,
      colorPrimaryBorderHover: preset.primary,
      colorPrimaryText: preset.primaryText,
      colorPrimaryTextHover: preset.primaryHover,
      colorPrimaryTextActive: preset.primaryHover,
      colorLink: preset.primaryText,
      colorLinkHover: preset.primaryHover,
      colorInfo: preset.primary,
      colorInfoBg: preset.primaryWeak,
      colorInfoBorder: preset.primaryBorder,
      colorInfoText: preset.primaryText,
      colorSuccess: isDark ? '#4ADE80' : '#16A34A',
      colorSuccessBg: isDark ? '#0E2920' : '#ECFDF5',
      colorSuccessBorder: isDark ? '#1F5C46' : '#A7F3D0',
      colorWarning: isDark ? '#FBBF24' : '#D97706',
      colorWarningBg: isDark ? '#2B2010' : '#FFFBEB',
      colorWarningBorder: isDark ? '#6B4C18' : '#FDE68A',
      colorError: isDark ? '#F87171' : '#DC2626',
      colorErrorBg: isDark ? '#2D1419' : '#FEF2F2',
      colorErrorBorder: isDark ? '#692632' : '#FECACA',
      colorBgBase: preset.bgContainer,
      colorBgContainer: preset.bgContainer,
      colorBgElevated: preset.bgElevated,
      colorBgLayout: preset.bgLayout,
      colorText: preset.textStrong,
      colorTextSecondary: preset.textSecondary,
      colorTextTertiary: preset.textSubtle,
      colorBorder: preset.border,
      colorBorderSecondary: preset.borderWeak,
      borderRadius: 8,
      borderRadiusSM: 6,
      borderRadiusLG: 12,
      fontSize: 13,
      controlHeight: 30,
      controlHeightSM: 26,
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
      wireframe: false,
    },
    components: {
      Layout: {
        siderBg: preset.siderBg,
        headerBg: preset.headerBg,
        bodyBg: preset.bgLayout,
      },
      Menu: {
        itemBg: 'transparent',
        subMenuItemBg: 'transparent',
        darkItemBg: 'transparent',
        darkSubMenuItemBg: 'transparent',
        darkItemColor: '#B8C7E0',
        darkItemHoverBg: 'rgba(255, 255, 255, 0.08)',
        darkItemHoverColor: '#FFFFFF',
        darkItemSelectedBg: preset.menuSelectedBg,
        darkItemSelectedColor: '#FFFFFF',
        itemSelectedBg: preset.menuSelectedBg,
        itemSelectedColor: preset.menuSelectedColor,
        itemHoverBg: 'rgba(31, 35, 41, 0.05)',
        itemColor: '#4E5969',
        itemHoverColor: '#1F2329',
        itemBorderRadius: 8,
        itemHeight: 36,
        itemMarginInline: 4,
        iconSize: 16,
      },
      Card: {
        colorBgContainer: preset.bgContainer,
        colorBorderSecondary: preset.border,
        borderRadiusLG: 12,
        headerBg: preset.headerBg,
      },
      Button: {
        borderRadius: 7,
        borderRadiusSM: 6,
        controlHeight: 30,
        controlHeightSM: 26,
        defaultBorderColor: preset.border,
        defaultColor: preset.textStrong,
        defaultBg: isDark ? preset.bgSubtle : preset.bgContainer,
        defaultShadow: isDark ? 'none' : '0 1px 1px rgba(31, 35, 41, 0.03)',
        primaryShadow: `0 1px 2px ${preset.primaryRing}`,
      },
      Input: {
        borderRadius: 7,
        borderRadiusSM: 6,
        colorBorder: preset.border,
        colorBgContainer: isDark ? preset.bgSubtle : preset.bgContainer,
        activeShadow: `0 0 0 2.5px ${preset.primaryRing}`,
      },
      Select: {
        borderRadius: 7,
        borderRadiusSM: 6,
        colorBorder: preset.border,
        colorBgContainer: isDark ? preset.bgSubtle : preset.bgContainer,
      },
      Segmented: {
        trackBg: preset.bgSubtle,
        itemSelectedBg: isDark ? preset.bgElevated : preset.bgContainer,
        itemSelectedColor: preset.primaryText,
        itemColor: preset.textSecondary,
        borderRadius: 8,
        borderRadiusSM: 6,
      },
      Table: {
        headerBg: preset.tableHeadBg,
        headerColor: preset.textSecondary,
        rowHoverBg: preset.rowHoverBg,
        borderColor: preset.borderWeak,
      },
      Tabs: {
        inkBarColor: preset.primary,
        itemSelectedColor: preset.primaryText,
        itemHoverColor: preset.textStrong,
      },
      Modal: {
        borderRadiusLG: 14,
        contentBg: preset.bgElevated,
        headerBg: preset.bgElevated,
      },
      Popover: {
        borderRadiusLG: 10,
      },
      Tag: {
        borderRadiusSM: 5,
      },
    },
  };
}

export function applyThemePresetDOM(preset: ThemePreset) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  const body = document.body;
  const mode = preset.isDark ? 'dark' : 'light';

  root.setAttribute('data-theme', mode);
  root.setAttribute('data-theme-preset', preset.id);
  root.removeAttribute('data-scheme');
  if (body) {
    body.setAttribute('theme', mode);
    body.setAttribute('data-theme-preset', preset.id);
    body.removeAttribute('data-scheme');
    for (const k of LEGACY_STYLE_CENTER_KEYS) {
      body.style.removeProperty(k);
    }
  }
  try {
    localStorage.removeItem('__APP_UI_SCHEME__');
    localStorage.removeItem('app_ui_scheme');
  } catch {}

  const vars: Record<string, string> = {
    '--color-primary': preset.primary,
    '--color-primary-hover': preset.primaryHover,
    '--color-primary-weak': preset.primaryWeak,
    '--color-primary-weak-strong': preset.primaryWeakStrong,
    '--color-primary-border': preset.primaryBorder,
    '--color-primary-ring': preset.primaryRing,
    '--color-bg-layout': preset.bgLayout,
    '--color-bg-container': preset.bgContainer,
    '--color-bg-elevated': preset.bgElevated,
    '--color-bg-subtle': preset.bgSubtle,
    '--color-bg-hover': preset.bgHover,
    '--color-bg-active': preset.bgActive,
    '--header-bg': preset.headerBg,
    '--color-bg-rail': preset.siderBg,
    '--sider-bg': preset.siderBg,
    '--color-bg-sidebar': preset.sidebarBg,
    '--table-head-bg': preset.tableHeadBg,
    '--row-bg': preset.rowBg,
    '--row-even-bg': preset.rowEvenBg,
    '--row-hover-bg': preset.rowHoverBg,
    '--row-sel-bg': preset.rowSelBg,
    '--row-selected-bg': preset.rowSelBg,
    '--row-open-bg': preset.rowOpenBg,
    '--row-open-sel-bg': preset.rowOpenSelBg,
    '--color-text': preset.textStrong,
    '--text-strong': preset.textStrong,
    '--text-secondary': preset.textSecondary,
    '--text-muted': preset.textMuted,
    '--text-subtle': preset.textSubtle,
    '--color-border': preset.border,
    '--color-border-weak': preset.borderWeak,
    '--color-border-strong': preset.borderStrong,
    '--menu-selected-bg': preset.menuSelectedBg,
    '--menu-selected-color': preset.menuSelectedColor,
    '--group-tag-bg': preset.primaryWeak,
    '--group-tag-text': preset.primaryText,
    '--group-tag-border': preset.primaryBorder,
    '--field-tag-bg': preset.primaryWeak,
    '--field-tag-text': preset.primaryText,
    '--field-tag-border': preset.primaryBorder,
    '--tag-bg': preset.bgSubtle,
    '--tag-text': preset.textSecondary,
    '--tag-border': preset.border,
    '--color-success': preset.isDark ? '#4ADE80' : '#16A34A',
    '--color-success-bg': preset.isDark ? '#0E2920' : '#ECFDF5',
    '--color-success-border': preset.isDark ? '#1F5C46' : '#A7F3D0',
    '--color-warning': preset.isDark ? '#FBBF24' : '#D97706',
    '--color-warning-bg': preset.isDark ? '#2B2010' : '#FFFBEB',
    '--color-warning-border': preset.isDark ? '#6B4C18' : '#FDE68A',
    '--color-danger': preset.isDark ? '#F87171' : '#DC2626',
    '--color-danger-bg': preset.isDark ? '#2D1419' : '#FEF2F2',
    '--color-danger-border': preset.isDark ? '#692632' : '#FECACA',
    '--color-info': preset.isDark ? '#38BDF8' : '#0284C7',
    '--color-info-bg': preset.isDark ? '#102742' : '#F0F9FF',
    '--color-info-border': preset.isDark ? '#21538A' : '#BAE6FD',
  };
  for (const [k, v] of Object.entries(vars)) {
    root.style.setProperty(k, v);
  }
}

export const APP_ANTD_THEME: ThemeConfig = buildAntdTheme(THEME_PRESETS[0]);

export function initAppThemeDOM() {
  applyThemePresetDOM(getThemePresetById(readStoredPresetId()));
}

interface ThemeStoreState {
  presetId: ThemePresetId;
  setPresetId: (id: ThemePresetId) => void;
}

export const useThemePresetStore = create<ThemeStoreState>((set) => {
  const initialId = readStoredPresetId();
  applyThemePresetDOM(getThemePresetById(initialId));
  return {
    presetId: initialId,
    setPresetId: (id: ThemePresetId) => {
      const preset = getThemePresetById(id);
      try {
        localStorage.setItem(STORAGE_KEY, preset.id);
      } catch {}
      applyThemePresetDOM(preset);
      set({ presetId: preset.id });
    },
  };
});
