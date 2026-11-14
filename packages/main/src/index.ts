import { DBServer } from '@main/db/DBServer';
import { restoreOrCreateWindow } from '@main/mainWindow.js';
import './security-restrictions';
import { app } from 'electron';
import { platform } from 'node:process';
import path from 'path';
import { IPC } from './IPC';
import { InitIPCHandler } from '@main/IPC/handles';
import { EVDInit } from 'electron-version-deployer-cli/dist/main';
import { join } from 'node:path';
import { writeError } from '@main/utils/errors';
import { resetAccountsInfo } from './helpers/resetAccountsInfoHelper';
import { evdRemoteUrl } from './const';
import { initNoteWidgetIPCHandlers } from './helpers/noteWidgetManager';
import { openBrowserSwitcher } from './helpers/browserSwitcherManager';
import { optimizeOversizedInlineNoteImages } from './helpers/metaMigration';
import { registerMediaProtocol, registerMediaSchemePrivileges } from './flowPool/mediaProtocol';
import { startFocusGuard } from './helpers/focusGuard';

registerMediaSchemePrivileges();


/**
 * Prevent electron from running multiple instances.
 */
const isSingleInstance = app.requestSingleInstanceLock();
if (!isSingleInstance) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', restoreOrCreateWindow);

/**
 * Shout down background process if all windows was closed
 */
app.on('window-all-closed', () => {
  if (platform !== 'darwin') {
    DBServer.close();
    app.quit();
  }
});

/**
 * @see https://www.electronjs.org/docs/latest/api/app#event-activate-macos Event: 'activate'.
 */
app.on('activate', restoreOrCreateWindow);

/**
 * Create the application window when the background process is ready.
 */
app
  .whenReady()
  .then(() => {
    try { registerMediaProtocol(); } catch (e) { console.error('[MediaProtocol]', e); }
    if (!import.meta.env.isDev) {
      EVDInit({
        remoteUrl: evdRemoteUrl,
        logo: `file://${join(app.getAppPath(), 'buildResources', 'icon.png')}`,
        onError(error) {
          //  记录更新检测遇到的错误
          writeError(error, 'evd');
        },
        onBeforeNewPkgInstall(next, version: string) {
          next();
        },
      });
    }

    return DBServer.init(path.join(app.getPath('userData'), 'db.sqlite')).then(() => {
      InitIPCHandler(IPC);
      initNoteWidgetIPCHandlers();
      try { startFocusGuard(); } catch (e) { console.error('[FocusGuard]', e); }
      const migration = optimizeOversizedInlineNoteImages();
      if (migration.optimized > 0) {
        console.log(`[MetaMigration] Optimized ${migration.optimized} inline image(s), saved ${Math.round(migration.savedBytes / 1024)} KB`);
      }
      resetAccountsInfo();
      return restoreOrCreateWindow().then(() => {
        if (process.env.HEDRA_SHOW_BROWSER_SWITCHER === '1' || process.argv.includes('--show-browsers')) openBrowserSwitcher();
      });
    });
  })
  .catch((e) => console.error('Failed create window:', e));
