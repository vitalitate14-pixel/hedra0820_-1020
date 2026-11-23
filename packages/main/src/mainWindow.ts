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

  /**
   * If the 'show' property of the BrowserWindow's constructor is omitted from the initialization options,
   * it then defaults to 'true'. This can cause flickering as the window loads the html content,
   * and it also has show problematic behaviour with the closing of the window.
   * Use `show: false` and listen to the  `ready-to-show` event to show the window.
   *
   * @see https://github.com/electron/electron/issues/25012 for the afford mentioned issue.
   */
  mainWindow.on('ready-to-show', () => {
    mainWindow?.show();

    if (isDev) {
      mainWindow?.webContents.openDevTools({
        mode: 'bottom',
      });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const pageUrl = buildRendererPageUrl();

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
