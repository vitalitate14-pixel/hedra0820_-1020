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
import { pathToFileURL } from 'node:url';
import { writeError } from '@main/utils/errors';
import { resetAccountsInfo } from './helpers/resetAccountsInfoHelper';
import { evdRemoteUrl } from './const';
import { initNoteWidgetIPCHandlers } from './helpers/noteWidgetManager';
import { openBrowserSwitcher } from './helpers/browserSwitcherManager';
import { optimizeOversizedInlineNoteImages } from './helpers/metaMigration';
import { registerMediaProtocol, registerMediaSchemePrivileges } from './flowPool/mediaProtocol';
import { startFocusGuard } from './helpers/focusGuard';
import { syncRunningAccountBrowsers } from './helpers/runningAccountBrowsers';
import { firefoxPoolManager } from './firefoxPool/manager';
import { musePoolManager } from './musePool/manager';
import { initAuthSheetAndPetOnBoot } from './helpers/petWindowManager';
import { startAiApiServer } from './aiApi/server';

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
        logo: pathToFileURL(join(app.getAppPath(), 'buildResources', 'icon.png')).href,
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
      void syncRunningAccountBrowsers(true).catch((e) => console.error('[RunningBrowserSync]', e));
      if (firefoxPoolManager.hasAnyBindings()) {
        void musePoolManager.ensureStarted().catch((e) => console.error('[MusePoolInit]', e));
      }
      try {
        startAiApiServer();
      } catch (e) {
        console.error('[AiApi]', e);
      }
      try {
        initAuthSheetAndPetOnBoot();
      } catch (e) {
        console.error('[DesktopPetInit]', e);
      }
      return restoreOrCreateWindow().then(() => {
        if (process.env.HEDRA_SHOW_BROWSER_SWITCHER === '1' || process.argv.includes('--show-browsers')) openBrowserSwitcher();
      });
    });
  })
  .catch((e) => console.error('Failed create window:', e));
