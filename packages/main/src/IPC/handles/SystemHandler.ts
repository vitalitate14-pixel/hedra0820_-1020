import { app, shell, clipboard } from 'electron';
import { existsSync, statSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { IPCMain } from '@main/IPC/IPCMain';
import { taskManager } from '@main/modules/taskManager';
import { MainMessage, RenderMessage } from '@main/IPC/messageType';
import { checkIfNeedInstallVpnExt, installVpnExtIfNeeded } from '@main/helpers/installVpnExt';
import {
  spawnFallbackOpen,
  guessChromeExecutablePath,
  isPidAlive,
} from '@main/helpers/chromeOperator';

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
} from '@main/helpers/bookmarksTemplate';

import { getAccountMeta, setAccountMeta, removeAccountMeta } from '@main/helpers/metaStore';
// import { arrangeAllChromeWindowsByEmails } from '../../helpers/windowArrangeHelper';

const localOpenMap: Record<number, number> = {};

export function SystemHandler(IPC: IPCMain<RenderMessage, MainMessage>) {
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
        const args = [
          `--user-data-dir=${userDataDir}`,
          `--profile-directory=${dir}`,
          '--no-first-run',
          '--no-default-browser-check',
        ];
        const url = (urlMap && typeof urlMap[dir] === 'string' && urlMap[dir]) ? urlMap[dir] : 'about:blank';
        args.push(url);
        try {
          const child = require('node:child_process').spawn(chromePath, args, { detached: true, stdio: 'ignore' });
          child.unref();
          const pid = child.pid ?? 0;
          out[dir] = pid;
          if (pid) sysOpenMap[dir] = pid;
        } catch {}
      }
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
            // 使用 PowerShell 查询 chrome.exe 的命令行，匹配 --profile-directory
            const { execSync } = require('node:child_process');
            const out: string = execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process | where { $_.Name -eq \"chrome.exe\" } | Select-Object ProcessId,CommandLine | Format-Table -HideTableHeaders"', { encoding: 'utf8' });
            const lines = out.split(/\r?\n/).map((l: string) => l.trim()).filter(Boolean);
            for (const line of lines) {
              // 解析形如: 12345  C:\...\chrome.exe --user-data-dir=... --profile-directory=Profile 1 ...
              const m = line.match(/^(\d+)\s+(.*)$/);
              if (!m) continue;
              const pid = Number(m[1]);
              const cmd = m[2] || '';
              // 兼容 --profile-directory=Profile 1 或 --profile-directory="Profile 1"
              const re = new RegExp(`--profile-directory\s*=\s*\"?${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\"?`, 'i');
              if (re.test(cmd)) {
                try {
                  // Windows：结束整个进程树
                  require('node:child_process').execSync(`taskkill /PID ${pid} /T /F`);
                } catch {}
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
                try { process.kill(pid, 'SIGTERM'); } catch {}
              }
            }
          }
        } catch {}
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
        } catch {}
      };
      const killPidTree = (pid?: number) => {
        if (!pid) return;
        try {
          if (process.platform === 'win32') {
            require('node:child_process').execSync(`taskkill /PID ${pid} /T /F`);
          } else {
            process.kill(pid);
          }
        } catch {}
      };
      for (const dir of dirs) {
        const pid = sysOpenMap[dir];
        if (pid && isPidAlive(pid)) { killPidTree(pid); }
        // 兜底：扫描系统进程，关闭所有命令行中带有该 profile 的 Chrome
        await closeExtraByScan(dir);
        // macOS 再兜底：尝试关闭包含目录名的标签页/空窗口
        await closeByAppleScript(dir);
        delete sysOpenMap[dir];
      }
    } catch {}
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
      for (const dir of dirs) {
        const pid = sysOpenMap[dir];
        if (pid && isPidAlive(pid)) { states[dir] = true; continue; }
        // 锁文件兜底
        if (root) {
          const dirPath = join(root, dir);
          states[dir] = locks.some((f) => existsSync(join(dirPath, f)) || existsSync(join(dirPath, 'Default', f)));
        } else {
          states[dir] = false;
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
    const out: Record<string, { tags: string[]; note: string }> = {};
    for (const dir of list) {
      const k = `sys:${dir}`;
      const v = map[k] || { tags: [], note: '' };
      out[dir] = { tags: Array.isArray(v.tags) ? v.tags : [], note: typeof v.note === 'string' ? v.note : '' };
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
    };
    lowDb.set(`accountMeta.${k}`, next).write();
  });

  // 标签/备注
  IPC.on('getAccountMeta', async (ids) => getAccountMeta(normIds(ids)));
  IPC.on('setAccountMeta', async ({ id, tags, note }) => {
    if (!Number.isFinite(id)) return '缺少 id';
    setAccountMeta(id, { tags: tags, note: note });
    return '';
  });

  // 运行：仅创建“稳定目录”，然后把模板写到“已有候选目录”（不新建）
  IPC.on('runAccountsByIDs', async (ids, type) => {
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
    } catch {}
    taskManager.run(ids, type);
  });

  // 打开：taskManager → 延迟校验 → 兜底 spawn
  IPC.on('openBrowsersByIds', async (ids, urlMap) => {
    const list = normIds(ids);
    const { db } = await import('@main/db/DBServer');
    const notRegistered: number[] = [];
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
      try { console.log('[openBrowsersByIds] urlMap:', urlMap); } catch {}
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
      // 自动排列窗口功能已移除
    } catch (error) {
      console.error(error);
      return notRegistered;
    }
    return notRegistered;
  });

  // 关闭
  IPC.on('closeBrowsersByIds', async (ids) => {
    const list = normIds(ids);
    try {
      await taskManager.closeBrowsersByIds(list);
    } catch (error) {
      console.error(error);
      for (const id of list) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid);
          } catch {}
          delete localOpenMap[id];
        }
      }
    }
  });

  // 状态
  IPC.on('getBrowserOpenStates', async (ids) => {
    const list = normIds(ids);
    let states: Record<number, boolean> = {};
    try {
      states = taskManager.getOpenStatesByIds(list) || {};
    } catch (error) {}
    if (!Object.keys(states).length) {
      for (const id of list) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          states[id] = true;
        } else {
          states[id] = false;
        }
      }
    }
    return states;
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

  // 删除账号 + 清理Profile（仅清理已存在的候选目录）
  IPC.on('deleteAccountsAndProfiles', async (ids) => {
    const list = normIds(ids);
    const { db } = await import('@main/db/DBServer');

    try {
      await taskManager.closeBrowsersByIds(list);
    } catch {
      for (const id of list) {
        const pid = localOpenMap[id];
        if (pid && isPidAlive(pid)) {
          try {
            process.kill(pid);
          } catch {}
          delete localOpenMap[id];
        }
      }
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
    } catch {}
    try {
      removeAccountMeta(list);
    } catch {}

    return { removed: removed.length, errors };
  });

  // 小工具
  IPC.on('writeToClipboard', async (str: string) => clipboard.writeText(str));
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
