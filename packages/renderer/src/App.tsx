import { RouterNameEnum } from '@renderer/enums';
import { useOpenLinkHooks } from '@renderer/hooks/useOpenLinkHooks';
import React, { useState } from 'react';
import { RouterProvider } from 'react-router-dom';
import { ConfigProvider, Layout, Menu, App as AntdApp, Tooltip, Popover } from 'antd';
import { Icon } from '@iconify/react';
import MenuItems from './menu';
import Router from './router';
import {
  THEME_PRESETS,
  buildAntdTheme,
  getThemePresetById,
  initAppThemeDOM,
  useThemePresetStore,
} from '@renderer/store/theme';
import InjectGlobalAntdApp from '@renderer/components/InjectGlobalAntdApp';
import ZhCn from 'antd/locale/zh_CN';
import { useBackgroundMessage } from '@renderer/hooks/useBackgroundMessage';
import { useMiniSwitcher } from '@renderer/hooks/useMiniSwitcher';
import { useDesktopPet } from '@renderer/hooks/useDesktopPet';
import { IPC } from '@renderer/IPC';
import { IfNeedInstallVpnExt } from '@renderer/components/IfNeedInstallVpnExt';

const { Content, Sider } = Layout;

export default function App() {
  useOpenLinkHooks();
  useBackgroundMessage();
  const miniSwitcher = useMiniSwitcher();
  const desktopPet = useDesktopPet();
  const presetId = useThemePresetStore((s) => s.presetId);
  const setPresetId = useThemePresetStore((s) => s.setPresetId);
  const activePreset = React.useMemo(() => getThemePresetById(presetId), [presetId]);
  const antdTheme = React.useMemo(() => buildAntdTheme(activePreset), [activePreset]);
  const [themePickerOpen, setThemePickerOpen] = useState(false);

  React.useEffect(() => {
    initAppThemeDOM();
  }, []);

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
  const [collapsed, setCollapsed] = useState<boolean>(true);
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

  function handleRouterChange(ev: { key: string; keyPath: string[] }) {
    setSelectedKeys([ev.key]);
    Router.navigate(`/${[...ev.keyPath].reverse().join('/')}`);
  }

  const petBadgeCount = desktopPet.petState?.badgeCount || 0;
  const petOpen = Boolean(desktopPet.petState?.open);

  const lightPresets = React.useMemo(() => THEME_PRESETS.filter((p) => !p.isDark), []);
  const darkPresets = React.useMemo(() => THEME_PRESETS.filter((p) => p.isDark), []);
  const useDarkRail = Boolean(activePreset.darkRail || activePreset.isDark);

  const renderPresetBtn = (item: (typeof THEME_PRESETS)[number]) => {
    const active = item.id === activePreset.id;
    return (
      <button
        key={item.id}
        type="button"
        className={`theme-picker-item ${active ? 'is-active' : ''}`}
        onClick={() => {
          setPresetId(item.id);
          setThemePickerOpen(false);
        }}
      >
        <span className="theme-picker-swatch" aria-hidden="true">
          <span style={{ background: item.swatchSecondary }} />
          <span style={{ background: item.swatch }} />
        </span>
        <span className="theme-picker-meta">
          <span className="theme-picker-name">{item.name}</span>
          <span className="theme-picker-desc">{item.desc}</span>
        </span>
      </button>
    );
  };

  const themePickerContent = (
    <div className="theme-picker-panel">
      <div className="theme-picker-title">
        <span>主题配色</span>
        <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-subtle)' }}>浅色 6 + 暗色 2</span>
      </div>
      <div className="theme-picker-group-label">浅色系</div>
      <div className="theme-picker-grid">{lightPresets.map(renderPresetBtn)}</div>
      <div className="theme-picker-group-label">全暗色</div>
      <div className="theme-picker-grid">{darkPresets.map(renderPresetBtn)}</div>
    </div>
  );

  return (
    <ConfigProvider theme={antdTheme} locale={ZhCn}>
      <AntdApp>
        <IfNeedInstallVpnExt />
        <InjectGlobalAntdApp />
        <Layout hasSider style={{ height: '100vh', maxHeight: '100vh', overflow: 'hidden' }}>
          <Sider
            className={useDarkRail ? 'app-sider app-sider--dark-rail' : 'app-sider'}
            collapsible={false}
            collapsed={collapsed}
            width={192}
            collapsedWidth={56}
            style={{ zIndex: 10 }}
          >
            <div className="flex flex-col justify-between h-full">
              <div style={{ paddingTop: 6 }}>
                <Menu
                  selectedKeys={selectedKeys}
                  theme={useDarkRail ? 'dark' : 'light'}
                  mode="inline"
                  multiple={false}
                  items={MenuItems}
                  onClick={handleRouterChange}
                  inlineIndent={14}
                  onOpenChange={(keys) => setOpenKeys(keys)}
                  openKeys={collapsed ? [] : openKeys}
                  inlineCollapsed={collapsed}
                />
              </div>

              <div className="app-rail-footer">
                {secondarySeq && (
                  <div
                    className="app-rail-secondary-tag"
                    title={`当前为独立副窗口 #${secondarySeq}（与主窗口共享数据，页面互不干扰）`}
                  >
                    {collapsed ? `副#${secondarySeq}` : `独立副窗口 #${secondarySeq}`}
                  </div>
                )}

                <Tooltip
                  title="新建独立副窗口（双开视图：一个窗口挂自动轮巡，另一个窗口独立干别的；快捷键 Shift+Cmd/Ctrl+N）"
                  placement="right"
                >
                  <button
                    type="button"
                    disabled={openingSecondary}
                    aria-label="新建独立副窗口"
                    className={`app-rail-util-btn ${collapsed ? 'is-collapsed' : ''}`}
                    onClick={handleOpenSecondaryWindow}
                  >
                    <Icon
                      icon={openingSecondary ? 'mdi:loading' : 'mdi:dock-window'}
                      width={18}
                      className={openingSecondary ? 'spin' : undefined}
                    />
                    {!collapsed && <span>新建副窗口(双开)</span>}
                  </button>
                </Tooltip>

                <Tooltip
                  title={
                    petOpen
                      ? '桌面提醒小宠当前已开启（点击隐藏）'
                      : '桌面提醒小宠（展示 17表进度 + 24表待授权精准提醒）'
                  }
                  placement="right"
                >
                  <button
                    type="button"
                    aria-label={petOpen ? '关闭桌面宠物' : '打开桌面宠物'}
                    className={`app-rail-util-btn ${collapsed ? 'is-collapsed' : ''} ${petOpen ? 'is-active' : ''}`}
                    onClick={() => desktopPet.togglePet().catch(console.error)}
                  >
                    <Icon icon={petOpen ? 'mdi:paw' : 'mdi:paw-outline'} width={18} />
                    {!collapsed && <span>{petOpen ? '隐藏桌面小宠' : '打开桌面小宠'}</span>}
                    {petBadgeCount > 0 ? (
                      collapsed ? (
                        <span className="app-rail-util-dot" style={{ background: 'var(--color-danger)' }} />
                      ) : (
                        <span className="app-rail-util-badge">{petBadgeCount}</span>
                      )
                    ) : (
                      petOpen && collapsed && <span className="app-rail-util-dot" />
                    )}
                  </button>
                </Tooltip>

                <Tooltip
                  title={
                    miniSwitcher.open
                      ? 'Mini 浏览器悬浮窗当前已打开（点击手动关闭）'
                      : 'Mini 浏览器悬浮窗（默认不打开，点击手动打开）'
                  }
                  placement="right"
                >
                  <button
                    type="button"
                    aria-label={miniSwitcher.open ? '关闭浏览器悬浮工具' : '打开浏览器悬浮工具'}
                    className={`app-rail-util-btn ${collapsed ? 'is-collapsed' : ''} ${miniSwitcher.open ? 'is-danger-active' : ''}`}
                    onClick={() => miniSwitcher.toggleMini().catch(console.error)}
                  >
                    <Icon
                      icon={
                        miniSwitcher.open
                          ? 'mdi:close-circle-outline'
                          : 'mdi:picture-in-picture-bottom-right-outline'
                      }
                      width={18}
                    />
                    {!collapsed && (
                      <span>{miniSwitcher.open ? '关闭 Mini 悬浮窗' : '打开 Mini 悬浮窗'}</span>
                    )}
                  </button>
                </Tooltip>

                <Popover
                  content={themePickerContent}
                  trigger="click"
                  placement="rightBottom"
                  open={themePickerOpen}
                  onOpenChange={setThemePickerOpen}
                >
                  <Tooltip title={`主题配色：${activePreset.name}`} placement="right">
                    <button
                      type="button"
                      aria-label="切换主题配色"
                      className={`app-rail-util-btn ${collapsed ? 'is-collapsed' : ''}`}
                    >
                      <Icon icon="mdi:palette-outline" width={18} />
                      {!collapsed && <span>{activePreset.name}</span>}
                      {!collapsed && (
                        <span
                          className="app-rail-theme-dot"
                          style={{ background: activePreset.swatch }}
                        />
                      )}
                    </button>
                  </Tooltip>
                </Popover>

                <Tooltip title={collapsed ? '展开侧栏' : '收起侧栏'} placement="right">
                  <button
                    type="button"
                    aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
                    className={`app-rail-util-btn ${collapsed ? 'is-collapsed' : ''}`}
                    onClick={() => setCollapsed((v) => !v)}
                  >
                    <Icon
                      icon={collapsed ? 'mdi:chevron-double-right' : 'mdi:chevron-double-left'}
                      width={18}
                    />
                    {!collapsed && <span>收起侧栏</span>}
                  </button>
                </Tooltip>
              </div>
            </div>
          </Sider>
          <Content
            className="app-main-content"
            style={{
              display: 'block',
              flex: 1,
              minWidth: 0,
              height: '100vh',
              maxHeight: '100vh',
              overflow: 'auto',
              padding: 0,
            }}
          >
            <RouterProvider router={Router} />
          </Content>
        </Layout>
      </AntdApp>
    </ConfigProvider>
  );
}
