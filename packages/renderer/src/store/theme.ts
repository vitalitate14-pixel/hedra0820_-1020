import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { theme as antdTheme } from 'antd';
import { colorPrimary } from '@renderer/const';

interface ThemeTokens {
  colorPrimary: string;
  colorBgContainer: string;
  colorBgLayout: string;
  colorText: string;
  borderRadius: string;
  padding: string;
  tagBg: string;
  tagText: string;
  tagBorder: string;
  highlightBg: string;
  highlightText: string;
  groupTagBg: string;
  groupTagText: string;
  groupTagBorder: string;
  tableRowHeight: string;
  tableCellPaddingY: string;
  buttonHeight: string;
  buttonRadius: string;
  buttonShadow: string;
  menuSelectedBg: string;
  menuHoverBg: string;
  menuSelectedColor: string;
  avatarSize: string;
  badgeSize: string;
}

interface ThemeStore {
  isDarkMode: boolean;
  tokens: ThemeTokens;
  algorithm: typeof antdTheme.defaultAlgorithm;
  setDarkMode: (isDark: boolean) => void;
  setFontSize: (px: number) => void;
  setPrimaryColor: (hex: string) => void;
  setBorderWidth: (px: number) => void;
  setContentMaxWidth: (px: number) => void;
  setRadiusBase: (px: number) => void;
  setSpacingBase: (px: number) => void;
  setTagColors: (cfg: { bg?: string; text?: string; border?: string }) => void;
  setHighlightColors: (cfg: { bg?: string; text?: string }) => void;
  setGroupTagColors: (cfg: { bg?: string; text?: string; border?: string }) => void;
  setTableDensity: (cfg: { rowHeight?: number; cellPaddingY?: number }) => void;
  setButtonStyle: (cfg: { height?: number; radius?: number; shadow?: string }) => void;
  setMenuColors: (cfg: { selectedBg?: string; hoverBg?: string; selectedColor?: string }) => void;
  setAvatarBadge: (cfg: { avatar?: number; badge?: number }) => void;
}

const readCssVar = (name: string, fallback: string): string => {
  const root = document.body;
  const value = getComputedStyle(root).getPropertyValue(name).trim();
  return value || fallback;
};

const computeTokens = (isDark: boolean): ThemeTokens => ({
  colorPrimary: readCssVar('--color-primary', colorPrimary),
  colorBgContainer: readCssVar('--color-bg-container', isDark ? '#1f1f1f' : '#ffffff'),
  colorBgLayout: readCssVar('--color-bg-layout', isDark ? '#141414' : '#f0f2f5'),
  colorText: readCssVar('--color-text', isDark ? '#ffffff' : '#000000'),
  borderRadius: readCssVar('--radius-base', '8px'),
  padding: readCssVar('--spacing-base', '8px'),
  tagBg: readCssVar('--tag-bg', '#f0f0f0'),
  tagText: readCssVar('--tag-text', '#595959'),
  tagBorder: readCssVar('--tag-border', '#d9d9d9'),
  highlightBg: readCssVar('--highlight-bg', '#fffbe6'),
  highlightText: readCssVar('--highlight-text', '#ad6800'),
  groupTagBg: readCssVar('--group-tag-bg', '#e6f7ff'),
  groupTagText: readCssVar('--group-tag-text', '#0958d9'),
  groupTagBorder: readCssVar('--group-tag-border', '#bae7ff'),
  tableRowHeight: readCssVar('--table-row-height', '40px'),
  tableCellPaddingY: readCssVar('--table-cell-padding-y', '6px'),
  buttonHeight: readCssVar('--btn-height', '32px'),
  buttonRadius: readCssVar('--btn-radius', '8px'),
  buttonShadow: readCssVar('--btn-shadow', '0 1px 2px rgba(0,0,0,0.06)'),
  menuSelectedBg: readCssVar('--menu-selected-bg', '#e6f7ff'),
  menuHoverBg: readCssVar('--menu-hover-bg', '#f5f5f5'),
  menuSelectedColor: readCssVar('--menu-selected-color', '#1677ff'),
  avatarSize: readCssVar('--avatar-size', '32px'),
  badgeSize: readCssVar('--badge-size', '18px'),
});

