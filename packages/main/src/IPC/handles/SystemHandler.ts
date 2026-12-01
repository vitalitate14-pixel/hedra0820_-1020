import { app, shell, clipboard } from 'electron';
import { existsSync, statSync, mkdirSync, writeFileSync, copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { IPCMain } from '@main/IPC/IPCMain';
import { taskManager } from '@main/modules/taskManager';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { checkIfNeedInstallVpnExt, installVpnExtIfNeeded } from '@main/helpers/installVpnExt';
import {
  spawnFallbackOpen,
  guessChromeExecutablePath,
  isPidAlive,
  launchChromeWithExtensions,
  sysDirToPidMap,
} from '@main/helpers/chromeOperator';
import { autoOpenBrowserSwitcher } from '@main/helpers/browserSwitcherManager';
import { getFocusGuardStatus, pauseFocusGuard } from '@main/helpers/focusGuard';
import { createNoteWidget, toggleNoteWidget } from '@main/helpers/noteWidgetManager';
import { createSecondaryWindow } from '@main/mainWindow';
import { firefoxPoolManager } from '@main/firefoxPool/manager';
import { musePoolManager } from '@main/musePool/manager';
import {
  findRunningPidForAccountEmail,
  scanRunningSystemChromeProfiles,
  syncRunningAccountBrowsers,
} from '@main/helpers/runningAccountBrowsers';

import {
  ensureBaseDataPath,
  setBaseDataPath,
  pickBaseDataPathDialog,
  readTemplate,
  saveTemplate,
  importTemplateInteractive,
  hasSeededProfileByEmail,
  ensureSeedProfileForEmail,
  forceWriteTemplateToAllCandidates,
  removeProfileByEmail,
  getProfilesRoot,
  sanitizeForFolder,
} from '@main/helpers/bookmarksTemplate';

import { getAccountMeta, setAccountMeta, removeAccountMeta } from '@main/helpers/metaStore';
import {
  startFbBanCheck,
  stopFbBanCheck,
  getFbBanCheckProgress,
  getFbBanCheckHistory,
} from '@main/modules/FbBanEmailChecker';
import { getMuseCloudLinkStatusMap } from '@main/modules/MuseCloudLinkStore';
import {
  appendPasswordBackupBatch,
  findPasswordBackupBatch,
  getPasswordBackupFilePath,
  listPasswordBackupBatches,
  type PasswordBackupItem,
} from '@main/modules/PasswordBackupStore';
import { append2FABackup, getGoogle2FABackupPath } from '@main/modules/ChangeGoogle2FA';
import { enableChromeDevModeForAccounts } from '@main/modules/ChromeDevModeEnabler';
import {
  batchInstallUnpackedExtensionForAccounts,
  getBatchInstallExtensionProgress,
  pickUnpackedExtensionDir,
  stopBatchInstallUnpackedExtension,
} from '@main/modules/ChromeExtensionBatchInstaller';
import { lowDb } from '@main/lowdb';
import {
  getMuseInvitePoolState,
  addMuseInviteCodes,
  removeMuseInviteCode,
  updateMuseInviteMaxUses,
  clearExhaustedMuseInviteCodes,
  resetMuseAccountRedemptions,
  removeCollectedMuseInviteCode,
  clearCollectedMuseInviteCodes,
  transferCollectedCodesToRedeemPool,
} from '@main/modules/MuseInviteStore';

const localOpenMap: Record<number, number> = {};

type SystemProfileExtensionInfo = {
  id: string;
  name: string;
  version: string;
  path: string;
  icon?: string;
  installTime?: string;
};

function getSystemChromeRootPath() {
  const roots: string[] = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const roaming = process.env.APPDATA || '';
    if (local) roots.push(join(local, 'Google', 'Chrome', 'User Data'));
    if (roaming) roots.push(join(roaming, 'Google', 'Chrome', 'User Data'));
    roots.push('C:/Program Files/Google/Chrome/User Data');
    roots.push('C:/Program Files (x86)/Google/Chrome/User Data');
  } else if (process.platform === 'darwin') {
    const home = process.env.HOME || app.getPath('home');
    roots.push(join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
  } else {
    const home = process.env.HOME || app.getPath('home');
    roots.push(join(home, '.config', 'google-chrome'));
    roots.push(join(home, '.config', 'chromium'));
  }
  return roots.find((p) => existsSync(p)) || '';
}

function findExtensionsInSystemProfile(profileRoot: string): SystemProfileExtensionInfo[] {
  const results: SystemProfileExtensionInfo[] = [];
  const seenIds = new Set<string>();
  // 系统 Chrome 的 profile 通常是:
  // 1) .../User Data/Profile 1/{Preferences, Extensions,...}
  // 2) .../User Data/Default/{Preferences, Extensions,...}
  // 仅在少数自定义场景才可能出现嵌套 Default。
  const directDir = profileRoot;
  const nestedDir = join(profileRoot, 'Default');
  const hasDirectLayout =
    existsSync(join(directDir, 'Preferences')) ||
    existsSync(join(directDir, 'Secure Preferences')) ||
    existsSync(join(directDir, 'Extensions'));
  const defDir = hasDirectLayout ? directDir : nestedDir;

  const readExtensionInfo = (extPath: string, id: string, fallbackName: string): SystemProfileExtensionInfo | null => {
    try {
      const manifestPath = join(extPath, 'manifest.json');
      if (!existsSync(manifestPath)) return null;

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      let name = manifest.name || fallbackName || id;
      const version = manifest.version || '0.0.0';

      if (name.startsWith('__MSG_') && name.endsWith('__')) {
        try {
          const msgKey = name.slice(6, -2);
          const defaultLocale = manifest.default_locale || 'en';
          const localesToCheck = [defaultLocale, 'en', 'en_US', 'zh_CN', 'zh'];
          for (const locale of localesToCheck) {
            const msgPath = join(extPath, '_locales', locale, 'messages.json');
            if (!existsSync(msgPath)) continue;
            const msgs = JSON.parse(readFileSync(msgPath, 'utf-8'));
            if (msgs[msgKey]?.message) {
              name = msgs[msgKey].message;
              break;
            }
          }
        } catch { }
      }

      let iconPath = '';
      if (manifest.icons) {
        const iconFile = manifest.icons['128'] || manifest.icons['48'] || manifest.icons['16'] || Object.values(manifest.icons)[0];
        if (iconFile) {
          const fullIconPath = join(extPath, String(iconFile));
          if (existsSync(fullIconPath)) {
            try {
              const iconBuf = readFileSync(fullIconPath);
              const ext = fullIconPath.split('.').pop()?.toLowerCase() || 'png';
              const mimeType = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`;
              iconPath = `data:${mimeType};base64,${iconBuf.toString('base64')}`;
            } catch { }
          }
        }
      }

      let installTime = '';
      try {
        const stats = statSync(manifestPath);
        const date = new Date(stats.mtime);
        const pad = (n: number) => n.toString().padStart(2, '0');
        installTime = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
      } catch { }

      return { id, name, version, path: extPath, icon: iconPath, installTime };
    } catch {
      return null;
    }
  };

  const prefFiles = ['Preferences', 'Secure Preferences'];
  for (const pFile of prefFiles) {
    const prefPath = join(defDir, pFile);
    if (!existsSync(prefPath)) continue;
    try {
      const pref = JSON.parse(readFileSync(prefPath, 'utf-8') || '{}');
      const settings = pref.extensions?.settings || {};
      for (const [id, data] of Object.entries(settings)) {
        if (id === 'theme' || seenIds.has(id)) continue;
        const anyData = data as any;
        const extPath = anyData.path;
        if (!extPath) continue;

        let finalPath = '';
        const tryPaths = [
          join(defDir, extPath),
          join(profileRoot, extPath),
          join(profileRoot, '..', extPath),
        ];
        if (typeof extPath === 'string' && (extPath.startsWith('/') || /^[A-Za-z]:\\/.test(extPath))) {
          if (existsSync(extPath)) finalPath = extPath;
        } else {
          finalPath = tryPaths.find((p) => existsSync(p)) || '';
        }
        if (!finalPath) continue;

        let info = readExtensionInfo(finalPath, id, anyData.name || id);
        if (!info) {
          try {
            const versions = readdirSync(finalPath, { withFileTypes: true })
              .filter((d) => d.isDirectory())
              .map((d) => d.name)
              .sort()
              .reverse();
            if (versions.length) {
              info = readExtensionInfo(join(finalPath, versions[0]), id, anyData.name || id);
            }
          } catch { }
        }
        if (info) {
          results.push(info);
          seenIds.add(id);
        }
      }
    } catch { }
  }

  const extDir = join(defDir, 'Extensions');
  if (existsSync(extDir)) {
    try {
      const entries = readdirSync(extDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        if (seenIds.has(id)) continue;
        const idDir = join(extDir, id);
        let info: SystemProfileExtensionInfo | null = null;
        try {
          const versions = readdirSync(idDir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
            .sort()
            .reverse();
          if (versions.length) {
            info = readExtensionInfo(join(idDir, versions[0]), id, id);
          } else {
            info = readExtensionInfo(idDir, id, id);
          }
        } catch { }
        if (info) {
          results.push(info);
          seenIds.add(id);
        }
      }
    } catch { }
  }

  return results;
}

export function SystemHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
  // 焦点保安
  IPC.on('focusGuardStatus', async () => getFocusGuardStatus());
  IPC.on('focusGuardPause', async (minutes) => pauseFocusGuard(Number(minutes) || 0));

  // 基础
  IPC.on('openLink', async (link) => {
    if (/^(https?):\/\//i.test(String(link))) await shell.openExternal(String(link));
  });
  IPC.on('getInjectGlobalVars', async () => ({ userDataFolder: app.getPath('userData') }));
  IPC.on('guessChromeExecutablePath', () => guessChromeExecutablePath());
  IPC.on('browserPathExistAndExecutable', async (path) => detectBrowserIsExecutable(path));

  //  根据账号 ID 置顶浏览器（已移除）

  // VPN
  IPC.on('installVpnExtIfNeeded', async () => installVpnExtIfNeeded());
  IPC.on('checkIfNeedInstallVpnExt', async () => checkIfNeedInstallVpnExt());

  // 扩展插件
  IPC.on('openExtensionFolder', async () => {
    const settings = lowDb.get('settings').value();
    let extDir = join(app.getPath('userData'), 'extensions');
    if (settings?.extensionsPath && existsSync(settings.extensionsPath)) {
      extDir = settings.extensionsPath;
    }
    if (!existsSync(extDir)) {
      mkdirSync(extDir, { recursive: true });
    }
    await shell.openPath(extDir);
  });

  IPC.on('pickExtensionsPath', async () => {
    const { dialog } = require('electron');
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: '选择扩展插件文件夹',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const selectedPath = result.filePaths[0];
    const oldSettings = lowDb.get('settings').value();
    lowDb.set('settings', { ...oldSettings, extensionsPath: selectedPath }).write();
    return { path: selectedPath };
  });

  // 路径/模板
  IPC.on('getBaseDataPath', async () => ensureBaseDataPath());
  IPC.on('setBaseDataPath', async (payload) => {
    try {
      setBaseDataPath(String(payload?.path || '').trim());
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message || String(error) };
    }
  });
  IPC.on('pickBaseDataPath', async () => {
    const p = pickBaseDataPathDialog();
    return p ? { ok: true, path: p } : { ok: false, canceled: true };
  });
  IPC.on('getPresetBookmarks', async () => ({ ...readTemplate() }));
  IPC.on('savePresetBookmarks', async (payload) => {
    const entries = Array.isArray(payload?.entries) ? payload.entries : [];
    return { ok: true, ...saveTemplate(entries) };
  });
  IPC.on('importPresetBookmarks', async () => {
    const r = importTemplateInteractive();
    return r?.ok ? r : { ok: false, error: r?.error || '导入失败' };
  });

  // 下发书签：覆盖写（带备份），仅写已有候选 + 稳定目录
  IPC.on('applyBookmarksToIds', async (ids) => {
    const list = normIds(ids);
    if (!list.length) return { ok: false, error: '没有收到账号 ID' };
    const { db } = await import('@main/db/DBServer');

    const tmpl = readTemplate();
    const locks = ['SingletonLock', 'SingletonCookie', 'LOCK', 'lockfile'];
    const isLocked = (dir: string) =>
      locks.some((f) => existsSync(join(dir, f)) || existsSync(join(dir, 'Default', f)));

    const result = {
      total: list.length,
      updated: 0,
      locked: [] as number[],
      missing: [] as number[],
      errors: [] as any[],
    };

    for (const id of list) {
      try {
        const acc = await db.Account.getAccountById(id);
        const email = acc?.email;
        if (!email) {
          result.missing.push(id);
          continue;
        }

        // 只确保稳定目录存在
        const root = ensureSeedProfileForEmail(email, { forceBookmarks: true });
        const def = join(root, 'Default');
        mkdirSync(def, { recursive: true });

        // 把模板写入所有“已存在”的候选 + 稳定目录（不新建）
        forceWriteTemplateToAllCandidates(email);

        if (isLocked(root) || isLocked(def)) {
          result.locked.push(id);
          continue;
        }

        // 稳定目录覆盖写（带备份）
        const dst = join(def, 'Bookmarks');
        if (existsSync(dst)) {
          const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
          copyFileSync(dst, dst + `.bak.${ts}`);
        }
        writeFileSync(dst, JSON.stringify(tmpl.data, null, 2), 'utf-8');
        result.updated++;
      } catch (e: any) {
        result.errors.push({ id, error: e?.message || String(e) });
      }
    }
    return { ok: true, ...result };
  });

  // 设置：窗口自动排列
  IPC.on('getAppSettings', async () => {
    const { db } = await import('@main/db/DBServer');
    return db.Settings.getSettings();
  });
  IPC.on('updateAppSettings', async (payload) => {
    const { db } = await import('@main/db/DBServer');
    await db.Settings.updateSettings(payload || {} as any);
  });

  IPC.on('toggleNoteWidget', async (payload) => {
    toggleNoteWidget(payload || {});
  });

  // 样式中心独立窗口功能已取消，统一保留设置页抽屉

  // macOS：触发一次最小 AppleScript 调用，引出权限弹窗
  IPC.on('triggerMacAutomationCheck', async () => {
    try {
      if (process.platform !== 'darwin') return { ok: false, note: 'only macOS' };
      const cmd = `osascript -e ${JSON.stringify('tell application "Google Chrome" to get name of window 1')}`;
      await new Promise<void>((resolve) => {
        require('child_process').exec(cmd, () => resolve());
      });
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  // 系统 Chrome 用户配置列表（不影响现有账号体系）
  IPC.on('getSystemChromeProfiles', async () => {
    try {
      const roots: string[] = [];
      if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA || '';
        const roaming = process.env.APPDATA || '';
        if (local) roots.push(join(local, 'Google', 'Chrome', 'User Data'));
        if (roaming) roots.push(join(roaming, 'Google', 'Chrome', 'User Data'));
        // 可能的便携式安装位置（尽力而为）
        roots.push('C:/Program Files/Google/Chrome/User Data');
        roots.push('C:/Program Files (x86)/Google/Chrome/User Data');
      } else if (process.platform === 'darwin') {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
      } else {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, '.config', 'google-chrome'));
        roots.push(join(home, '.config', 'chromium'));
      }

      const root = roots.find((p) => existsSync(p)) || '';
      if (!root) return [];

      const fs = await import('node:fs');
      const entries = fs.readdirSync(root, { withFileTypes: true });
      const candidates = entries
        .filter((ent) => ent.isDirectory())
        .map((ent) => ent.name)
        .filter((name) => name === 'Default' || /^Profile \d+$/i.test(name));

      const readProfileInfo = (dir: string) => {
        try {
          const prefPath = join(root, dir, 'Preferences');
          if (!existsSync(prefPath)) return { directory: dir } as any;
          const content = fs.readFileSync(prefPath, 'utf-8');
          const json = JSON.parse(content || '{}');
          const prof = json?.profile || {};
          const infoArr = Array.isArray(json?.account_info) ? json.account_info : [];
          const primaryInfo = infoArr.find((it: any) => it?.is_child_account === false) || infoArr[0] || {};
          const gaiaName = primaryInfo?.full_name || primaryInfo?.given_name || primaryInfo?.email;
          const email = typeof primaryInfo?.email === 'string' ? primaryInfo.email : undefined;
          const userName = prof?.user_name || prof?.gaia_name;
          const avatarUrl = primaryInfo?.picture_url || json?.gaia_info?.picture_url || prof?.avatar_url;
          return {
            directory: dir,
            name: prof.name || (dir === 'Default' ? 'Default' : dir),
            gaiaName,
            email,
            userName,
            avatarUrl,
          };
        } catch {
          return { directory: dir } as any;
        }
      };

      return candidates.map(readProfileInfo);
    } catch (e) {
      console.error(e);
      return [];
    }
  });

  // —— 系统 Chrome 用户：打开 ——
  const sysOpenMap: Record<string, number> = {};
  IPC.on('openSystemProfiles', async (directories, urlMap) => {
    try {
      const dirs: string[] = Array.isArray(directories) ? directories.filter(Boolean) : [];
      const pathMap: Record<string, string> = {};
      const roots: string[] = [];
      if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA || '';
        if (local) roots.push(join(local, 'Google', 'Chrome', 'User Data'));
      } else if (process.platform === 'darwin') {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
      } else {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, '.config', 'google-chrome'));
        roots.push(join(home, '.config', 'chromium'));
      }
      const root = roots.find((p) => existsSync(p));
      if (!root) return {} as Record<string, number>;

      const { db } = await import('@main/db/DBServer');
      const settings = await db.Settings.getSettings();
      const chromePath = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
      if (!chromePath) return {} as Record<string, number>;

      const out: Record<string, number> = {};
      for (const dir of dirs) {
        const userDataDir = root; // 系统用户统一的 root
        const url = (urlMap && typeof urlMap[dir] === 'string' && urlMap[dir]) ? urlMap[dir] : 'https://www.hedra.com/';
        try {
          const pid = (await launchChromeWithExtensions(chromePath, userDataDir, url, dir)) ?? 0;
          out[dir] = pid;
          if (pid) {
            sysOpenMap[dir] = pid;
            sysDirToPidMap.set(dir, pid);
            if (settings?.enableNoteWidget !== false) {
              createNoteWidget(pid, { systemDir: dir });
            }
          }
        } catch { }
      }
      if (Object.values(out).some(pid => pid > 0)) autoOpenBrowserSwitcher();
      return out;
    } catch (e) {
      console.error(e);
      return {} as Record<string, number>;
    }
  });

  // —— 系统 Chrome 用户：关闭 ——（基于记录的 pid 关闭）
  IPC.on('closeSystemProfiles', async (directories) => {
    try {
      const dirs: string[] = Array.isArray(directories) ? directories.filter(Boolean) : [];
      // 平台相关：尝试根据命令行参数匹配并关闭所有对应 profile 的 Chrome 进程
      const closeExtraByScan = async (dir: string) => {
        try {
          if (process.platform === 'win32') {
            // 使用 PowerShell JSON 输出查询 chrome.exe 完整命令行，避免 Format-Table 截断
            const { listWindowsProcesses, killWindowsProcessTree } = await import('@main/helpers/win32ProcessHelper');
            const procs = await listWindowsProcesses(true);
            const escapedDir = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const re = new RegExp(`--profile-directory\\s*=\\s*"?${escapedDir}"?(?:\\s|$)`, 'i');
            for (const p of procs) {
              if (!/^chrome(\.exe)?$/i.test(p.name)) continue;
              if (re.test(p.commandLine)) {
                await killWindowsProcessTree(p.pid);
              }
            }
          } else {
            const { execSync } = require('node:child_process');
            // macOS/Linux: 使用更完整的参数列，避免命令行被截断
            const out: string = execSync('ps -axo pid,args | grep -i "[c]hrome"', { encoding: 'utf8' });
            const lines = out.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean);
            for (const line of lines) {
              const m = line.match(/^(\d+)\s+(.*)$/);
              if (!m) continue;
              const pid = Number(m[1]);
              const cmd = m[2] || '';
              const re = new RegExp(`--profile-directory\\s*=\\s*\\\"?${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\\"?`, 'i');
              if (re.test(cmd)) {
                try { process.kill(pid, 'SIGTERM'); } catch { }
              }
            }
          }
        } catch { }
      };
      // macOS 额外兜底：尝试通过 AppleScript 关闭匹配 profile 的标签页/窗口
      const closeByAppleScript = async (dir: string) => {
        if (process.platform !== 'darwin') return;
        try {
          const { execSync } = require('node:child_process');
          // 遍历窗口和标签，关闭标题或 URL 中包含 profile 目录名的标签；若窗口空了则关闭窗口
          const osa = `
            on run argv
              set target to item 1 of argv
              tell application "Google Chrome"
                repeat with w in windows
                  set tabsToClose to {}
                  set i to 1
                  repeat with t in tabs of w
                    set ti to title of t as string
                    set tu to URL of t as string
                    if (ti contains target) or (tu contains target) then
                      set end of tabsToClose to i
                    end if
                    set i to i + 1
                  end repeat
                  repeat with idx in reverse of tabsToClose
                    try
                      close tab (idx as integer) of w
                    end try
                  end repeat
                  if (number of tabs of w is 0) then try close w end try
                end repeat
              end tell
            end run`;
          execSync(`osascript -e ${JSON.stringify(osa)} ${JSON.stringify(dir)}`);
        } catch { }
      };
      const killPidTree = (pid?: number) => {
        if (!pid) return;
        try {
          if (process.platform === 'win32') {
            require('node:child_process').execSync(`taskkill /PID ${pid} /T /F`);
          } else {
            process.kill(pid);
          }
        } catch { }
      };
      for (const dir of dirs) {
        const pid = sysOpenMap[dir];
        if (pid && isPidAlive(pid)) { killPidTree(pid); }
        // 兜底：扫描系统进程，关闭所有命令行中带有该 profile 的 Chrome
        await closeExtraByScan(dir);
        // macOS 再兜底：尝试关闭包含目录名的标签页/空窗口
        await closeByAppleScript(dir);
        delete sysOpenMap[dir];
        sysDirToPidMap.delete(dir);
      }
    } catch { }
  });

  // —— 系统 Chrome 用户：状态 ——（pid 为主，锁文件为兜底）
  IPC.on('getSystemProfileOpenStates', async (directories) => {
    try {
      const dirs: string[] = Array.isArray(directories) ? directories.filter(Boolean) : [];
      const roots: string[] = [];
      if (process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA || '';
        if (local) roots.push(join(local, 'Google', 'Chrome', 'User Data'));
      } else if (process.platform === 'darwin') {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, 'Library', 'Application Support', 'Google', 'Chrome'));
      } else {
        const home = process.env.HOME || app.getPath('home');
        roots.push(join(home, '.config', 'google-chrome'));
        roots.push(join(home, '.config', 'chromium'));
      }
      const root = roots.find((p) => existsSync(p));
      const locks = ['SingletonLock', 'SingletonCookie', 'LOCK', 'lockfile'];
      const states: Record<string, boolean> = {};
      const unresolvedDirs: string[] = [];
      for (const dir of dirs) {
        const pid = sysOpenMap[dir];
        if (pid && isPidAlive(pid)) {
          states[dir] = true;
        } else {
          if (pid) delete sysOpenMap[dir];
          unresolvedDirs.push(dir);
        }
      }
      if (unresolvedDirs.length > 0) {
        const scanned = root
          ? await scanRunningSystemChromeProfiles(root).catch(() => new Map<string, number>())
          : new Map<string, number>();
        for (const dir of unresolvedDirs) {
          const scannedPid = scanned.get(dir);
          if (scannedPid && isPidAlive(scannedPid)) {
            sysOpenMap[dir] = scannedPid;
            states[dir] = true;
            continue;
          }
          // 锁文件兜底
          if (root) {
            const dirPath = join(root, dir);
            states[dir] = locks.some((f) => existsSync(join(dirPath, f)) || existsSync(join(dirPath, 'Default', f)));
          } else {
            states[dir] = false;
          }
        }
      }
      return states;
    } catch {
      return {} as Record<string, boolean>;
    }
  });

  // —— 系统 Chrome 用户：标签/备注 —— 存入 lowdb.accountMeta，key = `sys:${directory}`
  IPC.on('getSystemProfileMeta', async (directories) => {
    const list: string[] = Array.isArray(directories) ? directories.filter(Boolean) : [];
    const { lowDb } = await import('@main/lowdb');
    const map = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
    const out: Record<string, { tags: string[]; note: string; badges?: string[]; thumbnails?: any[] }> = {};
    for (const dir of list) {
      const k = `sys:${dir}`;
      const v = map[k] || { tags: [], note: '' };
      out[dir] = {
        tags: Array.isArray(v.tags) ? v.tags : [],
        note: typeof v.note === 'string' ? v.note : '',
        badges: Array.isArray(v.badges) ? v.badges : undefined,
        thumbnails: Array.isArray(v.thumbnails) ? v.thumbnails : undefined,
      };
    }
    return out;
  });
  IPC.on('setSystemProfileMeta', async (payload) => {
    const dir = String(payload?.directory || '');
    if (!dir) return;
    const { lowDb } = await import('@main/lowdb');
    const k = `sys:${dir}`;
    const prev = (lowDb.get(`accountMeta.${k}`).value() as any) || { tags: [], note: '' };
    const next = {
      tags: payload?.tags ? [...new Set((payload.tags || []).filter(Boolean))] : (prev.tags || []),
      note: typeof payload?.note === 'string' ? payload.note : (prev.note || ''),
      badges: payload?.badges !== undefined ? payload.badges : prev.badges,
      thumbnails: payload?.thumbnails !== undefined ? payload.thumbnails : prev.thumbnails,
    };
    lowDb.set(`accountMeta.${k}`, next).write();
  });

  IPC.on('getSystemProfileExtensions', async (directories) => {
    try {
      const dirs: string[] = Array.isArray(directories) ? directories.filter(Boolean) : [];
      if (!dirs.length) return {} as Record<string, SystemProfileExtensionInfo[]>;
      const root = getSystemChromeRootPath();
      if (!root) return {} as Record<string, SystemProfileExtensionInfo[]>;
      const out: Record<string, SystemProfileExtensionInfo[]> = {};
      for (const dir of dirs) {
        const profileRoot = join(root, dir);
        out[dir] = existsSync(profileRoot) ? findExtensionsInSystemProfile(profileRoot) : [];
      }
      return out;
    } catch {
      return {} as Record<string, SystemProfileExtensionInfo[]>;
    }
  });

  // 标签/备注
  IPC.on('getAccountMeta', async (ids) => getAccountMeta(normIds(ids)));
  IPC.on('setAccountMeta', async ({ id, tags, note, badges, thumbnails, lastOpenTimeByGroup, runningGroups }) => {
    if (!Number.isFinite(id)) return '缺少 id';
    setAccountMeta(id, {
      tags: tags,
      note: note,
      badges: badges,
      thumbnails: thumbnails,
      lastOpenTimeByGroup: lastOpenTimeByGroup,
      runningGroups: runningGroups,
    });
    IPC.send('accountMetaChange', id);
    IPC.send('accountDataChange');
    musePoolManager.notifyExternalAccountMetaUpdated();
    return '';
  });

  const normalizeGroupList = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const clean = item.trim();
      if (!clean || ['全部', '未分组'].includes(clean)) continue;
      if (/^[\s\u200B]*ord:/i.test(clean) || clean.startsWith('__ord_')) continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  };

  // 全局分组同步（后端原子收口：支持多分组共存，重命名/删组仅精准处理目标分组名）
  IPC.on('renameAccountGroup', async (oldName, newName) => {
    const cleanOld = typeof oldName === 'string' ? oldName.trim() : '';
    const cleanNew = typeof newName === 'string' ? newName.trim() : '';
    if (!cleanOld || !cleanNew || newName !== cleanNew || cleanOld === cleanNew || ['全部', '未分组'].includes(cleanNew)) {
      throw new Error('分组名称无效。');
    }
    const groups = normalizeGroupList(lowDb.get('groups').value());
    if (groups.includes(cleanNew)) {
      throw new Error('新分组名称已存在。');
    }
    const nextGroups = groups.includes(cleanOld)
      ? normalizeGroupList(groups.map(group => (group === cleanOld ? cleanNew : group)))
      : normalizeGroupList([...groups, cleanNew]);

    const previous = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
    const next = { ...previous };
    let count = 0;
    for (const [key, meta] of Object.entries(previous)) {
      if (!meta || typeof meta !== 'object') continue;
      const tags = Array.isArray(meta.tags) ? meta.tags : [];
      const running = Array.isArray(meta.runningGroups) ? meta.runningGroups : undefined;
      const times = meta.lastOpenTimeByGroup && typeof meta.lastOpenTimeByGroup === 'object' ? meta.lastOpenTimeByGroup : undefined;
      const hasOldTag = tags.some(t => t === oldName || t === cleanOld);
      const hasOldRunning = !!running?.some(g => g === oldName || g === cleanOld);
      const hasOldTime = !!(times && (Object.prototype.hasOwnProperty.call(times, oldName) || Object.prototype.hasOwnProperty.call(times, cleanOld)));
      if (!hasOldTag && !hasOldRunning && !hasOldTime) continue;

      const updated = { ...meta };
      if (hasOldTag) {
        updated.tags = [...new Set(tags.map(tag => (tag === oldName || tag === cleanOld ? cleanNew : tag)))];
        count++;
      }
      if (hasOldRunning && running) {
        updated.runningGroups = [...new Set(running.map(group => (group === oldName || group === cleanOld ? cleanNew : group)))];
      }
      if (hasOldTime && times) {
        const mergedTime = Math.max(
          Number(times[cleanNew] || 0),
          Number(times[oldName] || 0),
          Number(times[cleanOld] || 0),
        );
        const nextTimes = { ...times };
        delete nextTimes[oldName];
        delete nextTimes[cleanOld];
        if (mergedTime > 0) nextTimes[cleanNew] = mergedTime;
        updated.lastOpenTimeByGroup = nextTimes;
      }
      next[key] = updated;
    }

    const existingUrls = (lowDb.get('groupUrls').value() as Record<string, string>) || {};
    const nextUrls: Record<string, string> = { ...existingUrls };
    const migratedUrl = nextUrls[cleanNew] || nextUrls[oldName] || nextUrls[cleanOld] || '';
    delete nextUrls[oldName];
    delete nextUrls[cleanOld];
    if (migratedUrl || Object.prototype.hasOwnProperty.call(existingUrls, oldName) || Object.prototype.hasOwnProperty.call(existingUrls, cleanOld)) {
      nextUrls[cleanNew] = migratedUrl;
    }

    lowDb
      .set('accountMeta', next)
      .set('groups', nextGroups)
      .set('groupUrls', nextUrls)
      .write();

    void IPC.send('groupsChange', nextGroups);
    void IPC.send('widgetLinksChange');
    void IPC.send('accountMetaChange');
    void IPC.send('accountDataChange');
    musePoolManager.notifyExternalAccountMetaUpdated();
    return { count, groups: nextGroups, groupUrls: nextUrls };
  });

  IPC.on('deleteAccountGroup', async (groupNames) => {
    const rawList = Array.isArray(groupNames) ? groupNames : [groupNames];
    const targetSet = new Set<string>();
    for (const item of rawList) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || ['全部', '未分组'].includes(trimmed)) continue;
      targetSet.add(item);
      targetSet.add(trimmed);
    }
    const groups = normalizeGroupList(lowDb.get('groups').value());
    const existingUrls = (lowDb.get('groupUrls').value() as Record<string, string>) || {};
    if (targetSet.size === 0) {
      return { count: 0, groups, groupUrls: existingUrls };
    }

    const nextGroups = groups.filter(group => !targetSet.has(group));
    const previous = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
    const next = { ...previous };
    let count = 0;
    for (const [key, meta] of Object.entries(previous)) {
      if (!meta || typeof meta !== 'object') continue;
      const tags = Array.isArray(meta.tags) ? meta.tags : [];
      const running = Array.isArray(meta.runningGroups) ? meta.runningGroups : undefined;
      const times = meta.lastOpenTimeByGroup && typeof meta.lastOpenTimeByGroup === 'object' ? meta.lastOpenTimeByGroup : undefined;
      const hasTargetTag = tags.some(t => targetSet.has(t));
      const hasTargetRunning = !!running?.some(g => targetSet.has(g));
      const hasTargetTime = !!(times && Object.keys(times).some(k => targetSet.has(k)));
      if (!hasTargetTag && !hasTargetRunning && !hasTargetTime) continue;

      const updated = { ...meta };
      if (hasTargetTag) {
        updated.tags = tags.filter(tag => !targetSet.has(tag));
        count++;
      }
      if (hasTargetRunning && running) {
        updated.runningGroups = running.filter(group => !targetSet.has(group));
      }
      if (hasTargetTime && times) {
        const nextTimes = { ...times };
        for (const k of Object.keys(nextTimes)) {
          if (targetSet.has(k)) delete nextTimes[k];
        }
        updated.lastOpenTimeByGroup = nextTimes;
      }
      next[key] = updated;
    }

    const nextUrls: Record<string, string> = { ...existingUrls };
    for (const k of Object.keys(nextUrls)) {
      if (targetSet.has(k) || targetSet.has(k.trim())) {
        delete nextUrls[k];
      }
    }

    lowDb
      .set('accountMeta', next)
      .set('groups', nextGroups)
      .set('groupUrls', nextUrls)
      .write();

    void IPC.send('groupsChange', nextGroups);
    void IPC.send('widgetLinksChange');
    void IPC.send('accountMetaChange');
    void IPC.send('accountDataChange');
    musePoolManager.notifyExternalAccountMetaUpdated();
    return { count, groups: nextGroups, groupUrls: nextUrls };
  });

  IPC.on('syncGroups', async (groups, options) => {
    if (!Array.isArray(groups)) return false;
    const clean = normalizeGroupList(groups);
    const existing = normalizeGroupList(lowDb.get('groups').value());
    if (clean.length === 0 && !options?.allowEmpty && existing.length > 0) {
      return false;
    }
    if (existing.length === clean.length && existing.every((g, i) => g === clean[i])) {
      return true;
    }
    lowDb.set('groups', clean).write();
    void IPC.send('groupsChange', clean);
    musePoolManager.notifyExternalAccountMetaUpdated();
    return true;
  });

  IPC.on('getGroups', async () => {
    if (lowDb.has('groups').value()) {
      return normalizeGroupList(lowDb.get('groups').value());
    }
    // 仅在旧库从未初始化过 lowDb.groups 时，从 accountMeta 的 tags 兜底提取一次
    const metaMap = (lowDb.get('accountMeta').value() as Record<string, { tags?: string[] }>) || {};
    const inferred = new Set<string>();
    for (const m of Object.values(metaMap)) {
      for (const t of m?.tags || []) {
        if (t && typeof t === 'string' && !/^[\s\u200B]*ord:/i.test(t) && !t.startsWith('__ord_')) {
          inferred.add(t.trim());
        }
      }
    }
    return [...inferred].filter(Boolean);
  });

  // 全局分组网址同步
  IPC.on('syncGroupUrls', async (map, options) => {
    if (map && typeof map === 'object') {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(map)) {
        const name = String(k || '').trim();
        if (!name) continue;
        cleaned[name] = String(v || '').trim();
      }
      const existing = (lowDb.get('groupUrls').value() as Record<string, string>) || {};
      if (!options?.replace && Object.keys(cleaned).length === 0 && Object.keys(existing).length > 0) {
        return false;
      }
      const next = options?.replace ? cleaned : { ...existing, ...cleaned };
      if (JSON.stringify(existing) === JSON.stringify(next)) {
        return true;
      }
      lowDb.set('groupUrls', next).write();
      IPC.send('widgetLinksChange');
      return true;
    }
    return false;
  });
  IPC.on('syncPresetOpenLinks', async (links) => {
    if (!Array.isArray(links)) return false;
    const valid = links.filter(link => link && typeof link.name === 'string' && typeof link.url === 'string');
    const existing = (lowDb.get('presetOpenLinks').value() as any[]) || [];
    if (valid.length <= 7 && existing.length > valid.length) {
      return false;
    }
    lowDb.set('presetOpenLinks', valid).write();
    IPC.send('widgetLinksChange');
    return true;
  });
  IPC.on('getPresetOpenLinks', async () => {
    return (lowDb.get('presetOpenLinks').value() as any[]) || [];
  });
  IPC.on('getGroupUrls', async () => {
    return (lowDb.get('groupUrls').value() as Record<string, string>) || {};
  });

  // 运行：仅创建“稳定目录”，然后把模板写到“已有候选目录”（不新建）
  IPC.on('runAccountsByIDs', async (ids, type, targetUrl, runOptions) => {
    try {
      const list = normIds(ids);
      const { db } = await import('@main/db/DBServer');
      const tmpl = readTemplate();
      for (const id of list) {
        const acc = await db.Account.getAccountById(id);
        const email = acc?.email;
        if (!email) continue;

        // 1) 只创建稳定目录（Profiles/<email>）
        const root = ensureSeedProfileForEmail(email, { forceBookmarks: true });
        const def = join(root, 'Default');
        mkdirSync(def, { recursive: true });

        // 2) 把模板覆盖写到“所有已存在的候选目录 + 稳定目录”
        forceWriteTemplateToAllCandidates(email);

        // 3) 稳定目录再做一次兜底覆盖（带备份）
        const dst = join(def, 'Bookmarks');
        if (existsSync(dst)) {
          const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
          copyFileSync(dst, dst + `.bak.${ts}`);
        }
        writeFileSync(dst, JSON.stringify(tmpl.data, null, 2), 'utf-8');
      }
    } catch { }
    taskManager.run(ids, type, targetUrl, runOptions);
  });

  // Muse 批量邀请码池管理
  IPC.on('museInviteGetState', async () => getMuseInvitePoolState());
  IPC.on('museInviteAddCodes', async (payload) =>
    addMuseInviteCodes(payload?.rawText || '', payload?.maxUses),
  );
  IPC.on('museInviteRemoveCode', async (code) => removeMuseInviteCode(code));
  IPC.on('museInviteUpdateMaxUses', async (payload) =>
    updateMuseInviteMaxUses({ code: payload?.code, maxUses: Number(payload?.maxUses) || 30 }),
  );
  IPC.on('museInviteClearExhausted', async () => clearExhaustedMuseInviteCodes());
  IPC.on('museInviteResetAccounts', async (emails) =>
    resetMuseAccountRedemptions(Array.isArray(emails) ? emails : []),
  );
  IPC.on('museInviteRemoveCollected', async (code) => removeCollectedMuseInviteCode(code));
  IPC.on('museInviteClearCollected', async () => clearCollectedMuseInviteCodes());
  IPC.on('museInviteTransferCollectedToPool', async (payload) =>
    transferCollectedCodesToRedeemPool(payload?.maxUses),
  );

  // 普通打开始终使用 Chrome；仅显式指定 Firefox 的专用操作进入火狐容器。
  IPC.on('openBrowsersByIds', async (ids, urlMap, forceEngine?: 'chrome' | 'firefox') => {
    const rawList = normIds(ids);
    const { db } = await import('@main/db/DBServer');
    const notRegistered: number[] = [];

    const ffIds =
      forceEngine === 'chrome'
        ? []
        : forceEngine === 'firefox'
          ? rawList
          : [];
    const list =
      forceEngine === 'chrome'
        ? rawList
        : forceEngine === 'firefox'
          ? []
          : rawList;

    if (ffIds.length > 0) {
      await musePoolManager.ensureStarted().catch(() => {});
      const focusOne = ffIds.length === 1;
      const ffErrors: string[] = [];
      for (const ffId of ffIds) {
        try {
          const acc = await db.Account.getAccountById(ffId).catch(() => null);
          const rawUrl = String((urlMap && urlMap[ffId]) || '').trim();
          const parsedUrls = rawUrl
            .split(/\r?\n/)
            .map((u) => u.trim())
            .filter((u) => u && !/^chrome(?:-extension)?:\/\//i.test(u));
          const targetUrls = parsedUrls.length > 0 ? parsedUrls : ['https://muse.ai/'];
          const multi = targetUrls.length > 1;
          let res: { ok: boolean; error?: string } = { ok: false, error: '打开火狐容器失败' };
          for (let idx = 0; idx < targetUrls.length; idx++) {
            const singleRes = await firefoxPoolManager.openAccountTab(
              ffId,
              targetUrls[idx],
              idx === 0 && focusOne,
              idx === 0 && focusOne,
              multi,
            );
            if (idx === 0 || singleRes.ok) {
              res = singleRes;
            }
          }
          if (res.ok && acc?.email) {
            await db.Account.updateAccountsInBulk([{ id: ffId, lastOpenedTimestamp: Date.now() }]).catch(() => {});
            const { recordBrowserOpen } = await import('@main/helpers/usageTracker');
            recordBrowserOpen(ffId, acc.email, 'firefox');
          } else if (!res.ok) {
            const errMsg = res.error || '打开火狐容器失败';
            console.warn(`[openBrowsersByIds][firefox] account=${ffId} (${acc?.email || ''}) failed:`, errMsg);
            ffErrors.push(`${acc?.email || `ID:${ffId}`}: ${errMsg}`);
            notRegistered.push(ffId);
          }
        } catch (e: any) {
          const errMsg = String(e?.message || e);
          console.warn(`[openBrowsersByIds][firefox] account=${ffId} threw:`, errMsg);
          ffErrors.push(`ID:${ffId}: ${errMsg}`);
          notRegistered.push(ffId);
        }
      }
      if (ffErrors.length > 0) {
        IPC.send('showMessage', 'warning', `打开火狐容器失败：${ffErrors.slice(0, 2).join('；')}`);
      }
      if (!list.length) return notRegistered;
    }

    const canOpen: number[] = [];
    const emailOf: Record<number, string> = {};
    for (const id of list) {
      const acc = await db.Account.getAccountById(id);
      const email = acc?.email || '';
      emailOf[id] = email;
      if (email) {
        if (hasSeededProfileByEmail(email)) {
          canOpen.push(id);
        } else {
          // 如果配置文件不存在，就创建
          const root = ensureSeedProfileForEmail(email, { forceBookmarks: true });
          if (!root) {
            notRegistered.push(id);
          } else {
            canOpen.push(id);
          }
        }
      } else {
        notRegistered.push(id);
      }
    }

    let asked: number[] = [];

    // 使用taskManager打开
    if (!canOpen.length) return notRegistered;

    try {
      const openMap = await taskManager.openBrowsersByIds(canOpen, urlMap || {});
      // 记录一次 urlMap 以便排查
      try { console.log('[openBrowsersByIds] urlMap:', urlMap); } catch { }
      Object.assign(localOpenMap, openMap);
      if (!openMap) {
        asked = canOpen.slice();
      } else {
        // 没有执行成功的
        asked = canOpen.filter((id) => !openMap[id]);
      }
      if (asked.length) {
        await delay(1500);
        const openMap = await spawnFallbackOpen(asked, emailOf, urlMap || {});
        Object.assign(localOpenMap, openMap);
      }

      // 记录使用历史
      try {
        const { recordBrowserOpen } = await import('@main/helpers/usageTracker');
        for (const id of canOpen) {
          const email = emailOf[id];
          if (email && localOpenMap[id]) {
            recordBrowserOpen(id, email, 'default');
          }
        }
      } catch (e) {
        console.error('[openBrowsersByIds] Failed to record usage:', e);
      }

      // 自动排列窗口功能已移除
    } catch (error) {
      console.error(error);
      return notRegistered;
    }
    if (canOpen.some(id => localOpenMap[id] && isPidAlive(localOpenMap[id]))) autoOpenBrowserSwitcher();
    return notRegistered;
  });

  // 普通关闭只处理 Chrome；火狐容器由 Muse 专用操作管理。
  async function syncAndEnsureOrphanBrowsersRegistered(
    idsToSync: number[],
    dbInstance: any,
  ): Promise<Record<number, any>> {
    const accountOf: Record<number, any> = {};
    for (const id of idsToSync) {
      try {
        const acc = await dbInstance.Account.getAccountById(id);
        if (acc) accountOf[id] = acc;
      } catch { }
    }
    await syncRunningAccountBrowsers(true).catch(() => {});
    try {
      const openStates = taskManager.getOpenStatesByIds(idsToSync);
      for (const id of idsToSync) {
        const acc = accountOf[id];
        if (!openStates[id] && acc?.email) {
          const orphanPid = findRunningPidForAccountEmail(acc.email);
          if (orphanPid && isPidAlive(orphanPid)) {
            taskManager.registerExternalBrowser(acc, orphanPid);
          }
        }
      }
    } catch { }
    return accountOf;
  }

  IPC.on('closeBrowsersByIds', async (ids, forceEngine?: 'chrome' | 'firefox') => {
    const rawList = normIds(ids);
    const { db } = await import('@main/db/DBServer');
    // 未指定 forceEngine 时（普通行关闭 / 批量关闭），同时关闭 Chrome 窗口和这些账号已打开的火狐容器标签页
    const ffIds =
      forceEngine === 'firefox'
        ? rawList
        : forceEngine === 'chrome'
          ? []
          : rawList.filter((id) => firefoxPoolManager.hasLiveTabForAccount(id));
    const list = forceEngine === 'firefox' ? [] : rawList;

    if (ffIds.length > 0) {
      try {
        await musePoolManager.ensureStarted().catch(() => {});
        await taskManager.stopTaskByAccountIds(ffIds).catch(() => {});
        await firefoxPoolManager.closeAccountTabs(ffIds);
        const { recordBrowserClose } = await import('@main/helpers/usageTracker');
        for (const id of ffIds) {
          const acc = await db.Account.getAccountById(id).catch(() => null);
          if (acc?.email) recordBrowserClose(id, acc.email, 'firefox');
        }
      } catch (e) {
        console.error('[closeBrowsersByIds Firefox]', e);
      }
      if (forceEngine === 'firefox' || !list.length) return;
    }

    // 同步残留浏览器并获取账号邮箱映射用于记录
    const accountOf = await syncAndEnsureOrphanBrowsersRegistered(list, db);
    const emailOf: Record<number, string> = {};
    for (const id of list) {
      emailOf[id] = accountOf[id]?.email || '';
    }

    try {
      await taskManager.closeBrowsersByIds(list);
      for (const id of list) {
        delete localOpenMap[id];
      }
    } catch (error) {
      console.error(error);
      for (const id of list) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          try {
            const { closeChromeProcess } = await import('@main/helpers/chromeOperator');
            await closeChromeProcess(pid);
          } catch { }
          delete localOpenMap[id];
        }
      }
    }

    // 记录关闭事件
    try {
      const { recordBrowserClose } = await import('@main/helpers/usageTracker');
      for (const id of list) {
        const email = emailOf[id];
        if (email) {
          recordBrowserClose(id, email, 'default');
        }
      }
    } catch (e) {
      console.error('[closeBrowsersByIds] Failed to record usage:', e);
    }
  });

  const computeBrowserEngineOpenStates = async (ids: any): Promise<Record<number, { chrome: boolean; firefox: boolean }>> => {
    const list = normIds(ids);
    await syncRunningAccountBrowsers().catch(() => {});
    if (firefoxPoolManager.hasAnyBindings()) {
      void musePoolManager.ensureStarted().catch(() => {});
    }
    let taskStates: Record<number, boolean> = {};
    try {
      taskStates = taskManager.getOpenStatesByIds(list) || {};
    } catch (error) { }
    const result: Record<number, { chrome: boolean; firefox: boolean }> = {};
    for (const id of list) {
      let chromeOpen = Boolean(taskStates[id]);
      if (!chromeOpen) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          chromeOpen = true;
        } else {
          if (pid) delete localOpenMap[id];
          chromeOpen = false;
        }
      }
      const firefoxOpen = firefoxPoolManager.hasLiveTabForAccount(id);
      result[id] = { chrome: chromeOpen, firefox: firefoxOpen };
    }
    return result;
  };

  // 状态
  IPC.on('getBrowserOpenStates', async (ids) => {
    const engineStates = await computeBrowserEngineOpenStates(ids);
    const states: Record<number, boolean> = {};
    for (const [idStr, st] of Object.entries(engineStates)) {
      states[Number(idStr)] = Boolean(st.chrome || st.firefox);
    }
    return states;
  });

  IPC.on('getBrowserEngineOpenStates', async (ids) => {
    return computeBrowserEngineOpenStates(ids);
  });

  // 停止正在运行的登录任务
  IPC.on('stopRunningTasks', async (ids) => {
    const list = normIds(ids);
    try {
      await taskManager.stopTaskByAccountIds(list);
      // 将被停止的任务状态从 running 重置为 waiting
      const { db } = await import('@main/db/DBServer');
      for (const id of list) {
        const acc = await db.Account.getAccountById(id);
        if (acc && (acc.status === 'running' || acc.status === 'waiting_for_action')) {
          await db.Account.updateAccount(id, { status: 'waiting' as any });
        }
      }
    } catch (e) {
      console.error('[stopRunningTasks] Error:', e);
    }
  });

  // 重置账号状态为 waiting
  IPC.on('resetAccountStatus', async (ids) => {
    const list = normIds(ids);
    try {
      const { db } = await import('@main/db/DBServer');
      for (const id of list) {
        await db.Account.updateAccount(id, { status: 'waiting' as any });
      }
    } catch (e) {
      console.error('[resetAccountStatus] Error:', e);
    }
  });

  IPC.on('getProfileReadyStates', async (ids) => {
    const list = normIds(ids);
    const { db } = await import('@main/db/DBServer');
    const states: Record<number, boolean> = {};
    for (const id of list) {
      const acc = await db.Account.getAccountById(id);
      const email = acc?.email;
      states[id] = !!(email && hasSeededProfileByEmail(email));
    }
    return states;
  });

  // 登录状态检测（离线读取 Cookies 数据库）
  IPC.on('checkLoginSessions', async (ids) => {
    const list = normIds(ids);
    const { db } = await import('@main/db/DBServer');
    const { checkSessionForEmail } = await import('@main/helpers/sessionChecker');
    type LS = 'logged_in' | 'expired' | 'no_cookie' | 'no_profile' | 'error';

    const results: Array<{
      id: number;
      email: string;
      status: LS;
      label: string;
      cookieCount: number;
      earliestExpiry: number;
      latestExpiry: number;
      googleStatus: LS;
      googleLabel: string;
      detail?: string;
    }> = [];

    const accounts = await db.Account.getAccountsByIds(list);
    const accountById = new Map(accounts.map((account) => [account.id, account]));

    for (const id of list) {
      try {
        const acc = accountById.get(id);
        if (!acc?.email) {
          results.push({
            id,
            email: '',
            status: 'no_profile',
            label: '无账号',
            cookieCount: 0,
            earliestExpiry: 0,
            latestExpiry: 0,
            googleStatus: 'no_profile',
            googleLabel: '无账号',
          });
          continue;
        }
        const result = checkSessionForEmail(acc.email);
        results.push({ id, ...result });
      } catch (error: any) {
        results.push({
          id,
          email: '',
          status: 'error',
          label: '检测失败',
          cookieCount: 0,
          earliestExpiry: 0,
          latestExpiry: 0,
          googleStatus: 'error',
          googleLabel: '检测失败',
          detail: error?.message,
        });
      }
    }

    return results;
  });

  // 删除账号 + 清理Profile（仅清理已存在的候选目录）
  IPC.on('deleteAccountsAndProfiles', async (ids) => {
    const list = normIds(ids);
    const { db } = await import('@main/db/DBServer');

    await syncAndEnsureOrphanBrowsersRegistered(list, db);
    try {
      await taskManager.closeBrowsersByIds(list);
    } catch {
      for (const id of list) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid);
          } catch { }
          delete localOpenMap[id];
        }
      }
    }
    for (const id of list) {
      delete localOpenMap[id];
    }

    const removed: number[] = [];
    const errors: Array<{ id: number; error: string }> = [];

    for (const id of list) {
      try {
        const acc = await db.Account.getAccountById(id);
        const email = acc?.email;
        if (email) removeProfileByEmail(email);
        removed.push(id);
      } catch (e: any) {
        errors.push({ id, error: e?.message || String(e) });
      }
    }

    try {
      await db.Account.deleteAccounts(list);
    } catch { }
    try {
      removeAccountMeta(list);
    } catch { }

    return { removed: removed.length, errors };
  });

  // 小工具
  IPC.on('writeToClipboard', async (str: string) => clipboard.writeText(str));

  IPC.on('cleanAllAccounts', async (params?: { clearAll?: boolean }) => {
    const { cleanAllAccountsCache } = await import('@main/helpers/cacheCleaner');
    return cleanAllAccountsCache(params);
  });

  // 浏览器历史记录
  IPC.on('getBrowserHistory', async (payload) => {
    const { getBrowserHistory } = await import('@main/helpers/browserHistory');
    return getBrowserHistory(payload.email, {
      limit: payload.limit,
      offset: payload.offset,
      search: payload.search,
      startDate: payload.startDate,
      endDate: payload.endDate,
      domain: payload.domain,
    });
  });

  IPC.on('getBrowserHistoryStats', async (email) => {
    try {
      const { getBrowserHistoryStats } = await import('@main/helpers/browserHistory');
      const stats = getBrowserHistoryStats(email);
      console.log(`[HistoryStats] ${email}: ${stats ? `total=${stats.totalUrls}, recent24h=${stats.recentHours24}` : 'null'}`);
      return stats;
    } catch (error: any) {
      console.error(`[HistoryStats] Error for ${email}:`, error.message);
      return null;
    }
  });

  IPC.on('getBrowserHistorySummary', async (email) => {
    const { getBrowserHistorySummary } = await import('@main/helpers/browserHistory');
    return getBrowserHistorySummary(email);
  });

  IPC.on('searchAllAccountsHistory', async (payload) => {
    const { searchAllAccountsHistory } = await import('@main/helpers/browserHistory');
    return searchAllAccountsHistory(payload.emails, payload.searchTerm, payload.limit || 50);
  });

  // 使用记录
  IPC.on('getUsageRecords', async (payload) => {
    const { getUsageRecords } = await import('@main/helpers/usageTracker');
    return getUsageRecords(payload as any || {});
  });

  IPC.on('getUsageStats', async (payload) => {
    const { getUsageStats } = await import('@main/helpers/usageTracker');
    return getUsageStats(payload?.accountId, payload?.email);
  });

  IPC.on('getTodayUsageStats', async () => {
    const { getTodayStats } = await import('@main/helpers/usageTracker');
    return getTodayStats();
  });

  IPC.on('getRecentlyActiveAccounts', async (limit) => {
    const { getRecentlyActiveAccounts } = await import('@main/helpers/usageTracker');
    return getRecentlyActiveAccounts(limit || 10);
  });

  // ──── 批量复制插件（按 profile 操作）────
  IPC.on('getExtensionsByProfile', async (profile: string) => {
    return loadExtensionsFromProfile(
      getProfilesRoot(),
      sanitizeForFolder(profile),
    );
  });

  IPC.on(
    'copyExtensionsToProfile',
    async (
      ext_list: any,
      template_profile: string,
      targetProfiles: string[],
      needCopyExtData?: boolean,
    ) => {
      await copyProfileExtensions(
        getProfilesRoot(),
        sanitizeForFolder(template_profile),
        targetProfiles.map(sanitizeForFolder),
      );
      void IPC.send('profileExtensionsChange', targetProfiles);
    },
  );

  // ─── 系统浏览器书签：全量读取 / 检测已安装浏览器 ───
  IPC.on('scanSystemBrowserBookmarks', async () => {
    const { scanAllBrowserBookmarks } = await import('@main/helpers/systemBookmarks');
    return scanAllBrowserBookmarks();
  });
  IPC.on('detectInstalledBrowsers', async () => {
    const { detectInstalledBrowsers } = await import('@main/helpers/systemBookmarks');
    return detectInstalledBrowsers();
  });
  IPC.on('scanAccountBrowserBookmarks', async () => {
    const { scanAccountBrowserBookmarks } = await import('@main/helpers/systemBookmarks');
    const profilesRoot = getProfilesRoot();
    return scanAccountBrowserBookmarks(profilesRoot);
  });

  // ─── 在指定浏览器 profile 中删除书签（真实写回浏览器 Bookmarks 文件） ───
  IPC.on(
    'deleteBookmarkInBrowserProfile',
    async (payload: { url: string; name?: string; browser?: string; profileDir?: string; folderPath?: string }) => {
      const targetUrl = String(payload?.url || '').trim();
      const targetName = String(payload?.name || '').trim();
      const sourceBrowser = String(payload?.browser || '').trim();
      const sourceProfile = String(payload?.profileDir || '').trim();
      const folderPath = String(payload?.folderPath || '').trim();

      if (!targetUrl) {
        return { ok: false, removed: 0, reason: 'URL 为空' };
      }

      const normalizeUrl = (u: string) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
      const targetNormUrl = normalizeUrl(targetUrl);
      if (!targetNormUrl) {
        return { ok: false, removed: 0, reason: 'URL 非法' };
      }

      const CHROMIUM_BROWSER_DIR_MAP: Record<string, string> = {
        'Chrome': 'Google/Chrome',
        'Chrome Canary': 'Google/Chrome Canary',
        'Edge': 'Microsoft Edge',
        'Brave': 'BraveSoftware/Brave-Browser',
        'Vivaldi': 'Vivaldi',
        'Opera': 'com.operasoftware.Opera',
        'Opera GX': 'com.operasoftware.OperaGX',
        'Yandex': 'Yandex/YandexBrowser',
      };

      const resolveBookmarksFile = (): string | null => {
        // 应用账号浏览器：profileDir 是账号目录名
        if (sourceBrowser === '📋 账号浏览器') {
          if (!sourceProfile) return null;
          const profilesRoot = getProfilesRoot();
          const candidates = [
            join(profilesRoot, sourceProfile, 'Default', 'Bookmarks'),
            join(profilesRoot, sourceProfile, 'Bookmarks'),
            join(profilesRoot, sanitizeForFolder(sourceProfile), 'Default', 'Bookmarks'),
            join(profilesRoot, sanitizeForFolder(sourceProfile), 'Bookmarks'),
          ];
          return candidates.find((p) => existsSync(p)) || null;
        }

        // 当前实现仅支持 Chromium 系浏览器书签写回
        if (!CHROMIUM_BROWSER_DIR_MAP[sourceBrowser]) return null;
        if (!sourceProfile) return null;

        if (process.platform === 'darwin') {
          const appSupport = join(app.getPath('home'), 'Library', 'Application Support');
          const browserDir = join(appSupport, CHROMIUM_BROWSER_DIR_MAP[sourceBrowser]);
          const p = join(browserDir, sourceProfile, 'Bookmarks');
          return existsSync(p) ? p : null;
        }

        return null;
      };

      const bookmarksFile = resolveBookmarksFile();
      if (!bookmarksFile) {
        return { ok: false, removed: 0, reason: '未找到来源浏览器书签文件' };
      }

      try {
        const raw = readFileSync(bookmarksFile, 'utf-8');
        const data = JSON.parse(raw);
        if (!data?.roots) {
          return { ok: false, removed: 0, reason: '书签文件格式不支持' };
        }

        const matchesNode = (node: any): boolean => {
          if (!node || node.type !== 'url' || !node.url) return false;
          if (normalizeUrl(node.url) !== targetNormUrl) return false;
          if (targetName && String(node.name || '').trim() !== targetName) return false;
          return true;
        };

        const removeFirstInFolder = (node: any, folderSegs: string[]): number => {
          if (!node || !Array.isArray(node.children)) return 0;
          if (folderSegs.length > 0) {
            const [seg, ...rest] = folderSegs;
            for (const child of node.children) {
              if (child?.type === 'folder' && String(child.name || '') === seg) {
                const removed = removeFirstInFolder(child, rest);
                if (removed > 0) return removed;
              }
            }
            return 0;
          }
          let removed = 0;
          const next: any[] = [];
          for (const child of node.children) {
            if (!removed && matchesNode(child)) {
              removed = 1;
              continue;
            }
            next.push(child);
          }
          node.children = next;
          return removed;
        };

        const removeFirstAnywhere = (node: any): number => {
          if (!node || !Array.isArray(node.children)) return 0;
          let removed = 0;
          const next: any[] = [];
          for (const child of node.children) {
            if (!removed && matchesNode(child)) {
              removed = 1;
              continue;
            }
            if (!removed && child?.type === 'folder') {
              const subRemoved = removeFirstAnywhere(child);
              if (subRemoved > 0) removed = subRemoved;
            }
            next.push(child);
          }
          node.children = next;
          return removed;
        };

        const rootLabelToKey: Record<string, string> = {
          '书签栏': 'bookmark_bar',
          '其他': 'other',
          '其他书签': 'other',
          '移动设备': 'synced',
          '移动设备书签': 'synced',
        };

        let removed = 0;
        if (folderPath) {
          const parts = folderPath.split('/').map((x) => x.trim()).filter(Boolean);
          if (parts.length > 0) {
            const rootKey = rootLabelToKey[parts[0]];
            if (rootKey && data.roots[rootKey]) {
              removed = removeFirstInFolder(data.roots[rootKey], parts.slice(1));
            }
          }
        }

        if (!removed) {
          const rootKeys = ['bookmark_bar', 'other', 'synced'];
          for (const rk of rootKeys) {
            if (!data.roots[rk]) continue;
            removed = removeFirstAnywhere(data.roots[rk]);
            if (removed > 0) break;
          }
        }

        if (!removed) {
          return { ok: false, removed: 0, reason: '未在来源浏览器中找到该书签' };
        }

        writeFileSync(bookmarksFile, JSON.stringify(data, null, 2), 'utf-8');
        return { ok: true, removed, filePath: bookmarksFile };
      } catch (err: any) {
        return { ok: false, removed: 0, reason: err?.message || String(err) };
      }
    },
  );

  // ─── 在指定浏览器 profile 中打开 URL ───
  IPC.on('openUrlInBrowserProfile', async (url: string, browser?: string, profileDir?: string) => {
    if (!url) return false;

    const targetUrl = String(url).trim();
    const targetProfile = (profileDir || '').trim();
    const sourceBrowser = (browser || '').trim();

    try {
      // 校验 URL，非法链接直接失败，避免传给 shell/浏览器引发异常
      new URL(targetUrl);
    } catch {
      return false;
    }

    const { spawn } = await import('node:child_process');

    const launchDetached = (command: string, args: string[]) => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    };

    // macOS 浏览器映射：同时保留 app 名和可执行文件路径
    const MAC_BROWSER_MAP: Record<string, { appName: string; executable?: string; chromium?: boolean }> = {
      'Chrome': {
        appName: 'Google Chrome',
        executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        chromium: true,
      },
      'Chrome Canary': {
        appName: 'Google Chrome Canary',
        executable: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        chromium: true,
      },
      'Edge': {
        appName: 'Microsoft Edge',
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        chromium: true,
      },
      'Brave': {
        appName: 'Brave Browser',
        executable: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        chromium: true,
      },
      'Vivaldi': {
        appName: 'Vivaldi',
        executable: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
        chromium: true,
      },
      'Opera': {
        appName: 'Opera',
        executable: '/Applications/Opera.app/Contents/MacOS/Opera',
        chromium: true,
      },
      'Opera GX': {
        appName: 'Opera GX',
        executable: '/Applications/Opera GX.app/Contents/MacOS/Opera GX',
        chromium: true,
      },
      'Yandex': {
        appName: 'Yandex',
        executable: '/Applications/Yandex.app/Contents/MacOS/Yandex',
        chromium: true,
      },
      'Arc': {
        appName: 'Arc',
        executable: '/Applications/Arc.app/Contents/MacOS/Arc',
      },
      'Safari': { appName: 'Safari' },
      'Firefox': {
        appName: 'Firefox',
        executable: '/Applications/Firefox.app/Contents/MacOS/firefox',
      },
    };

    try {
      // 应用管理的账号浏览器：profileDir 实际是账号目录名，需走 user-data-dir + Default
      if (sourceBrowser === '📋 账号浏览器' && targetProfile) {
        const settings = lowDb.get('settings').value() as any;
        const chromePath = settings?.chromeExecutablePath || (await guessChromeExecutablePath());
        if (chromePath && existsSync(chromePath)) {
          const userDataDir = join(getProfilesRoot(), sanitizeForFolder(targetProfile));
          return launchDetached(chromePath, [
            `--user-data-dir=${userDataDir}`,
            '--profile-directory=Default',
            '--no-first-run',
            '--no-default-browser-check',
            targetUrl,
          ]);
        }
      }

      const mapped = sourceBrowser ? MAC_BROWSER_MAP[sourceBrowser] : undefined;
      if (mapped && process.platform === 'darwin') {
        // Chromium 系浏览器优先直接拉起可执行文件，确保 profile 参数生效
        if (mapped.chromium && mapped.executable && existsSync(mapped.executable)) {
          const args = [
            ...(targetProfile ? [`--profile-directory=${targetProfile}`] : []),
            '--no-first-run',
            '--no-default-browser-check',
            targetUrl,
          ];
          return launchDetached(mapped.executable, args);
        }

        // 非 Chromium 或可执行文件不存在时，回退 open -a
        const openArgs = ['-a', mapped.appName, targetUrl];
        if (mapped.chromium && targetProfile) {
          openArgs.push('--args', `--profile-directory=${targetProfile}`);
        }
        return launchDetached('open', openArgs);
      }

      if (sourceBrowser && process.platform === 'win32') {
        const local = process.env.LOCALAPPDATA || '';
        const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
        const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
        const WIN_BROWSER_MAP: Record<string, { candidates: string[]; chromium?: boolean; firefox?: boolean }> = {
          'Chrome': {
            chromium: true,
            candidates: [
              join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
              join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
              join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            ],
          },
          'Chrome Canary': {
            chromium: true,
            candidates: [join(local, 'Google', 'Chrome SxS', 'Application', 'chrome.exe')],
          },
          'Edge': {
            chromium: true,
            candidates: [
              join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
              join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
              join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            ],
          },
          'Brave': {
            chromium: true,
            candidates: [
              join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
              join(pf86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
              join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
            ],
          },
          'Vivaldi': {
            chromium: true,
            candidates: [
              join(local, 'Vivaldi', 'Application', 'vivaldi.exe'),
              join(pf, 'Vivaldi', 'Application', 'vivaldi.exe'),
            ],
          },
          'Opera': {
            chromium: true,
            candidates: [
              join(local, 'Programs', 'Opera', 'opera.exe'),
              join(local, 'Programs', 'Opera', 'launcher.exe'),
              join(pf, 'Opera', 'opera.exe'),
            ],
          },
          'Opera GX': {
            chromium: true,
            candidates: [
              join(local, 'Programs', 'Opera GX', 'opera.exe'),
              join(local, 'Programs', 'Opera GX', 'launcher.exe'),
            ],
          },
          'Yandex': {
            chromium: true,
            candidates: [join(local, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe')],
          },
          'Firefox': {
            firefox: true,
            candidates: [
              join(pf, 'Mozilla Firefox', 'firefox.exe'),
              join(pf86, 'Mozilla Firefox', 'firefox.exe'),
              join(pf, 'Firefox Developer Edition', 'firefox.exe'),
            ],
          },
        };
        const winMapped = WIN_BROWSER_MAP[sourceBrowser];
        const exe = winMapped?.candidates.find((p) => p && existsSync(p));
        if (exe && winMapped) {
          if (winMapped.chromium) {
            const args = [
              ...(targetProfile ? [`--profile-directory=${targetProfile}`] : []),
              '--no-first-run',
              '--no-default-browser-check',
              targetUrl,
            ];
            return launchDetached(exe, args);
          }
          if (winMapped.firefox) {
            const args = targetProfile ? ['-P', targetProfile, targetUrl] : [targetUrl];
            return launchDetached(exe, args);
          }
          return launchDetached(exe, [targetUrl]);
        }
      }

      // 其他平台或未知浏览器，回退系统默认浏览器
      await shell.openExternal(targetUrl);
      return true;
    } catch (err) {
      console.error('Failed to open URL in browser profile:', err);
      try {
        await shell.openExternal(targetUrl);
        return true;
      } catch {
        return false;
      }
    }
  });

  // ─── 书签数据文件持久化 ───
  const BOOKMARK_STORE_FILE = 'bookmarks-store.json';

  IPC.on('loadBookmarkStore', async () => {
    const { app } = await import('electron');
    const { readFileSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const filePath = join(app.getPath('userData'), BOOKMARK_STORE_FILE);
    if (existsSync(filePath)) {
      try {
        return JSON.parse(readFileSync(filePath, 'utf-8'));
      } catch (e) {
        console.error('Failed to load bookmark store:', e);
        return null;
      }
    }
    return null;
  });

  IPC.on('saveBookmarkStore', async (data: { bookmarks: any[]; categories: any[]; counter: number }) => {
    const { app } = await import('electron');
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const filePath = join(app.getPath('userData'), BOOKMARK_STORE_FILE);
    try {
      writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
      return true;
    } catch (e) {
      console.error('Failed to save bookmark store:', e);
      return false;
    }
  });

  // ─── 浏览器书签文件监听 ───
  let bookmarkWatchers: any[] = [];
  let bookmarkChangeDebounce: NodeJS.Timeout | null = null;

  IPC.on('startWatchBrowserBookmarks', async () => {
    const { watch, existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { homedir } = await import('node:os');

    // 先清理旧的 watchers
    bookmarkWatchers.forEach(w => { try { w.close(); } catch { } });
    bookmarkWatchers = [];

    const home = homedir();
    const appSupport = join(home, 'Library', 'Application Support');

    // Chromium 系浏览器的 Bookmarks 文件路径
    const chromiumPaths = [
      'Google/Chrome',
      'Google/Chrome Canary',
      'Microsoft Edge',
      'BraveSoftware/Brave-Browser',
      'Vivaldi',
      'com.operasoftware.Opera',
      'com.operasoftware.OperaGX',
      'Yandex/YandexBrowser',
    ];

    const filesToWatch: string[] = [];

    for (const browserPath of chromiumPaths) {
      const browserDir = join(appSupport, browserPath);
      if (!existsSync(browserDir)) continue;

      // 扫描所有 profile 目录
      const { readdirSync, statSync } = await import('node:fs');
      try {
        const entries = readdirSync(browserDir);
        for (const entry of entries) {
          if (entry === 'Default' || entry.startsWith('Profile ')) {
            const bookmarksFile = join(browserDir, entry, 'Bookmarks');
            if (existsSync(bookmarksFile)) {
              filesToWatch.push(bookmarksFile);
            }
          }
        }
      } catch { }
    }

    // 也监听应用管理的 Profiles 目录
    const profilesRoot = getProfilesRoot();
    if (existsSync(profilesRoot)) {
      try {
        const { readdirSync } = await import('node:fs');
        const entries = readdirSync(profilesRoot);
        for (const entry of entries) {
          const bookmarksFile = join(profilesRoot, entry, 'Bookmarks');
          if (existsSync(bookmarksFile)) {
            filesToWatch.push(bookmarksFile);
          }
        }
      } catch { }
    }

    console.log(`[BookmarkWatch] Watching ${filesToWatch.length} Bookmarks files`);

    for (const file of filesToWatch) {
      try {
        const watcher = watch(file, () => {
          // 防抖：多个文件同时变化只触发一次
          if (bookmarkChangeDebounce) clearTimeout(bookmarkChangeDebounce);
          bookmarkChangeDebounce = setTimeout(() => {
            console.log('[BookmarkWatch] Browser bookmarks changed, notifying renderer');
            IPC.send('bookmarkFileChanged');
          }, 2000); // 2 秒防抖
        });
        bookmarkWatchers.push(watcher);
      } catch { }
    }

    return true;
  });

  IPC.on('stopWatchBrowserBookmarks', async () => {
    bookmarkWatchers.forEach(w => { try { w.close(); } catch { } });
    bookmarkWatchers = [];
    if (bookmarkChangeDebounce) {
      clearTimeout(bookmarkChangeDebounce);
      bookmarkChangeDebounce = null;
    }
    console.log('[BookmarkWatch] Stopped all watchers');
    return true;
  });

  // 双开/多开独立副窗口（共享同一套数据库与 Muse 服务，避免端口与 SQLite 锁冲突）
  IPC.on('openSecondaryWindow', async (payload?: { route?: string }) => {
    try {
      const res = await createSecondaryWindow({ route: payload?.route });
      return { ok: true, ...res };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  });

  IPC.on('startFbBanCheck', async (payload) => {
    return startFbBanCheck(payload);
  });

  IPC.on('stopFbBanCheck', async () => {
    return stopFbBanCheck();
  });

  IPC.on('getFbBanCheckProgress', async () => {
    return getFbBanCheckProgress();
  });
  IPC.on('getFbBanCheckHistory', async () => getFbBanCheckHistory());
  IPC.on('getMuseCloudLinkStatusMap', async () => getMuseCloudLinkStatusMap());
  IPC.on('showFileInFinder', async (filePath) => {
    const p = String(filePath || '').trim();
    if (!p) return;
    if (existsSync(p)) {
      shell.showItemInFolder(p);
    } else {
      const dir = dirname(p);
      if (existsSync(dir)) {
        await shell.openPath(dir);
      }
    }
  });
  IPC.on('enableChromeDevModeByIDs', async (ids, opts) => enableChromeDevModeForAccounts(normIds(ids), opts));
  IPC.on('pickUnpackedExtensionDir', async (defaultPath) => pickUnpackedExtensionDir(defaultPath));
  IPC.on('batchInstallUnpackedExtensionByIDs', async (ids, opts) =>
    batchInstallUnpackedExtensionForAccounts(normIds(ids), opts),
  );
  IPC.on('stopBatchInstallUnpackedExtension', async () => stopBatchInstallUnpackedExtension());
  IPC.on('getBatchInstallExtensionProgress', async () => getBatchInstallExtensionProgress());
  IPC.on('batchUpdateAccountPasswords', async (payload) => {
    const rawUpdates = Array.isArray(payload?.updates) ? payload.updates : [];
    const cleaned = rawUpdates
      .map((u) => ({ id: Number(u?.id), password: String(u?.password ?? '') }))
      .filter((u) => Number.isFinite(u.id) && u.password.length > 0);
    if (!cleaned.length) {
      throw new Error('没有需要更新的有效密码');
    }
    const { db } = await import('@main/db/DBServer');
    const existingList = await db.Account.getAccountsByIds(cleaned.map((u) => u.id));
    const byId = new Map(existingList.map((a) => [Number(a.id), a]));
    const backupItems: PasswordBackupItem[] = [];
    const toUpdate: Array<{ id: number; password: string }> = [];
    for (const item of cleaned) {
      const acc = byId.get(item.id);
      if (!acc) continue;
      backupItems.push({
        accountId: item.id,
        email: acc.email || '',
        oldPassword: acc.password || '',
        newPassword: item.password,
      });
      toUpdate.push({ id: item.id, password: item.password });
    }
    if (!toUpdate.length) {
      throw new Error('未找到对应的账号记录');
    }
    // 关键保障：先落盘备份所有旧密码，再写入数据库
    const batch = appendPasswordBackupBatch(backupItems, payload?.note);
    await db.Account.updateAccountsInBulk(toUpdate);
    return {
      updatedCount: toUpdate.length,
      batchId: batch.batchId,
      backupFilePath: getPasswordBackupFilePath(),
      batch,
    };
  });
  IPC.on('listPasswordBackups', async () => listPasswordBackupBatches());
  IPC.on('listGoogle2FABackups', async () => {
    const backupFilePath = getGoogle2FABackupPath();
    if (!existsSync(backupFilePath)) {
      return { backupFilePath, records: [] };
    }
    const { db } = await import('@main/db/DBServer');
    const allAccounts = await db.Account.getAllAccounts().catch(() => [] as Array<{ id: number; email?: string; twoFactorCode?: string }>);
    const byId = new Map<number, { id: number; email?: string; twoFactorCode?: string }>();
    const byEmail = new Map<string, { id: number; email?: string; twoFactorCode?: string }>();
    for (const a of allAccounts) {
      byId.set(Number(a.id), a);
      byEmail.set(String(a.email || '').trim().toLowerCase(), a);
    }
    const norm = (s?: string) => String(s || '').replace(/[\s\u00A0-]+/g, '').toUpperCase();

    const lines = readFileSync(backupFilePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const records: Array<{
      ts: string;
      accountId?: number;
      email: string;
      oldSecret: string;
      newSecret: string;
      status: 'staged' | 'committed' | 'failed';
      note?: string;
      dbMatchesNew?: boolean;
      dbMatchesOld?: boolean;
    }> = [];
    for (let i = lines.length - 1; i >= 0 && records.length < 200; i--) {
      try {
        const r = JSON.parse(lines[i]);
        const acc =
          (r.accountId != null ? byId.get(Number(r.accountId)) : undefined) ||
          byEmail.get(String(r.email || '').trim().toLowerCase());
        const curDb = norm(acc?.twoFactorCode);
        const newS = norm(r.newSecret);
        const oldS = norm(r.oldSecret);
        records.push({
          ts: String(r.ts || ''),
          accountId: r.accountId != null ? Number(r.accountId) : undefined,
          email: String(r.email || ''),
          oldSecret: String(r.oldSecret || ''),
          newSecret: String(r.newSecret || ''),
          status: r.status === 'committed' ? 'committed' : r.status === 'failed' ? 'failed' : 'staged',
          note: typeof r.note === 'string' ? r.note : undefined,
          dbMatchesNew: Boolean(curDb && newS && curDb === newS),
          dbMatchesOld: Boolean(curDb && oldS && curDb === oldS),
        });
      } catch {
        // ignore malformed line
      }
    }
    return { backupFilePath, records };
  });
  IPC.on('restorePasswordBackup', async (payload) => {
    const batch = findPasswordBackupBatch(String(payload?.batchId || ''));
    if (!batch) {
      throw new Error('未找到对应的老密码备份记录');
    }
    const filterIds = Array.isArray(payload?.accountIds) && payload.accountIds.length > 0
      ? new Set(payload.accountIds.map(Number))
      : null;
    const targets = filterIds
      ? batch.items.filter((it) => filterIds.has(Number(it.accountId)))
      : batch.items;
    if (!targets.length) {
      throw new Error('该备份中没有可恢复的账号');
    }
    const { db } = await import('@main/db/DBServer');
    const existingList = await db.Account.getAccountsByIds(targets.map((t) => Number(t.accountId)));
    const byId = new Map(existingList.map((a) => [Number(a.id), a]));
    const preRestoreBackup: PasswordBackupItem[] = [];
    const toUpdate: Array<{ id: number; password: string }> = [];
    for (const t of targets) {
      const acc = byId.get(Number(t.accountId));
      if (!acc) continue;
      preRestoreBackup.push({
        accountId: Number(t.accountId),
        email: acc.email || t.email,
        oldPassword: acc.password || '',
        newPassword: t.oldPassword,
      });
      toUpdate.push({ id: Number(t.accountId), password: t.oldPassword });
    }
    if (!toUpdate.length) {
      throw new Error('备份中的账号在数据库中已不存在');
    }
    appendPasswordBackupBatch(
      preRestoreBackup,
      `回滚老密码（来自 ${new Date(batch.ts).toLocaleString('zh-CN')} 备份）`,
    );
    await db.Account.updateAccountsInBulk(toUpdate);
    return { restoredCount: toUpdate.length };
  });
  IPC.on('batchUpdateAccount2FA', async (payload) => {
    const rawUpdates = Array.isArray(payload?.updates) ? payload.updates : [];
    const cleaned = rawUpdates
      .map((u) => ({
        id: Number(u?.id),
        twoFactorCode: String(u?.twoFactorCode ?? '').replace(/[\s\u00A0-]+/g, '').toUpperCase(),
      }))
      .filter((u) => Number.isFinite(u.id));
    if (!cleaned.length) {
      throw new Error('没有需要更新的账号 2FA');
    }
    const { db } = await import('@main/db/DBServer');
    const existingList = await db.Account.getAccountsByIds(cleaned.map((u) => u.id));
    const byId = new Map(existingList.map((a) => [Number(a.id), a]));
    const toUpdate: Array<{ id: number; twoFactorCode: string }> = [];
    for (const item of cleaned) {
      const acc = byId.get(item.id);
      if (!acc) continue;
      // 关键保障：先写入旧密钥与新密钥到 google-2fa-backup.jsonl，再更新数据库
      append2FABackup({
        ts: new Date().toISOString(),
        accountId: item.id,
        email: acc.email || '',
        oldSecret: acc.twoFactorCode || '',
        newSecret: item.twoFactorCode,
        status: 'committed',
        note: String(payload?.note || '手动修改 2FA'),
      });
      toUpdate.push({ id: item.id, twoFactorCode: item.twoFactorCode });
    }
    if (!toUpdate.length) {
      throw new Error('未找到对应的账号记录');
    }
    await db.Account.updateAccountsInBulk(toUpdate);
    return {
      updatedCount: toUpdate.length,
      backupFilePath: getGoogle2FABackupPath(),
    };
  });
  IPC.on('restoreGoogle2FABackup', async (payload) => {
    const secretToRestore = String(payload?.secretToRestore ?? '').replace(/[\s\u00A0-]+/g, '').toUpperCase();
    const { db } = await import('@main/db/DBServer');
    let acc = payload?.accountId != null ? await db.Account.getAccountById(Number(payload.accountId)).catch(() => null) : null;
    if (!acc && payload?.email) {
      const all = await db.Account.getAllAccounts();
      acc = all.find((a) => String(a.email || '').trim().toLowerCase() === String(payload.email || '').trim().toLowerCase()) || null;
    }
    if (!acc) {
      throw new Error('未在数据库中找到该账号');
    }
    append2FABackup({
      ts: new Date().toISOString(),
      accountId: Number(acc.id),
      email: acc.email || '',
      oldSecret: acc.twoFactorCode || '',
      newSecret: secretToRestore,
      status: 'committed',
      note: String(payload?.note || '回滚恢复旧 2FA 密钥'),
    });
    await db.Account.updateAccount(Number(acc.id), { twoFactorCode: secretToRestore });
    return { restored: true };
  });
}

/* ===== 工具 ===== */
function normIds(ids: any): number[] {
  return Array.isArray(ids) ? ids.map((v) => Number(v)).filter((n) => Number.isFinite(n)) : [];
}

const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));

export function detectBrowserIsExecutable(path?: string): true {
  if (!path) throw new Error(`浏览器可执行路径不存在！${path}`);
  if (!existsSync(path)) throw new Error(`浏览器可执行路径不存在！${path}`);
  if (!statSync(path).isFile()) throw new Error(`浏览器可执行路径错误（不是文件）！${path}`);
  const name = basename(path).toLowerCase();
  if (
    !(
      name === 'chrome' ||
      name === 'chrome.exe' ||
      name.includes('google chrome') ||
      name.includes('chrome')
    )
  )
    throw new Error(`浏览器可执行路径错误（非 chrome 命名）！${path}`);
  return true;
}

/* ===== 插件读取与复制 ===== */

function findMaxKey(obj: Record<string, any>, max = 128): string {
  let maxKey = -1;
  const keys = Object.keys(obj).map((it) => parseInt(it));
  for (const key of keys) {
    if (key <= max && key > maxKey) maxKey = key;
  }
  if (maxKey === -1) maxKey = Math.min(...keys);
  return '' + maxKey;
}

interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  last_update_time?: string;
  location?: number;
  path?: string;
  state?: number;
  disable_reasons?: number[];
  icon?: string;
  setting?: any;
  update_url?: string;
  settings_encrypted_hash?: string;
  install_signature_ids?: boolean;
  pinned?: boolean;
  commands?: any[];
}

async function loadExtensionsFromProfile(
  userDataPath: string,
  profile: string,
  containDisable = false,
): Promise<ExtensionInfo[]> {
  const extensionList: ExtensionInfo[] = [];
  if (!userDataPath || !profile) return extensionList;

  const sPrefPath = join(userDataPath, profile, 'Default', 'Secure Preferences');
  let sPrefObj: any = {};
  try {
    const { readFile } = await import('node:fs/promises');
    sPrefObj = JSON.parse(await readFile(sPrefPath, 'utf-8'));
  } catch { }

  const prefPath = join(userDataPath, profile, 'Default', 'Preferences');
  let prefObj: any = {};
  try {
    const { readFile } = await import('node:fs/promises');
    prefObj = JSON.parse(await readFile(prefPath, 'utf-8'));
  } catch {
    console.error('打开Preferences出错');
  }

  try {
    let extensionSettings: Record<string, any> = {};
    if (sPrefObj.extensions?.settings) {
      extensionSettings = sPrefObj.extensions.settings;
    } else if (prefObj.extensions?.settings) {
      extensionSettings = prefObj.extensions.settings;
    }

    const extensionSettingsArray = Object.entries(extensionSettings);
    if (extensionSettingsArray.length) {
      const arr = extensionSettingsArray.filter(
        ([, val]: [string, any]) =>
          (val.state || containDisable || !val.disable_reasons || val.disable_reasons.length === 0) &&
          (val.location === 1 || val.location === 4 || val.location === 6),
      );

      for (const [id, setting] of arr) {
        let iconPath = '';
        let name = '';
        let version = '';
        let isValid = true;
        let update_url = '';

        switch (setting.location) {
          case 1:
          case 6:
            try {
              if (setting.manifest?.icons) {
                const maxKey = findMaxKey(setting.manifest.icons);
                iconPath = join(
                  userDataPath,
                  profile,
                  'Default',
                  'Extensions',
                  setting.path,
                  setting.manifest.icons[maxKey],
                );
              }
              name = setting.manifest?.name || '';
              version = setting.manifest?.version || '';
              update_url = setting.manifest?.update_url || '';
            } catch (e) {
              console.error(e);
            }
            break;
          case 4:
            if (existsSync(setting.path)) {
              try {
                const { readFile } = await import('node:fs/promises');
                const manifestObj = JSON.parse(
                  await readFile(join(setting.path, 'manifest.json'), 'utf-8'),
                );
                const icons = manifestObj.icons;
                if (icons) {
                  const maxKey = findMaxKey(icons);
                  iconPath = join(setting.path, icons[maxKey]);
                }
                name = manifestObj.name || '';
                version = manifestObj.version || '';
                update_url = manifestObj.update_url || '';
              } catch (error) {
                console.log(error);
              }
            } else {
              isValid = false;
            }
            break;
        }

        if (isValid) {
          extensionList.push({
            id,
            name,
            version,
            last_update_time: setting.last_update_time,
            location: setting.location,
            path: setting.path,
            state: setting.state,
            disable_reasons: setting.disable_reasons,
            icon: iconPath,
            setting,
            update_url,
          });
        }
      }
    }

    if (sPrefObj.protection?.macs?.extensions) {
      const settingsEncryptedHash =
        sPrefObj.protection.macs.extensions.settings_encrypted_hash;
      extensionList.forEach((item) => {
        item.settings_encrypted_hash = settingsEncryptedHash?.[item.id];
      });
    }
  } catch (error) {
    console.log(error);
  }

  try {
    let install_signature_ids: string[] = [];
    let pinned: string[] = [];
    let commands: [string, any][] = [];
    if (prefObj.extensions) {
      if (prefObj.extensions.install_signature) {
        install_signature_ids = prefObj.extensions.install_signature.ids || [];
      }
      pinned = prefObj.extensions.pinned_extensions || [];
      if (prefObj.extensions.commands) {
        commands = Object.entries(prefObj.extensions.commands);
      }
    }
    extensionList.forEach((item) => {
      item.install_signature_ids = install_signature_ids.includes(item.id);
      item.pinned = pinned.includes(item.id);
      item.commands = commands.filter(([, val]) => val.extension === item.id);
    });
  } catch (error) {
    console.log(error);
  }

  return extensionList;
}

const COPY_FILE_LIST = [
  'Extensions',
  'Local Extension Settings',
  'Secure Preferences',
  'Preferences',
];

async function copyDir(src: string, dest: string): Promise<boolean> {
  try {
    const fsExtra = await import('fs-extra');
    await fsExtra.copy(src, dest, { overwrite: true });
    return true;
  } catch (e: any) {
    console.log(`复制路径失败，从${src} 到 ${dest}`, e.message);
    return false;
  }
}

async function asyncEvery<T>(arr: T[], callback: (item: T) => Promise<boolean>): Promise<boolean> {
  const results = await Promise.all(arr.map(callback));
  return results.every(Boolean);
}

async function copyProfileExtensions(
  userDataPath: string,
  templateProfile: string,
  targetProfiles: string[],
): Promise<void> {
  const { IPC } = await import('@main/IPC');

  const sourcePath = join(userDataPath, templateProfile, 'Default');
  if (!existsSync(sourcePath)) {
    IPC.send('showMessage', 'error', '选中的模板配置文件夹不存在');
    return;
  }

  if (!COPY_FILE_LIST.every((name) => existsSync(join(sourcePath, name)))) {
    IPC.send('showMessage', 'error', '选中的模板缺少配置');
    return;
  }

  const failed: string[] = [];
  for (const target of targetProfiles) {
    const targetPath = join(userDataPath, target, 'Default');
    if (!existsSync(targetPath)) {
      IPC.send('showMessage', 'error', `目标文件夹${targetPath}不存在`);
      continue;
    }

    const result = await asyncEvery(COPY_FILE_LIST, async (name) => {
      const sourceFile = join(sourcePath, name);
      const targetFile = join(targetPath, name);
      if (name.includes('Extension') && !existsSync(targetFile)) {
        mkdirSync(targetFile, { recursive: true });
      }
      return copyDir(sourceFile, targetFile);
    });

    if (!result) {
      failed.push(target);
    }
    await delay(1000);
  }

  IPC.send(
    'showMessage',
    'success',
    `全部复制完成` +
    (failed.length
      ? `，${failed.join('，')} 复制失败，请完全退出浏览器后重新复制`
      : ''),
  );
}
