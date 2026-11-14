import { app, BrowserWindow, Menu } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getMenu } from '@main/menu';

let mainWindow: InstanceType<typeof BrowserWindow> | null = null;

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

  // Prefer the dev server only when running unpackaged and the URL is provided,
  // otherwise fall back to the built renderer bundle to avoid blank screens in production builds.
  const devServerURL = process.env.VITE_DEV_SERVER_URL || import.meta.env.VITE_DEV_SERVER_URL;
  const localRendererUrl = pathToFileURL(join(app.getAppPath(), 'packages/renderer/dist/index.html')).toString();
  const pageUrl =
    isDev && devServerURL
      ? devServerURL
      : localRendererUrl;

  await mainWindow.loadURL(pageUrl);

  Menu.setApplicationMenu(Menu.buildFromTemplate(getMenu()));

  return mainWindow;
}

/**
 * Restore an existing BrowserWindow or Create a new BrowserWindow.
 */
export async function restoreOrCreateWindow() {
  let window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;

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