const useThemeStore = create<ThemeStore>()(
  persist(
    (set, get) => ({
      isDarkMode: false,
      tokens: computeTokens(false),
      algorithm: antdTheme.defaultAlgorithm,
      setDarkMode: (isDark) => {
        const algorithm = isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm;
        set({ isDarkMode: isDark, tokens: computeTokens(isDark), algorithm });
      },
      setFontSize: (px: number) => {
        const value = Number.isFinite(px as any) ? px : 14;
        document.body.style.setProperty('--fs-base', `${value}px`);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setPrimaryColor: (hex: string) => {
        const value = typeof hex === 'string' && hex ? hex : colorPrimary;
        document.body.style.setProperty('--color-primary', value);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setBorderWidth: (px: number) => {
        const value = Number.isFinite(px as any) ? px : 1;
        document.body.style.setProperty('--border-width', `${value}px`);
      },
      setContentMaxWidth: (px: number) => {
        const value = Number.isFinite(px as any) ? px : 1200;
        document.body.style.setProperty('--content-max-width', `${value}px`);
      },
      setRadiusBase: (px: number) => {
        const value = Number.isFinite(px as any) ? px : 8;
        document.body.style.setProperty('--radius-base', `${value}px`);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setSpacingBase: (px: number) => {
        const value = Number.isFinite(px as any) ? px : 8;
        document.body.style.setProperty('--spacing-base', `${value}px`);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setTagColors: (cfg) => {
        if (cfg?.bg) document.body.style.setProperty('--tag-bg', cfg.bg);
        if (cfg?.text) document.body.style.setProperty('--tag-text', cfg.text);
        if (cfg?.border) document.body.style.setProperty('--tag-border', cfg.border);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setHighlightColors: (cfg) => {
        if (cfg?.bg) document.body.style.setProperty('--highlight-bg', cfg.bg);
        if (cfg?.text) document.body.style.setProperty('--highlight-text', cfg.text);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setGroupTagColors: (cfg) => {
        if (cfg?.bg) document.body.style.setProperty('--group-tag-bg', cfg.bg);
        if (cfg?.text) document.body.style.setProperty('--group-tag-text', cfg.text);
        if (cfg?.border) document.body.style.setProperty('--group-tag-border', cfg.border);
        const { isDarkMode } = get();
        set({ tokens: computeTokens(isDarkMode) });
      },
      setTableDensity: (cfg) => {
        if (Number.isFinite(cfg?.rowHeight as any)) document.body.style.setProperty('--table-row-height', `${cfg?.rowHeight}px`);
        if (Number.isFinite(cfg?.cellPaddingY as any)) document.body.style.setProperty('--table-cell-padding-y', `${cfg?.cellPaddingY}px`);
        const { isDarkMode } = get(); set({ tokens: computeTokens(isDarkMode) });
      },
      setButtonStyle: (cfg) => {
        if (Number.isFinite(cfg?.height as any)) document.body.style.setProperty('--btn-height', `${cfg?.height}px`);
        if (Number.isFinite(cfg?.radius as any)) document.body.style.setProperty('--btn-radius', `${cfg?.radius}px`);
        if (typeof cfg?.shadow === 'string') document.body.style.setProperty('--btn-shadow', cfg.shadow);
        const { isDarkMode } = get(); set({ tokens: computeTokens(isDarkMode) });
      },
      setMenuColors: (cfg) => {
        if (cfg?.selectedBg) document.body.style.setProperty('--menu-selected-bg', cfg.selectedBg);
        if (cfg?.hoverBg) document.body.style.setProperty('--menu-hover-bg', cfg.hoverBg);
        if (cfg?.selectedColor) document.body.style.setProperty('--menu-selected-color', cfg.selectedColor);
        const { isDarkMode } = get(); set({ tokens: computeTokens(isDarkMode) });
      },
      setAvatarBadge: (cfg) => {
        if (Number.isFinite(cfg?.avatar as any)) document.body.style.setProperty('--avatar-size', `${cfg?.avatar}px`);
        if (Number.isFinite(cfg?.badge as any)) document.body.style.setProperty('--badge-size', `${cfg?.badge}px`);
        const { isDarkMode } = get(); set({ tokens: computeTokens(isDarkMode) });
      },
    }),
    {
      name: 'theme-storage',
      storage: createJSONStorage(() => localStorage),
    },
  ),
);

// 订阅状态变化并更新 body 的 theme 属性
useThemeStore.subscribe((state) => {
  document.body.setAttribute('theme', state.isDarkMode ? 'dark' : 'light');
});

// 初始化时设置 body 的 theme 属性
const initializeTheme = () => {
  const { isDarkMode, setDarkMode } = useThemeStore.getState();
  document.body.setAttribute('theme', isDarkMode ? 'dark' : 'light');
  // ensure tokens/algorithm derived state is consistent on load
  setDarkMode(isDarkMode);
};

initializeTheme();

export default useThemeStore;
