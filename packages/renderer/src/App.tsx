import { colorPrimary } from '@renderer/const';
import { RouterNameEnum } from '@renderer/enums';
import { useOpenLinkHooks } from '@renderer/hooks/useOpenLinkHooks';
import React, { useState } from 'react';
import { RouterProvider } from 'react-router-dom';
import { ConfigProvider, theme, Layout, Menu, App as AntdApp, Flex } from 'antd';
import MenuItems from './menu';
import Router from './router';
import useThemeStore from '@renderer/store/theme';
import InjectGlobalAntdApp from '@renderer/components/InjectGlobalAntdApp';
import ZhCn from 'antd/locale/zh_CN';
import { useBackgroundMessage } from '@renderer/hooks/useBackgroundMessage';
import { IfNeedInstallVpnExt } from '@renderer/components/IfNeedInstallVpnExt';
import StyleCenter from '@renderer/components/StyleCenter';

const { Content, Sider } = Layout;

export default function App() {
  const { isDarkMode, tokens, algorithm, setFontSize, setPrimaryColor, setBorderWidth, setContentMaxWidth, setRadiusBase, setSpacingBase, setTagColors, setHighlightColors, setGroupTagColors, setTableDensity, setButtonStyle, setMenuColors, setAvatarBadge } = useThemeStore();

  useOpenLinkHooks();
  useBackgroundMessage();

  const [selectedKeys, setSelectedKeys] = useState<string[]>([RouterNameEnum.ACCOUNTS]);
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState<boolean>(true); // 默认收起状态

  const customTheme = {
    token: {
      colorPrimary: tokens.colorPrimary,
      colorBgContainer: tokens.colorBgContainer,
      colorBgLayout: tokens.colorBgLayout,
      colorText: tokens.colorText,
    },
    components: {
      Menu: {
        darkItemBg: '#1a1a1a',
        darkSubMenuItemBg: '#1a1a1a',
        darkItemHoverBg: '#2c2c2c',
        darkItemSelectedBg: colorPrimary,
      },
      Layout: {
        siderBg: isDarkMode ? '#1a1a1a' : '#ffffff',
        headerBg: isDarkMode ? '#1a1a1a' : '#ffffff',
        // 自定义收起按钮样式 moved to CSS variables in theme.less
        triggerBg: undefined,
        triggerColor: undefined,
      },
    },
  };

  // Apply persisted settings on startup to ensure styles stick across restarts
  React.useEffect(() => {
    (async () => {
      try {
        const s = await (window as any).db?.Settings?.getSettings?.();
        if (!s) return;
        // 优先应用用户选择的样式预设（如存在），否则逐项应用
        if (s.stylePreset && s.stylePresetConfig) {
          const cfg = s.stylePresetConfig;
          if (cfg.fontSize != null) setFontSize(cfg.fontSize);
          if (cfg.primaryColor) setPrimaryColor(cfg.primaryColor);
          if (cfg.borderWidth != null) setBorderWidth(cfg.borderWidth);
          if (cfg.contentMaxWidth != null) setContentMaxWidth(cfg.contentMaxWidth);
          if (cfg.radiusBase != null) setRadiusBase(cfg.radiusBase);
          if (cfg.spacingBase != null) setSpacingBase(cfg.spacingBase);
          if (cfg.rowHeight != null) setTableDensity({ rowHeight: cfg.rowHeight });
          if (cfg.tagBg || cfg.tagText || cfg.tagBorder) setTagColors({ bg: cfg.tagBg, text: cfg.tagText, border: cfg.tagBorder });
          if (cfg.highlightBg || cfg.highlightText) setHighlightColors({ bg: cfg.highlightBg, text: cfg.highlightText });
          if (cfg.groupTagBg || cfg.groupTagText || cfg.groupTagBorder) setGroupTagColors({ bg: cfg.groupTagBg, text: cfg.groupTagText, border: cfg.groupTagBorder });
          return;
        }
        if (s.fontSize != null) setFontSize(s.fontSize);
        if (s.primaryColor) setPrimaryColor(s.primaryColor);
        if (s.borderWidth != null) setBorderWidth(s.borderWidth);
        if (s.contentMaxWidth != null) setContentMaxWidth(s.contentMaxWidth);
        if (s.radiusBase != null) setRadiusBase(s.radiusBase);
        if (s.spacingBase != null) setSpacingBase(s.spacingBase);
        if (s.rowHeight != null) setTableDensity({ rowHeight: s.rowHeight });
        if (s.tagBg || s.tagText || s.tagBorder) setTagColors({ bg: s.tagBg, text: s.tagText, border: s.tagBorder });
        if (s.highlightBg || s.highlightText) setHighlightColors({ bg: s.highlightBg, text: s.highlightText });
        if (s.groupTagBg || s.groupTagText || s.groupTagBorder) setGroupTagColors({ bg: s.groupTagBg, text: s.groupTagText, border: s.groupTagBorder });
        // Optionals if present in future
        // if (s.btnHeight != null) setButtonStyle({ height: s.btnHeight });
        // if (s.btnRadius != null) setButtonStyle({ radius: s.btnRadius });
        // if (s.menuSelectedBg || s.menuHoverBg || s.menuSelectedColor) setMenuColors({ selectedBg: s.menuSelectedBg, hoverBg: s.menuHoverBg, selectedColor: s.menuSelectedColor });
        // if (s.avatarSize != null || s.badgeSize != null) setAvatarBadge({ avatar: s.avatarSize, badge: s.badgeSize });
      } catch {}
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleRouterChange(ev) {
    setSelectedKeys(ev.key);
    Router.navigate(`/${ev.keyPath.reverse().join('/')}`);
  }

  return (
    <>
      <ConfigProvider
        theme={{
          algorithm,
          ...customTheme,
        }}
        locale={ZhCn}
      >
      <AntdApp>
        <IfNeedInstallVpnExt />
        <InjectGlobalAntdApp />
        <Layout style={{ minHeight: '100vh' }}>
          <Layout>
            <Sider
              collapsible={true}
              collapsed={collapsed}
              onCollapse={(value) => setCollapsed(value)}
              style={{
                background: customTheme.components.Layout.siderBg,
              }}
            >
              <div className={'flex flex-col justify-between h-full'}>
                <Menu
                  selectedKeys={selectedKeys}
                  theme={isDarkMode ? 'dark' : 'light'}
                  mode="inline"
                  multiple={false}
                  items={MenuItems}
                  onClick={handleRouterChange}
                  inlineIndent={18}
                  onOpenChange={(keys) => setOpenKeys(keys)}
                  openKeys={collapsed ? [] : openKeys}
                  inlineCollapsed={collapsed}
                />
              </div>
            </Sider>
            <Content
              className={'p-4'}
              style={{
                maxHeight: '100vh',
                overflow: 'auto',
                background: customTheme.token.colorBgContainer,
                margin: '0 auto',
                maxWidth: 'var(--content-max-width)',
              }}
            >
              <StyleCenter />
              <RouterProvider router={Router} />
            </Content>
          </Layout>
        </Layout>
      </AntdApp>
      </ConfigProvider>
    </>
  );
}
