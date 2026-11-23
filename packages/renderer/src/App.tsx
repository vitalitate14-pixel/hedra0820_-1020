import { colorPrimary } from '@renderer/const';
import { RouterNameEnum } from '@renderer/enums';
import { useOpenLinkHooks } from '@renderer/hooks/useOpenLinkHooks';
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
import { useDesktopPet } from '@renderer/hooks/useDesktopPet';
import { IPC } from '@renderer/IPC';
import { IfNeedInstallVpnExt } from '@renderer/components/IfNeedInstallVpnExt';
import StyleCenter from '@renderer/components/StyleCenter';

const { Content, Sider } = Layout;

export default function App() {
  const { isDarkMode, tokens, algorithm, setFontSize, setPrimaryColor, setBorderWidth, setContentMaxWidth, setRadiusBase, setSpacingBase, setTagColors, setHighlightColors, setGroupTagColors, setTableDensity, setButtonStyle, setMenuColors, setAvatarBadge } = useThemeStore();

  useOpenLinkHooks();
  useBackgroundMessage();
  const miniSwitcher = useMiniSwitcher();
  const desktopPet = useDesktopPet();

  const urlParams = React.useMemo(() => {
    try {
      return new URLSearchParams(window.location.search);
    } catch {
      return new URLSearchParams();
    }
  }, []);
  const secondarySeq = urlParams.get('secondaryWindow');
  const initialRouteParam = React.useMemo(() => {
    const raw = (urlParams.get('initialRoute') || '').trim();
    const valid = Object.values(RouterNameEnum) as string[];
    return valid.includes(raw) ? raw : '';
  }, [urlParams]);

  const [selectedKeys, setSelectedKeys] = useState<string[]>([
    initialRouteParam || RouterNameEnum.ACCOUNTS,
  ]);
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState<boolean>(true); // 默认收起状态
  const [openingSecondary, setOpeningSecondary] = useState<boolean>(false);

  React.useEffect(() => {
    const syncFromPath = (pathname: string) => {
      const seg = String(pathname || '').replace(/^\/+/, '').split('/')[0];
      if (seg) {
        setSelectedKeys((prev) => (Array.isArray(prev) && prev[0] === seg ? prev : [seg]));
      }
    };
    syncFromPath(Router.state.location.pathname);
    const unsub = Router.subscribe((state) => {
      syncFromPath(state.location.pathname);
    });
    return () => {
      unsub();
    };
  }, []);

  React.useEffect(() => {
    if (initialRouteParam && Router.state.location.pathname !== `/${initialRouteParam}`) {
      Router.navigate(`/${initialRouteParam}`);
    }
  }, [initialRouteParam]);

  React.useEffect(() => {
    const off = IPC.on('openAuthSheetModalFromPet', () => {
      // 仅由主窗口响应桌面宠物授权跳转，避免劫持正在双开使用的副窗口
      if (secondarySeq) return;
      try {
        sessionStorage.setItem('open_auth_sheet_modal_once', '1');
      } catch {}
      setSelectedKeys([RouterNameEnum.MUSE_POOL]);
      Router.navigate(`/${RouterNameEnum.MUSE_POOL}`);
    });
    return () => {
      off?.();
    };
  }, [secondarySeq]);

  const handleOpenSecondaryWindow = async () => {
    if (openingSecondary) return;
    setOpeningSecondary(true);
    try {
      // 若当前窗口正在 Muse 群控，新建副窗口默认跳到「账号管理」，方便一边挂轮巡一边干别的
      const currentKey =
        (Array.isArray(selectedKeys) ? selectedKeys[0] : String(selectedKeys || '')) ||
        RouterNameEnum.ACCOUNTS;
      const defaultTargetRoute =
        currentKey === RouterNameEnum.MUSE_POOL ? RouterNameEnum.ACCOUNTS : RouterNameEnum.MUSE_POOL;
      await IPC.send('openSecondaryWindow', { route: defaultTargetRoute });
    } catch (err) {
      console.error('[App] openSecondaryWindow failed:', err);
    } finally {
      setOpeningSecondary(false);
    }
  };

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

  function handleRouterChange(ev: { key: string; keyPath: string[] }) {
    setSelectedKeys([ev.key]);
    Router.navigate(`/${[...ev.keyPath].reverse().join('/')}`);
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
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingBottom: 10 }}>
                    {secondarySeq && (
                      <div
                        title={`当前为独立副窗口 #${secondarySeq}（与主窗口共享数据，页面互不干扰）`}
                        style={{
                          margin: '0 8px',
                          padding: '2px 4px',
                          borderRadius: 4,
                          fontSize: 10.5,
                          textAlign: 'center',
                          fontWeight: 600,
                          color: '#0284c7',
                          background: 'rgba(14, 165, 233, 0.12)',
                          border: '1px solid rgba(14, 165, 233, 0.3)',
                          userSelect: 'none',
                        }}
                      >
                        {collapsed ? `副#${secondarySeq}` : `🪟 副窗口 #${secondarySeq}`}
                      </div>
                    )}
                    <Tooltip
                      title="新建独立副窗口（双开视图：一个窗口挂自动轮巡，另一个窗口独立干别的；快捷键 Shift+Cmd/Ctrl+N）"
                      placement="right"
                    >
                      <Button
                        type="text"
                        loading={openingSecondary}
                        aria-label="新建独立副窗口"
                        onClick={handleOpenSecondaryWindow}
                        style={{ margin: '2px 8px 0', width: collapsed ? 34 : 180 }}
                      >
                        {collapsed ? '🪟' : '🪟 新建副窗口(双开)'}
                      </Button>
                    </Tooltip>
                    <Tooltip
                      title={
                        desktopPet.petState?.open
                          ? '桌面提醒小宠当前已开启（点击隐藏）'
                          : '桌面提醒小宠（展示 17表进度 + 24表待授权精准提醒）'
                      }
                      placement="right"
                    >
                      <Button
                        type={desktopPet.petState?.open ? 'primary' : 'text'}
                        aria-label={desktopPet.petState?.open ? '关闭桌面宠物' : '打开桌面宠物'}
                        onClick={() => desktopPet.togglePet().catch(console.error)}
                        style={{ margin: '2px 8px 4px', width: collapsed ? 34 : 180 }}
                      >
                        {collapsed
                          ? '🐾'
                          : desktopPet.petState?.open
                            ? '🐾 隐藏桌面小宠'
                            : '🐾 打开桌面小宠'}
                        {(desktopPet.petState?.badgeCount || 0) > 0
                          ? ` (${desktopPet.petState?.badgeCount})`
                          : ''}
                      </Button>
                    </Tooltip>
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
                        style={{ margin: '2px 8px 0', width: collapsed ? 34 : 180 }}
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
