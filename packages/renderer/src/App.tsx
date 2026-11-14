import { colorPrimary } from '@renderer/const';
import { RouterNameEnum } from '@renderer/enums';
import { useOpenLinkHooks } from '@renderer/hooks/useOpenLinkHooks';
import { invoke } from '#preload';
import React, { useState } from 'react';
import { RouterProvider } from 'react-router-dom';
import { ConfigProvider, theme, Layout, Menu, App as AntdApp, Flex, Button, Tooltip } from 'antd';
import MenuItems from './menu';
import Router from './router';
import useThemeStore from '@renderer/store/theme';
import InjectGlobalAntdApp from '@renderer/components/InjectGlobalAntdApp';
import ZhCn from 'antd/locale/zh_CN';
import { useBackgroundMessage } from '@renderer/hooks/useBackgroundMessage';
import { useMiniSwitcher } from '@renderer/hooks/useMiniSwitcher';
import { IfNeedInstallVpnExt } from '@renderer/components/IfNeedInstallVpnExt';
import StyleCenter from '@renderer/components/StyleCenter';

const { Content, Sider } = Layout;

export default function App() {
  const { isDarkMode, tokens, algorithm, setFontSize, setPrimaryColor, setBorderWidth, setContentMaxWidth, setRadiusBase, setSpacingBase, setTagColors, setHighlightColors, setGroupTagColors, setTableDensity, setButtonStyle, setMenuColors, setAvatarBadge } = useThemeStore();

  useOpenLinkHooks();
  useBackgroundMessage();
  const miniSwitcher = useMiniSwitcher();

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
        siderBg: 'transparent',
        headerBg: 'transparent',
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
        if (s.fontSize != null) setFontSize(s.fontSize);
        if (s.primaryColor) setPrimaryColor(s.primaryColor);
        if (s.borderWidth != null) setBorderWidth(s.borderWidth);
        if (s.contentMaxWidth != null) setContentMaxWidth(s.contentMaxWidth);
        if (s.radiusBase != null) setRadiusBase(s.radiusBase);
        if (s.spacingBase != null) setSpacingBase(s.spacingBase);
        if (s.rowHeight != null) setTableDensity({ rowHeight: s.rowHeight });
        if (s.rowHeightCompact != null) document.body.style.setProperty('--row-height-compact', `${s.rowHeightCompact}px`);
        if (s.tagBg || s.tagText || s.tagBorder) setTagColors({ bg: s.tagBg, text: s.tagText, border: s.tagBorder });
        if (s.highlightBg || s.highlightText) setHighlightColors({ bg: s.highlightBg, text: s.highlightText });
        if (s.groupTagBg || s.groupTagText || s.groupTagBorder) setGroupTagColors({ bg: s.groupTagBg, text: s.groupTagText, border: s.groupTagBorder });
        if (s.fieldTagBg !== undefined) document.body.style.setProperty('--field-tag-bg', s.fieldTagBg || '');
        if (s.fieldTagText !== undefined) document.body.style.setProperty('--field-tag-text', s.fieldTagText || '');
        if (s.fieldTagBorder !== undefined) document.body.style.setProperty('--field-tag-border', s.fieldTagBorder || '');
      } catch { }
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
                    background: 'var(--sider-bg)',
                    borderRight: '1px solid var(--color-border)',
                    zIndex: 10,
                  }}
                collapsedWidth={50}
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
                  <Tooltip
                    title={
                      miniSwitcher.open
                        ? 'Mini 浏览器悬浮窗当前已打开（点击手动关闭）'
                        : 'Mini 浏览器悬浮窗（默认不打开，点击手动打开）'
                    }
                    placement="right"
                  >
                    <Button
                      type={miniSwitcher.open ? 'primary' : 'text'}
                      danger={miniSwitcher.open}
                      aria-label={miniSwitcher.open ? '关闭浏览器悬浮工具' : '打开浏览器悬浮工具'}
                      onClick={() => miniSwitcher.toggleMini().catch(console.error)}
                      style={{ margin: '12px 8px', width: collapsed ? 34 : 180 }}
                    >
                      {collapsed
                        ? miniSwitcher.open
                          ? '✕'
                          : '🌐'
                        : miniSwitcher.open
                          ? '✕ 关闭 Mini 悬浮窗'
                          : '🌐 打开 Mini 悬浮窗'}
                    </Button>
                  </Tooltip>
                </div>
              </Sider>
              <Content
                className={'p-2'}
                style={{
                  maxHeight: '100vh',
                  overflow: 'auto',
                  background: customTheme.token.colorBgContainer,
                  margin: '0 auto',
                  width: '100%',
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
