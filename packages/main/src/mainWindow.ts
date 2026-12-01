import { app, BrowserWindow, Menu } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getMenu } from '@main/menu';

let mainWindow: InstanceType<typeof BrowserWindow> | null = null;
const secondaryWindows = new Set<InstanceType<typeof BrowserWindow>>();
let secondaryWindowSeq = 1;

function buildRendererPageUrl(query?: Record<string, string>): string {
  const isDev = !app.isPackaged;
  const devServerURL = process.env.VITE_DEV_SERVER_URL || import.meta.env.VITE_DEV_SERVER_URL;
  const localRendererUrl = pathToFileURL(
    join(app.getAppPath(), 'packages/renderer/dist/index.html'),
  ).toString();
  const base = isDev && devServerURL ? devServerURL : localRendererUrl;
  if (!query || Object.keys(query).length === 0) return base;
  try {
    const u = new URL(base);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') u.searchParams.set(k, v);
    }
    return u.toString();
  } catch {
    return base;
  }
}

function attachRendererRecovery(win: InstanceType<typeof BrowserWindow>, getUrl: () => string, label: string) {
  let recentReloads: number[] = [];
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[${label}] render-process-gone: reason=${details.reason} exitCode=${details.exitCode}`);
    if (details.reason === 'clean-exit') return;
    const now = Date.now();
    recentReloads = recentReloads.filter((ts) => now - ts < 60_000);
    if (recentReloads.length >= 3) {
      console.error(`[${label}] 1 分钟内渲染进程连续崩溃 >=3 次，停止自动重载避免死循环`);
      return;
    }
    recentReloads.push(now);
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      console.warn(`[${label}] 自动重载崩溃的界面窗口（后台任务不受影响）…`);
      win.loadURL(getUrl()).catch((err) => {
        console.error(`[${label}] 自动重载失败:`, err);
      });
    }, 600);
  });
  win.on('unresponsive', () => {
    console.warn(`[${label}] 渲染窗口暂时无响应`);
  });
}

async function createWindow() {
  const isDev = !app.isPackaged;

  mainWindow = new BrowserWindow({
    show: false, // Use the 'ready-to-show' event to show the instantiated BrowserWindow.
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // Sandbox disabled because the demo of preload script depend on the Node.js api
      webviewTag: false, // The webview tag is not recommended. Consider alternatives like an iframe or Electron's BrowserView. @see https://www.electronjs.org/docs/latest/api/webview-tag#warning
      preload: join(app.getAppPath(), 'packages/preload/dist/index.cjs'),
    },
    resizable: true,
    minWidth: 835,
    width: 835,
    height: 700,
    minHeight: 500,
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show();

    // 仅在显式指定 OPEN_DEVTOOLS=1 时自动打开 DevTools，避免开发模式下常驻 Inspector 持续占用大量渲染进程内存
    if (isDev && process.env.OPEN_DEVTOOLS === '1') {
      mainWindow?.webContents.openDevTools({
        mode: 'bottom',
      });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const pageUrl = buildRendererPageUrl();
  attachRendererRecovery(mainWindow, () => pageUrl, 'MainWindow');

  await mainWindow.loadURL(pageUrl);

  Menu.setApplicationMenu(Menu.buildFromTemplate(getMenu()));

  return mainWindow;
}

/**
 * 新建独立副窗口（双开/多开视图）：
 * 与主窗口共享同一套数据库、Muse 18198 插件服务与防抢焦点守护，但拥有完全独立的页面路由与交互状态。
 * 例如：主窗口挂在「Muse 群控」跑自动值班轮巡，副窗口可同时切到「账号管理 / Flow 批量 / 另一分组」独立操作。
 */
export async function createSecondaryWindow(options?: {
  route?: string;
}): Promise<{ windowId: number; seq: number; count: number }> {
  secondaryWindowSeq += 1;
  const seq = secondaryWindowSeq;

  const refWin =
    BrowserWindow.getFocusedWindow() ||
    (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);
  const refBounds = refWin && !refWin.isDestroyed() ? refWin.getBounds() : undefined;

  const win = new BrowserWindow({
    show: false,
    title: `Hedra自动登入 · 副窗口 #${seq}（双开独立视图）`,
    x: refBounds ? refBounds.x + 34 : undefined,
    y: refBounds ? refBounds.y + 34 : undefined,
    width: refBounds ? Math.max(960, refBounds.width) : 1120,
    height: refBounds ? Math.max(700, refBounds.height) : 760,
    minWidth: 835,
    minHeight: 500,
    resizable: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webviewTag: false,
      preload: join(app.getAppPath(), 'packages/preload/dist/index.cjs'),
    },
  });

  // 锁定副窗口标题，避免 index.html 的 <title> 覆盖掉「副窗口 #N」标识
  win.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  secondaryWindows.add(win);
  win.on('closed', () => {
    secondaryWindows.delete(win);
  });

  win.on('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
  });

  const pageUrl = buildRendererPageUrl({
    secondaryWindow: String(seq),
    initialRoute: options?.route ? String(options.route).trim() : '',
  });
  attachRendererRecovery(win, () => pageUrl, `SecondaryWindow#${seq}`);
  await win.loadURL(pageUrl);

  const mainAlive = mainWindow && !mainWindow.isDestroyed() ? 1 : 0;
  return {
    windowId: win.id,
    seq,
    count: mainAlive + secondaryWindows.size,
  };
}

/**
 * Restore an existing BrowserWindow or Create a new BrowserWindow.
 */
export async function restoreOrCreateWindow() {
  let window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;

  if (window === undefined) {
    for (const sw of secondaryWindows) {
      if (!sw.isDestroyed()) {
        window = sw;
        break;
      }
    }
  }

  if (window === undefined) {
    window = await createWindow();
  }

  if (window.isMinimized()) {
    window.restore();
  }

  if (!window.isVisible()) {
    window.show();
  }

  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }

  window.focus();
}
export { mainWindow };
