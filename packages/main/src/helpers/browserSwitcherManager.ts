import { app, BrowserWindow, ipcMain, screen, shell, Menu, clipboard } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import totp from 'totp-generator';
import { lowDb } from '../lowdb';
import { db } from '../db/DBServer';
import { getAccountMeta, setAccountMeta } from './metaStore';
import { sanitizeForFolder } from './bookmarksTemplate';
import { emailToPidMap, isPidAlive } from './chromeOperator';
import { IPC } from '../IPC';
import { scopedBrowserWindowList, closeDedicatedHedraBrowsers } from './browserWindowOwnership';
import { runBrowserWindowNative } from './browserWindowNative';
import { pullPreviews, sendPreviewInput, releasePreviewRequester, requestScreenCapturePermission, screenCaptureStatus, currentBrowserUrl, type PreviewInput, type PreviewRequest, type PreviewResult } from './screencastHub';
import { firefoxPoolManager } from '../firefoxPool/manager';

type Orientation = 'horizontal' | 'vertical';
type Rect = { x: number; y: number; width: number; height: number };
export type PreviewQuality = 'low' | 'std' | 'high';
export type PreviewPrefs = { enabled: boolean; width: number; quality: PreviewQuality; hoverOnly: boolean };
type DockPlacement = { x?: number; y?: number; orientation?: Orientation; preview?: Partial<PreviewPrefs> };
type MiniSettings = { autoOpen: boolean; split: { enabled: boolean; groups: string[] }; systemCapture: boolean; addGroup: boolean; showCopyButtons: boolean; wrapColumns: boolean; rowsPerColumn: number; showFirefoxContainers: boolean; docks: Record<string, DockPlacement> };

/** 主 mini（原来的悬浮栏）。开启分组拆分后，它显示“未拆分出去”的窗口。 */
const MAIN = 'main';
const groupKey = (group: string) => `g:${group}`;
const groupOfKey = (key: string) => key.startsWith('g:') ? key.slice(2) : undefined;
const DEFAULT_PREVIEW: PreviewPrefs = { enabled: false, width: 160, quality: 'std', hoverOnly: false };
/** 设置版本：v2 起默认画面改为「小」，旧版自动保存的默认值 240 视为未设置 */
const PREVIEW_PREFS_VERSION = 2;
/** 清晰度预设：帧率 / JPEG 质量 / 相对“格子物理像素”（宽度 × 屏幕倍率）的倍数 */
export const QUALITY_PRESETS: Record<PreviewQuality, { fps: number; quality: number; scale: number }> = {
    low: { fps: 1, quality: 60, scale: 0.75 },
    std: { fps: 4, quality: 80, scale: 1 },
    high: { fps: 8, quality: 100, scale: 1.5 },
};

class Dock {
    orientation: Orientation = 'horizontal';
    interactiveBounds: Rect[] = [];
    ignoringMouse = true;
    mouseTimer?: ReturnType<typeof setInterval>;
    saveTimer?: ReturnType<typeof setTimeout>;
    readonly contentsId: number;
    constructor(readonly key: string, readonly window: BrowserWindow) { this.contentsId = window.webContents.id; }
    get group() { return groupOfKey(this.key); }
    alive() { return !this.window.isDestroyed(); }
}
const docks = new Map<string, Dock>();
/** 本次打开期间被用户手动隐藏的分组 mini；重新打开悬浮栏时恢复。 */
const dismissed = new Set<string>();

function updateMousePassthrough(dock: Dock) {
    if (!dock.alive() || !dock.window.isVisible()) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = dock.window.getBounds();
    const x = cursor.x - bounds.x; const y = cursor.y - bounds.y;
    const inside = dock.interactiveBounds.some(rect => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height);
    if (dock.ignoringMouse !== !inside) {
        dock.ignoringMouse = !inside;
        dock.window.setIgnoreMouseEvents(dock.ignoringMouse, { forward: true });
    }
}

// ---------------- 设置读写 ----------------
const legacyPlacementFile = () => path.join(app.getPath('userData'), 'browser-switcher-position.json');
function realGroups(): string[] {
    return ((lowDb.get('groups').value() as string[]) || []).filter(group => group && !/^[\s\u200B]*ord:/i.test(group) && !group.startsWith('__ord_'));
}
function readSettings(): MiniSettings {
    const raw = (lowDb.get('miniDock').value() as any) || {};
    return {
        autoOpen: typeof raw.autoOpen === 'boolean' ? raw.autoOpen : false,
        split: { enabled: Boolean(raw.split?.enabled), groups: Array.isArray(raw.split?.groups) ? raw.split.groups.filter(item => typeof item === 'string') : [] },
        systemCapture: Boolean(raw.systemCapture),
        addGroup: Boolean(raw.addGroup),
        showCopyButtons: typeof raw.showCopyButtons === 'boolean' ? raw.showCopyButtons : true,
        wrapColumns: Boolean(raw.wrapColumns),
        rowsPerColumn: Math.max(1, Math.min(30, Math.floor(Number(raw.rowsPerColumn) || 6))),
        showFirefoxContainers: raw.showFirefoxContainers === true,
        docks: raw.docks && typeof raw.docks === 'object' ? raw.docks : {},
    };
}
function writeSettings(next: MiniSettings) {
    try { lowDb.set('miniDock', next).write(); } catch (error) { console.error('[MiniDock] 保存设置失败', error); }
}
function readPlacement(key: string): DockPlacement {
    const stored = readSettings().docks[key] || {};
    if (key !== MAIN) return stored;
    // 主 mini 的位置和方向沿用旧版文件，升级后位置不变
    try {
        const saved = JSON.parse(fs.readFileSync(legacyPlacementFile(), 'utf8'));
        return { ...stored, x: saved.x, y: saved.y, orientation: saved.orientation };
    } catch { return stored; }
}
function writePlacement(key: string, patch: DockPlacement) {
    const current = readSettings();
    current.docks[key] = { ...(current.docks[key] || {}), ...patch };
    writeSettings(current);
}
function previewPrefs(key: string): PreviewPrefs {
    const stored: Partial<PreviewPrefs> & { v?: number } = readPlacement(key).preview || {};
    // 旧版本切换开关时会把默认宽度 240 一起保存，升级后按新的默认值（小）处理
    const width = Number(stored.v === PREVIEW_PREFS_VERSION || stored.width !== 240 ? stored.width : DEFAULT_PREVIEW.width);
    return {
        enabled: typeof stored.enabled === 'boolean' ? stored.enabled : DEFAULT_PREVIEW.enabled,
        width: Number.isFinite(width) ? Math.max(120, Math.min(560, Math.round(width))) : DEFAULT_PREVIEW.width,
        quality: stored.quality === 'low' || stored.quality === 'high' || stored.quality === 'std' ? stored.quality : DEFAULT_PREVIEW.quality,
        hoverOnly: typeof stored.hoverOnly === 'boolean' ? stored.hoverOnly : DEFAULT_PREVIEW.hoverOnly,
    };
}
function setPreviewPrefs(key: string, patch: Partial<PreviewPrefs>) {
    const next = { ...previewPrefs(key) };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.hoverOnly === 'boolean') next.hoverOnly = patch.hoverOnly;
    if (patch.quality === 'low' || patch.quality === 'std' || patch.quality === 'high') next.quality = patch.quality;
    if (typeof patch.width === 'number' && Number.isFinite(patch.width)) next.width = Math.max(120, Math.min(560, Math.round(patch.width)));
    writePlacement(key, { preview: { ...next, v: PREVIEW_PREFS_VERSION } as PreviewPrefs });
    return next;
}
function savePlacement(dock: Dock) {
    if (!dock.alive()) return;
    const bounds = dock.window.getBounds();
    if (dock.key === MAIN) {
        try { fs.writeFileSync(legacyPlacementFile(), JSON.stringify({ ...bounds, orientation: dock.orientation })); } catch { }
    } else writePlacement(dock.key, { x: bounds.x, y: bounds.y, orientation: dock.orientation });
}

// ---------------- 窗口列表 ----------------
let pending: Promise<any> | undefined;
let lastList: { at: number; result: any } | undefined;
// 与悬浮栏轮询共用同一次原生枚举，避免并发启动多个 browser-windows / ps。
function refreshList(): Promise<any> {
    if (!pending) {
        pending = scopedBrowserWindowList()
            .then(result => {
                const containers = firefoxPoolManager.listOpenContainerWindowsForMini();
                const byInstance = new Map<string, typeof containers>();
                for (const row of containers) {
                    const list = byInstance.get(row.ffInstanceId) || [];
                    list.push(row);
                    byInstance.set(row.ffInstanceId, list);
                }
                const ffRows = readSettings().showFirefoxContainers ? containers : [...byInstance].map(([instance, rows]) => ({
                    ...rows[0], name: `Firefox ${instance}`, title: `Firefox ${instance} · ${rows.length} 个容器（点击切换到其中一个；展开容器后可单独管理）`, ffGrouped: true, ffContainerCount: rows.length,
                }));
                const merged = result?.error
                    ? (ffRows.length ? { windows: ffRows, trusted: true } : result)
                    : { ...result, windows: [...(result.windows || []), ...ffRows] };
                if (!merged.error) lastList = { at: Date.now(), result: merged };
                return merged;
            })
            .finally(() => { pending = undefined; });
    }
    return pending;
}
// 悬浮栏每 750ms 轮询一次，短时间内的结果可直接复用（多个 mini 同时轮询也只枚举一次）。
function recentList(maxAge = 2000): Promise<any> {
    if (lastList && Date.now() - lastList.at <= maxAge) return Promise.resolve(lastList.result);
    return refreshList();
}
async function findRow(id: string, maxAge = 2000) {
    let current = await recentList(maxAge);
    let row = (current.windows || []).find(row => row.id === id);
    if (!row && !current.error) { current = await refreshList(); row = (current.windows || []).find(row => row.id === id); }
    return { current, row };
}
let accountsCache: { at: number; list: Promise<any[]> } | undefined;
function cachedAccounts() {
    if (!accountsCache || Date.now() - accountsCache.at > 3000) {
        const list = db.Account.getAllAccounts();
        list.catch(() => { accountsCache = undefined; });
        accountsCache = { at: Date.now(), list };
    }
    return accountsCache.list;
}
// 配置目录名由 sanitizeForFolder(email) 生成，可能多个邮箱对应同一目录；有歧义时宁可不识别，也不显示别的账号的分组。
// macOS 文件系统默认不区分大小写，A@x.com 与 a@x.com 实际共用同一个目录，因此按小写比较。
export function profileKey(email: string) {
    return sanitizeForFolder(String(email || '')).toLowerCase();
}
function accountForRow(accounts: any[], row: { name: string; pid: number; ffAccountId?: number }): { account?: any; ambiguous: boolean; matches: any[] } {
    if (row.ffAccountId) {
        const acc = accounts.find(account => account.id === row.ffAccountId);
        return { account: acc, ambiguous: false, matches: acc ? [acc] : [] };
    }
    const key = String(row.name || '').toLowerCase();
    // 兼容旧版直接用原始邮箱命名的目录
    const matches = accounts.filter(account => profileKey(account.email) === key || String(account.email || '').trim().toLowerCase() === key);
    if (matches.length <= 1) return { account: matches[0], ambiguous: false, matches };
    const email = [...emailToPidMap].find(([, pid]) => pid === row.pid)?.[0];
    const exact = email ? matches.filter(account => account.email === email) : [];
    return exact.length === 1 ? { account: exact[0], ambiguous: false, matches } : { ambiguous: true, matches };
}
const isRealTag = (tag: string) => !!tag && !/^[\s\u200B]*ord:/i.test(tag) && !tag.startsWith('__ord_');
let taskManagerRef: { getTaskStatus(id: number): string | undefined } | undefined;
/** 悬浮栏悬停提示用：窗口对应的账号、全部标签和登录任务状态 */
function describeRow(accounts: any[], row: any): { email?: string; tags?: string[]; duplicates?: string[]; taskStatus?: string } {
    if (row.ffGrouped) return {};
    if (row.dedicatedProcess) {
        const found = accountForRow(accounts, row);
        if (found.ambiguous) return { duplicates: found.matches.map(account => account.email) };
        if (!found.account) return {};
        return { email: found.account.email, tags: getAccountMeta([found.account.id])[found.account.id].tags.filter(isRealTag), taskStatus: taskManagerRef?.getTaskStatus(found.account.id) };
    }
    const match = /^系统 Chrome · (.+)$/.exec(row.name || '');
    if (!match) return {};
    return { tags: (((lowDb.get(`accountMeta.sys:${match[1]}`).value() as any)?.tags || []) as string[]).filter(isRealTag) };
}
/** 带账号信息的完整窗口列表（所有 mini 共用） */
async function describedList(): Promise<any> {
    const result = await refreshList();
    if (result?.error || !Array.isArray(result?.windows)) return result;
    if (!taskManagerRef) taskManagerRef = await import('../modules/taskManager').then(module => module.taskManager).catch(() => undefined);
    const accounts = await cachedAccounts().catch(() => []);
    // 不修改缓存中的原始对象
    return { ...result, windows: result.windows.map(row => { try { return { ...row, ...describeRow(accounts, row) }; } catch { return row; } }) };
}
/** 窗口应显示在哪些 mini：账号属于多个已选分组时，每个分组的 mini 都显示；都不属于时留在主 mini。 */
function dockKeysForRow(row: { tags?: string[] }, settings: MiniSettings, groups: string[]): string[] {
    if (!settings.split.enabled) return [MAIN];
    const chosen = settings.split.groups.filter(group => groups.includes(group) && (row.tags || []).includes(group));
    return chosen.length ? chosen.map(groupKey) : [MAIN];
}

// ---------------- mini 窗口 ----------------
function rendererQuery(query: Record<string, string>) {
    const devURL = process.env.VITE_DEV_SERVER_URL || import.meta.env.VITE_DEV_SERVER_URL;
    return { devURL: !app.isPackaged && devURL ? devURL : undefined, query };
}
function loadRenderer(window: BrowserWindow, query: Record<string, string>) {
    const { devURL } = rendererQuery(query);
    if (devURL) { const url = new URL(devURL); for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value); window.loadURL(url.toString()); }
    else window.loadFile(path.join(app.getAppPath(), 'packages/renderer/dist/index.html'), { query });
}
function createDock(key: string, fallback?: { x: number; y: number }) {
    const area = screen.getPrimaryDisplay().workArea;
    let position = fallback || { x: area.x + Math.round((area.width - 380) / 2), y: area.y + area.height - 160 };
    const saved = readPlacement(key);
    const orientation: Orientation = saved.orientation === 'vertical' ? 'vertical' : 'horizontal';
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
        const display = screen.getDisplayNearestPoint({ x: saved.x!, y: saved.y! }).workArea;
        position = { x: Math.max(display.x, Math.min(saved.x!, display.x + display.width - 380)), y: Math.max(display.y, Math.min(saved.y!, display.y + display.height - 146)) };
    }
    const group = groupOfKey(key);
    const window = new BrowserWindow({
        width: orientation === 'vertical' ? 96 : 240, height: orientation === 'vertical' ? 320 : 146, x: position.x, y: position.y,
        minWidth: 88, minHeight: 120, resizable: false, modal: false, focusable: false, skipTaskbar: process.platform !== 'darwin', acceptFirstMouse: true, type: process.platform === 'darwin' ? 'panel' : undefined, hasShadow: false, frame: false, transparent: true, alwaysOnTop: true, fullscreenable: false, maximizable: false,
        title: group ? `浏览器悬浮工具 · ${group}` : '浏览器悬浮工具', show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(app.getAppPath(), 'packages/preload/dist/index.cjs'), sandbox: false }
    });
    const dock = new Dock(key, window);
    dock.orientation = orientation;
    docks.set(key, dock);
    window.setAlwaysOnTop(true, 'floating');
    window.setIgnoreMouseEvents(true, { forward: true });
    dock.mouseTimer = setInterval(() => updateMousePassthrough(dock), 50);
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    loadRenderer(window, { browsers: '1', dock: key });
    window.once('ready-to-show', () => {
        if (!window.isDestroyed()) {
            window.showInactive();
            if (key === MAIN) broadcastSwitcherState();
        }
    });
    window.on('closed', () => {
        clearInterval(dock.mouseTimer); clearTimeout(dock.saveTimer); dock.interactiveBounds = [];
        releasePreviewRequester(`${dock.contentsId}:dock`);
        if (docks.get(key) === dock) docks.delete(key);
        // 关闭主 mini 时，分组 mini 一起关闭
        if (key === MAIN) {
            for (const other of [...docks.values()]) if (other.alive()) other.window.close();
            broadcastSwitcherState();
        }
    });
    window.on('move', () => { clearTimeout(dock.saveTimer); dock.saveTimer = setTimeout(() => savePlacement(dock), 300); });
    return dock;
}
export function isBrowserSwitcherOpen(): boolean {
    const main = docks.get(MAIN);
    return Boolean(main && main.alive() && main.window.isVisible());
}
function broadcastSwitcherState() {
    try {
        IPC.send('miniSwitcherStateChange', { open: isBrowserSwitcherOpen(), autoOpen: readSettings().autoOpen });
    } catch { }
}
export function openBrowserSwitcher() {
    dismissed.clear();
    const main = docks.get(MAIN);
    if (main?.alive()) {
        main.window.showInactive();
        broadcastSwitcherState();
        void syncGroupDocks(true);
        return;
    }
    createDock(MAIN);
    broadcastSwitcherState();
    void syncGroupDocks(true);
}
/** 自动打开入口（仅当用户在设置中主动开启「自动弹出 Mini 窗」时才打开，默认不打开） */
export function autoOpenBrowserSwitcher() {
    if (!readSettings().autoOpen) return;
    openBrowserSwitcher();
}
export function closeBrowserSwitcherAll() {
    for (const dock of [...docks.values()]) {
        if (dock.alive()) dock.window.close();
    }
    docks.clear();
    broadcastSwitcherState();
}
export function toggleBrowserSwitcher() {
    if (isBrowserSwitcherOpen()) {
        closeBrowserSwitcherAll();
        return { open: false, autoOpen: readSettings().autoOpen };
    }
    openBrowserSwitcher();
    return { open: true, autoOpen: readSettings().autoOpen };
}

let syncing: Promise<void> | undefined;
let lastSync = 0;
/** 按当前窗口与分组设置创建 / 显示 / 隐藏 / 关闭分组 mini。 */
function syncGroupDocks(force = false): Promise<void> {
    if (syncing) return syncing;
    if (!force && Date.now() - lastSync < 900) return Promise.resolve();
    syncing = (async () => {
        try {
            const main = docks.get(MAIN);
            const settings = readSettings();
            const groups = realGroups();
            if (!main?.alive()) { for (const dock of [...docks.values()]) if (dock.alive()) dock.window.close(); return; }
            const wantedGroups = settings.split.enabled ? settings.split.groups.filter(group => groups.includes(group)) : [];
            // 不再需要的分组 mini：关闭
            for (const dock of [...docks.values()]) {
                if (dock.key !== MAIN && (!dock.group || !wantedGroups.includes(dock.group))) dock.window.close();
            }
            if (!wantedGroups.length) return;
            const list = await describedList();
            if (list?.error) return;
            const present = new Set<string>();
            for (const row of list.windows || []) for (const key of dockKeysForRow(row, settings, groups)) present.add(key);
            const mainBounds = main.window.getBounds();
            let index = 0;
            for (const group of wantedGroups) {
                const key = groupKey(group);
                const existing = docks.get(key);
                const shouldShow = present.has(key) && !dismissed.has(key);
                if (!existing) {
                    index++;
                    // 没有保存过位置的分组 mini：依次排在主 mini 上方
                    if (shouldShow) createDock(key, { x: mainBounds.x, y: Math.max(0, mainBounds.y - index * (mainBounds.height + 8)) });
                } else if (existing.alive()) {
                    if (shouldShow && !existing.window.isVisible()) existing.window.showInactive();
                    else if (!shouldShow && existing.window.isVisible()) existing.window.hide();
                }
            }
        } catch (error) {
            console.error('[MiniDock] 同步分组 mini 失败', error);
        } finally { lastSync = Date.now(); syncing = undefined; }
    })();
    return syncing;
}

const dockOf = (event: Electron.IpcMainInvokeEvent): Dock | undefined => {
    for (const dock of docks.values()) if (dock.alive() && event.sender === dock.window.webContents) return dock;
    return undefined;
};
const owns = (event: Electron.IpcMainInvokeEvent) => Boolean(dockOf(event));

async function activateRow(id: string) {
    const { current, row: selected } = await findRow(id);
    if (current.error) return { error: current.error };
    if (!selected) return { error: '这个窗口不是 Hedra 打开的浏览器，已拒绝切换。' };
    if (selected.ffAccountId) {
        const ok = await firefoxPoolManager.focusAccountTab(selected.ffAccountId);
        return ok ? { ok: true } : { error: '切换 Firefox 容器标签页失败，可能已关闭。' };
    }
    if (selected.dedicatedProcess) {
        if (current.trusted && selected.windowId) {
            const result = await runBrowserWindowNative(['activate', `${selected.pid}:${selected.windowId}`]);
            if (result.ok) return result;
        }
        return runBrowserWindowNative(['activate-app', String(selected.pid)]);
    }
    return runBrowserWindowNative(['activate', id]);
}

ipcMain.handle('browsers:open', () => {
    openBrowserSwitcher();
    return { open: true, autoOpen: readSettings().autoOpen };
});
ipcMain.handle('browsers:close-all', () => {
    closeBrowserSwitcherAll();
    return { open: false, autoOpen: readSettings().autoOpen };
});
ipcMain.handle('browsers:toggle', () => toggleBrowserSwitcher());
ipcMain.handle('browsers:status', () => ({
    open: isBrowserSwitcherOpen(),
    autoOpen: readSettings().autoOpen,
}));
ipcMain.handle('browsers:set-auto-open', (_event, enabled: boolean) => {
    const settings = readSettings();
    settings.autoOpen = Boolean(enabled);
    writeSettings(settings);
    broadcastSwitcherState();
    return { open: isBrowserSwitcherOpen(), autoOpen: settings.autoOpen };
});
ipcMain.handle('browsers:list', async event => {
    const dock = dockOf(event);
    if (!dock) return { error: '请从浏览器悬浮工具读取窗口。' };
    const result = await describedList();
    if (result?.error || !Array.isArray(result?.windows)) return result;
    if (dock.key === MAIN) void syncGroupDocks();
    const settings = readSettings(); const groups = realGroups();
    return { ...result, windows: result.windows.filter(row => dockKeysForRow(row, settings, groups).includes(dock.key)) };
});
ipcMain.handle('browsers:activate', async (event, id) => {
    if (!owns(event) || typeof id !== 'string' || !/^\d+:\d+$/.test(id)) return { error: '窗口参数无效。' };
    return activateRow(id);
});
ipcMain.handle('browsers:permission', async event => {
    if (!owns(event)) return;
    await runBrowserWindowNative(['permission']);
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
});
ipcMain.handle('browsers:close', event => {
    const dock = dockOf(event);
    if (!dock) return;
    // 分组 mini 只隐藏自己（本次打开期间），主 mini 关闭时全部关闭
    if (dock.key !== MAIN) dismissed.add(dock.key);
    dock.window.close();
});
ipcMain.handle('browsers:show-main', async event => {
    if (!owns(event)) return;
    const { restoreOrCreateWindow } = await import('../mainWindow');
    await restoreOrCreateWindow();
});
ipcMain.handle('browsers:interactive-bounds', (event, rectangles) => {
    const dock = dockOf(event);
    if (!dock || !Array.isArray(rectangles) || rectangles.length > 8) return;
    dock.interactiveBounds = rectangles.filter(rect => rect && ['x', 'y', 'width', 'height'].every(key => typeof rect[key] === 'number' && Number.isFinite(rect[key])) && rect.width > 0 && rect.height > 0);
    updateMousePassthrough(dock);
});
ipcMain.handle('browsers:drag-move', (event, delta: { dx: number; dy: number }) => {
    const dock = dockOf(event);
    if (!dock || !delta || typeof delta.dx !== 'number' || typeof delta.dy !== 'number') return;
    if (!Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return;
    const bounds = dock.window.getBounds();
    dock.window.setPosition(Math.round(bounds.x + delta.dx), Math.round(bounds.y + delta.dy));
});
ipcMain.handle('browsers:get-layout', event => {
    const dock = dockOf(event);
    if (!dock) return { orientation: 'horizontal' };
    const settings = readSettings();
    return {
        orientation: dock.orientation,
        key: dock.key,
        group: dock.group,
        preview: previewPrefs(dock.key),
        split: settings.split,
        systemCapture: settings.systemCapture,
        showCopyButtons: settings.showCopyButtons,
        wrapColumns: settings.wrapColumns,
        rowsPerColumn: settings.rowsPerColumn,
        showFirefoxContainers: settings.showFirefoxContainers,
        screenPermission: screenCaptureStatus(),
        groups: realGroups(),
    };
});
ipcMain.handle('browsers:set-copy-buttons', (event, enabled) => {
    if (!owns(event) || typeof enabled !== 'boolean') return null;
    const settings = readSettings();
    settings.showCopyButtons = enabled;
    writeSettings(settings);
    return enabled;
});
ipcMain.handle('browsers:set-wrap-columns', (event, enabled) => {
    if (!owns(event) || typeof enabled !== 'boolean') return null;
    const settings = readSettings();
    settings.wrapColumns = enabled;
    writeSettings(settings);
    return enabled;
});
ipcMain.handle('browsers:set-mini-display', (event, patch) => {
    if (!owns(event) || !patch || typeof patch !== 'object') return null;
    const settings = readSettings();
    if (typeof patch.rowsPerColumn === 'number' && Number.isFinite(patch.rowsPerColumn)) settings.rowsPerColumn = Math.max(1, Math.min(30, Math.floor(patch.rowsPerColumn)));
    if (typeof patch.showFirefoxContainers === 'boolean') settings.showFirefoxContainers = patch.showFirefoxContainers;
    writeSettings(settings);
    lastList = undefined;
    return { rowsPerColumn: settings.rowsPerColumn, showFirefoxContainers: settings.showFirefoxContainers };
});
ipcMain.handle('browsers:copy-account-field', async (event, id, field) => {
    if (!owns(event) || typeof id !== 'string' || !/^\d+:\d+$/.test(id) || !['email', 'password', 'totp'].includes(field)) return { error: '复制参数无效。' };
    const current = await refreshList();
    if (current.error) return { error: current.error };
    const row = (current.windows || []).find(item => item.id === id);
    if (!row?.dedicatedProcess) return { error: '该窗口没有可复制的账号信息。' };
    const found = accountForRow(await db.Account.getAllAccounts(), row);
    if (!found.account) return { error: found.ambiguous ? '账号匹配不唯一，请先处理重复账号。' : '找不到此窗口对应的账号。' };
    const account = found.account;
    try {
        const value = field === 'email' ? account.email : field === 'password' ? account.password : account.twoFactorCode ? totp(account.twoFactorCode.replaceAll(' ', '')) : '';
        if (!value) return { error: field === 'password' ? '该账号未填写密码。' : field === 'totp' ? '该账号未填写二步验证密钥。' : '该账号未填写邮箱。' };
        clipboard.writeText(value);
        return { ok: true };
    } catch { return { error: '二步验证密钥无效，无法生成验证码。' }; }
});
ipcMain.handle('browsers:set-preview', (event, patch) => {
    const dock = dockOf(event);
    if (!dock || !patch || typeof patch !== 'object') return null;
    return setPreviewPrefs(dock.key, patch);
});
ipcMain.handle('browsers:set-split', async (event, split) => {
    if (!owns(event) || !split || typeof split !== 'object') return null;
    const settings = readSettings();
    const groups = realGroups();
    if (typeof split.enabled === 'boolean') settings.split.enabled = split.enabled;
    if (Array.isArray(split.groups)) settings.split.groups = [...new Set<string>(split.groups.filter(group => typeof group === 'string' && groups.includes(group)))];
    writeSettings(settings);
    await syncGroupDocks(true);
    return settings.split;
});
ipcMain.handle('browsers:set-system-capture', (event, enabled) => {
    if (!owns(event) || typeof enabled !== 'boolean') return null;
    const settings = readSettings();
    settings.systemCapture = enabled;
    writeSettings(settings);
    return enabled;
});
ipcMain.handle('browsers:screen-permission', async event => {
    if (!owns(event)) return null;
    const status = await requestScreenCapturePermission();
    if (status !== 'granted') await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    return status;
});
ipcMain.handle('browsers:resize', (event, layout) => {
    const dock = dockOf(event);
    if (!dock || !layout || typeof layout.count !== 'number' || !Number.isFinite(layout.count)) return;
    const window = dock.window;
    const bounds = window.getBounds(); const area = screen.getDisplayMatching(bounds).workArea;
    const count = Math.max(0, Math.min(500, Math.floor(layout.count)));
    const previousOrientation = dock.orientation;
    dock.orientation = layout.orientation === 'vertical' ? 'vertical' : 'horizontal';
    const vertical = dock.orientation === 'vertical';
    // 画面模式：inline = 每个图标旁显示画面；hover = 只在悬停时弹出画面
    const mode = layout.preview?.mode === 'inline' || layout.preview?.mode === 'hover' ? layout.preview.mode : 'off';
    const pw = Math.max(120, Math.min(560, Number(layout.preview?.width) || 240));
    const ph = Math.round(pw * 0.625);
    let width: number, height: number;
    if (!vertical) {
        const tile = mode === 'inline' ? pw + 10 : layout.showCopyButtons ? 120 : 62;
        const maxWidth = mode === 'off' ? 540 : area.width - 24;
        // 画面模式下拖动柄、控制按钮和内边距约占 124px
        width = Math.min(area.width - 24, maxWidth, Math.max(layout.expanded ? 380 : 256, count * (tile + 6) + (mode === 'inline' ? 124 : 92)));
        const extra = (mode === 'inline' ? ph + 26 : mode === 'hover' ? ph + 44 : 0) + (layout.showCopyButtons ? 24 : 0);
        // 面板里新增了画面与分组设置，展开高度比原来（360）略高
        height = Math.min(area.height, (layout.expanded ? 440 : 146) + extra);
    } else {
        const tileHeight = mode === 'inline' ? Math.max(66, ph + 12) : layout.showCopyButtons ? 90 : 66;
        const extra = (mode === 'inline' ? pw + 12 : mode === 'hover' ? pw + 24 : 0) + (layout.showCopyButtons ? 58 : 0);
        const requestedRows = Math.max(1, Math.min(30, Math.floor(Number(layout.rowsPerColumn) || 6)));
        height = Math.min(area.height - 24, Math.max(320, (layout.wrapColumns ? Math.min(count, requestedRows) : count) * (tileHeight + 6) + 140, layout.expanded ? 420 : 0));
        if (layout.wrapColumns) {
            const rowsPerColumn = Math.max(1, Math.min(requestedRows, Math.floor((height - 180) / (tileHeight + 6))));
            const columns = Math.max(1, Math.ceil(count / rowsPerColumn));
            const columnWidth = mode === 'inline' ? pw + (layout.showCopyButtons ? 115 : 60) : layout.showCopyButtons ? 126 : 68;
            width = Math.min(area.width - 24, Math.min(columns, 3) * columnWidth + 24 + (layout.expanded ? 380 : 0) + (mode === 'hover' ? pw + 24 : 0));
        } else width = Math.min(area.width - 24, (layout.expanded ? 460 : 96) + extra);
    }
    // 竖向开启画面时保持右边缘不动（图标栏贴右侧），其余情况与原来一样居中伸缩
    const anchorX = vertical && layout.wrapColumns ? bounds.x : vertical && mode !== 'off' ? bounds.x + bounds.width - width : bounds.x + Math.round((bounds.width - width) / 2);
    const x = Math.max(area.x + 12, Math.min(anchorX, area.x + area.width - width - 12));
    const y = Math.max(area.y, Math.min(bounds.y + bounds.height - height, area.y + area.height - height));
    if (bounds.width !== width || bounds.height !== height || bounds.x !== x || bounds.y !== y) window.setBounds({ width, height, x, y });
    if (dock.orientation !== previousOrientation) savePlacement(dock);
});

ipcMain.handle('browsers:close-windows', async (event, ids) => {
    if (!owns(event) || !Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(id => typeof id === 'string' && /^\d+:\d+$/.test(id))) return { error: '请选择有效的浏览器窗口。' };
    const current = await refreshList();
    if (current.error) return { error: current.error };
    const allowed = new Set((current.windows || []).map(row => row.id));
    if (ids.some(id => !allowed.has(id))) return { error: '所选窗口中存在非 Hedra 窗口或已关闭窗口，本次关闭已取消。' };
    const selected = current.windows.filter(row => ids.includes(row.id));
    if (selected.some(row => row.ffGrouped)) return { error: 'Firefox 已合并显示，请先开启“分开展示容器”再单独关闭。' };
    const ffSelected = selected.filter(row => Boolean(row.ffAccountId));
    const chromeSelected = selected.filter(row => !row.ffAccountId);
    const ffRequested: string[] = [];
    if (ffSelected.length > 0) {
        await firefoxPoolManager.closeAccountTabs(ffSelected.map(row => row.ffAccountId));
        ffRequested.push(...ffSelected.map(row => row.id));
    }
    if (!chromeSelected.length) {
      if (ffRequested.length) {
        try { IPC.send('accountDataChange'); } catch {}
      }
      return { ok: true, requested: ffRequested, failed: [] };
    }
    const closedPids = new Set(await closeDedicatedHedraBrowsers([...new Set<number>(chromeSelected.map(row => row.pid))]));
    const requested = [...ffRequested, ...chromeSelected.filter(row => closedPids.has(row.pid)).map(row => row.id)];
    const remaining = chromeSelected.filter(row => !closedPids.has(row.pid)).map(row => row.id);
    if (!remaining.length) {
      if (requested.length) {
        try { IPC.send('accountDataChange'); } catch {}
      }
      return { ok: true, requested, failed: [] };
    }
    const result = await runBrowserWindowNative(['close', ...remaining]);
    if (requested.length || result.requested?.length) {
      try { IPC.send('accountDataChange'); } catch {}
    }
    return { ...result, requested: [...requested, ...(result.requested || [])] };
});

ipcMain.handle('browsers:restart-one', async (event, id) => {
    if (!owns(event) || typeof id !== 'string' || !/^\d+:\d+$/.test(id)) return { error: '窗口参数无效。' };
    const current = await refreshList();
    if (current.error) return { error: current.error };
    const row = (current.windows || []).find(item => item.id === id);
    if (!row) return { error: '窗口已关闭，请重新选择。' };
    if (row.ffAccountId) {
        const ok = await firefoxPoolManager.reloadAccountTab(row.ffAccountId);
        if (ok) {
            try { IPC.send('accountDataChange'); } catch {}
        }
        return ok ? { ok: true } : { error: '刷新 Firefox 容器标签失败。' };
    }
    const account = row.dedicatedProcess ? accountForRow(await db.Account.getAllAccounts(), row).account : undefined;
    const systemDir = !row.dedicatedProcess ? /^系统 Chrome · (.+)$/.exec(row.name || '')?.[1] : undefined;
    if (!account && !systemDir) return { error: '无法确认此窗口对应的账号，未执行重启。' };
    // 系统 Chrome 的多个窗口可能共用进程，无法仅凭调试端口确定对应窗口的标签页。
    if (!account) return { error: '系统 Chrome 暂时无法准确读取此窗口的网址，未执行重启。' };
    const url = await currentBrowserUrl(row.pid);
    if (!url) return { error: '无法读取当前网页地址，未执行重启。请确认浏览器调试连接可用后重试。' };
    try {
        const closedPids = await closeDedicatedHedraBrowsers([row.pid]);
        if (!closedPids.includes(row.pid)) return { error: '浏览器关闭失败，未重新打开。' };
        let closed = false;
        for (let attempt = 0; attempt < 30; attempt++) {
            if (!isPidAlive(row.pid)) { closed = true; break; }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (!closed) return { error: '浏览器尚未关闭，未重新打开，请稍后重试。' };
        const { taskManager } = await import('../modules/taskManager');
        const opened = await taskManager.openBrowsersByIds([account.id], { [account.id]: url });
        if (!opened?.[account.id]) return { error: '浏览器已关闭，但重新打开失败，请从账号列表手动打开。' };
        try { IPC.send('accountDataChange'); } catch {}
        return { ok: true };
    } catch (error: any) {
        return { error: `重启浏览器失败：${error?.message || String(error)}` };
    }
});

// ---------------- 浏览器画面 ----------------
ipcMain.handle('browsers:preview-frames', async (event, items) => {
    const dock = dockOf(event);
    if (!dock || !Array.isArray(items) || items.length > 200) return {};
    const current = await recentList(3000);
    // 只允许读取 Hedra 打开的浏览器画面
    const owned = new Map<number, Set<number>>();
    const ffRowByKey = new Map<string, any>();
    for (const row of current.windows || []) {
        if (row.ffAccountId) {
            ffRowByKey.set(row.id, row);
            continue;
        }
        if (!owned.has(row.pid)) owned.set(row.pid, new Set());
        if (row.windowId) owned.get(row.pid)!.add(row.windowId);
    }

    const ffOut: Record<string, PreviewResult> = {};
    const ffItems = items.filter(item => item && typeof item.key === 'string' && ffRowByKey.has(item.key));
    if (ffItems.length > 0) {
        await Promise.all(ffItems.map(async item => {
            const row = ffRowByKey.get(item.key);
            const known = Number(item.seq) || 0;
            const snap = await firefoxPoolManager.captureAccountTabForMini(row.ffAccountId, {
                width: Number(item.width) || 320,
                quality: Number(item.quality) || 58,
                fps: Number(item.fps) || 1.5,
            });
            if (!snap) {
                ffOut[item.key] = { state: 'connecting', seq: known };
                return;
            }
            ffOut[item.key] = {
                state: 'live',
                seq: snap.seq,
                url: snap.url,
                title: snap.title,
                frame: snap.seq !== known ? {
                    seq: snap.seq,
                    data: snap.data,
                    deviceWidth: snap.deviceWidth,
                    deviceHeight: snap.deviceHeight,
                    source: 'cdp',
                } : undefined,
            };
        }));
    }

    const valid: PreviewRequest[] = items.filter(item => item && typeof item.key === 'string' && item.key.length < 64 && !ffRowByKey.has(item.key) && Number.isInteger(item.pid) && owned.has(item.pid)).map(item => ({
        key: item.key,
        pid: item.pid,
        windowId: Number.isInteger(item.windowId) && owned.get(item.pid)!.has(item.windowId) ? item.windowId : undefined,
        width: Number(item.width), fps: Number(item.fps), quality: Number(item.quality), seq: Number(item.seq) || 0,
    }));
    const chromeOut = valid.length > 0 ? await pullPreviews(`${dock.contentsId}:dock`, valid, { systemCapture: readSettings().systemCapture }) : {};
    return { ...chromeOut, ...ffOut };
});
ipcMain.handle('browsers:open-viewer', async (event, id) => {
    if (!owns(event) || typeof id !== 'string' || !/^\d+:\d+$/.test(id)) return { error: '窗口参数无效。' };
    const { row } = await findRow(id);
    if (!row) return { error: '这个窗口已关闭，请刷新列表。' };
    const accounts = await cachedAccounts().catch(() => []);
    openPreviewViewer(row, describeRow(accounts, row).email);
    return { ok: true };
});

// ---------------- 大预览（在画面里直接操作） ----------------
const viewers = new Map<number, { window: BrowserWindow; pid: number; rowId: string; label: string; contentsId: number }>();
function openPreviewViewer(row: any, email?: string) {
    const existing = viewers.get(row.pid);
    if (existing && !existing.window.isDestroyed()) { existing.window.show(); existing.window.focus(); return; }
    const label = email || row.name || '浏览器';
    const cursor = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = Math.min(1180, cursor.width - 80), height = Math.min(800, cursor.height - 80);
    const window = new BrowserWindow({
        width, height, x: cursor.x + Math.round((cursor.width - width) / 2), y: cursor.y + Math.round((cursor.height - height) / 2),
        minWidth: 480, minHeight: 320, title: `画面操作 · ${label}`, show: false, backgroundColor: '#111722',
        webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(app.getAppPath(), 'packages/preload/dist/index.cjs'), sandbox: false }
    });
    const entry = { window, pid: row.pid, rowId: row.id, label, contentsId: window.webContents.id };
    viewers.set(row.pid, entry);
    loadRenderer(window, { browsers: '1', viewer: String(row.pid) });
    window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show(); });
    window.on('closed', () => {
        releasePreviewRequester(`${entry.contentsId}:viewer`);
        if (viewers.get(row.pid) === entry) viewers.delete(row.pid);
    });
}
const viewerOf = (event: Electron.IpcMainInvokeEvent) => {
    for (const viewer of viewers.values()) if (!viewer.window.isDestroyed() && viewer.window.webContents === event.sender) return viewer;
    return undefined;
};
ipcMain.handle('browsers:viewer-info', event => {
    const viewer = viewerOf(event);
    return viewer ? { pid: viewer.pid, label: viewer.label } : null;
});
ipcMain.handle('browsers:viewer-frame', async (event, request) => {
    const viewer = viewerOf(event);
    if (!viewer || !request) return null;
    const current = await recentList(3000);
    if (!(current.windows || []).some(row => row.pid === viewer.pid)) return { state: 'closed', seq: 0 };
    const result = await pullPreviews(`${viewer.contentsId}:viewer`, [{ key: 'viewer', pid: viewer.pid, width: Number(request.width) || 1200, fps: 15, quality: 70, seq: Number(request.seq) || 0 }], { systemCapture: false, interactive: true });
    return result.viewer;
});
const MOUSE_ACTIONS = ['mousePressed', 'mouseReleased', 'mouseMoved'];
const KEY_ACTIONS = ['keyDown', 'rawKeyDown', 'keyUp'];
const EDIT_COMMANDS = ['selectAll', 'copy', 'cut', 'undo', 'redo'];
function sanitizeInput(input: any): PreviewInput | null {
    if (!input || typeof input !== 'object') return null;
    const num = (value: any) => typeof value === 'number' && Number.isFinite(value);
    const modifiers = num(input.modifiers) ? input.modifiers & 15 : 0;
    switch (input.type) {
        case 'mouse':
            if (!MOUSE_ACTIONS.includes(input.action) || !num(input.x) || !num(input.y)) return null;
            return { type: 'mouse', action: input.action, x: input.x, y: input.y, button: ['left', 'right', 'middle', 'none'].includes(input.button) ? input.button : 'none', clickCount: num(input.clickCount) ? Math.max(0, Math.min(3, input.clickCount)) : 0, modifiers };
        case 'wheel':
            if (!num(input.x) || !num(input.y) || !num(input.deltaX) || !num(input.deltaY)) return null;
            return { type: 'wheel', x: input.x, y: input.y, deltaX: Math.max(-5000, Math.min(5000, input.deltaX)), deltaY: Math.max(-5000, Math.min(5000, input.deltaY)), modifiers };
        case 'key':
            if (!KEY_ACTIONS.includes(input.action) || typeof input.key !== 'string' || input.key.length > 32 || typeof input.code !== 'string' || input.code.length > 32 || !num(input.keyCode)) return null;
            return {
                type: 'key', action: input.action, key: input.key, code: input.code, keyCode: input.keyCode, modifiers,
                text: typeof input.text === 'string' && input.text.length <= 4 ? input.text : undefined,
                commands: Array.isArray(input.commands) ? input.commands.filter(command => EDIT_COMMANDS.includes(command)) : undefined
            };
        case 'text':
            if (typeof input.text !== 'string' || !input.text || input.text.length > 20000) return null;
            return { type: 'text', text: input.text };
        case 'nav':
            return ['back', 'forward', 'reload'].includes(input.action) ? { type: 'nav', action: input.action } : null;
    }
    return null;
}
ipcMain.handle('browsers:viewer-input', async (event, input) => {
    const viewer = viewerOf(event);
    const safe = sanitizeInput(input);
    if (!viewer || !safe) return { error: '操作参数无效。' };
    try { await sendPreviewInput(viewer.pid, safe); return { ok: true }; } catch (error: any) { return { error: error?.message || String(error) }; }
});
ipcMain.handle('browsers:viewer-paste', event => viewerOf(event) ? clipboard.readText().slice(0, 20000) : '');
ipcMain.handle('browsers:viewer-activate', async event => {
    const viewer = viewerOf(event);
    if (!viewer) return { error: '窗口参数无效。' };
    const current = await refreshList();
    const row = (current.windows || []).find(item => item.pid === viewer.pid);
    if (!row) return { error: '这个浏览器已关闭。' };
    return activateRow(row.id);
});
ipcMain.handle('browsers:viewer-skip-flow', async (event, markAbnormal = true) => {
    const viewer = viewerOf(event);
    if (!viewer) return { error: '窗口参数无效。' };
    const { flowPoolManager } = await import('../flowPool/manager');
    const res = await flowPoolManager.skipAndMarkAccount(
        { pid: viewer.pid, email: viewer.label?.includes('@') ? viewer.label : undefined },
        { markAbnormal: Boolean(markAbnormal), uncheckFromPool: Boolean(markAbnormal), reason: markAbnormal ? '从大预览窗标记异常并跳过' : '从大预览窗手动跳过换号' },
    );
    if (res.ok && !viewer.window.isDestroyed()) viewer.window.close();
    return res;
});
ipcMain.handle('browsers:skip-flow', async (event, payload: { rowId?: string; pid?: number; email?: string; markAbnormal?: boolean }) => {
    if (!owns(event) || !payload || typeof payload !== 'object') return { error: '窗口参数无效。' };
    let pid = payload.pid;
    let email = payload.email;
    let accountId: number | undefined;
    if (typeof payload.rowId === 'string') {
        const { row } = await findRow(payload.rowId, 3000);
        if (row) {
            if (!pid) pid = row.pid;
            if (row.dedicatedProcess) {
                const found = accountForRow(await cachedAccounts().catch(() => []), row);
                if (found.account) {
                    accountId = found.account.id;
                    email = found.account.email;
                }
            }
        }
    }
    const markAbn = payload.markAbnormal !== false;
    const { flowPoolManager } = await import('../flowPool/manager');
    return flowPoolManager.skipAndMarkAccount(
        { accountId, pid, email },
        { markAbnormal: markAbn, uncheckFromPool: markAbn, reason: markAbn ? '从浏览器悬浮工具标记异常并跳过' : '从浏览器悬浮工具手动跳过换号' },
    );
});

// 原生右键菜单不需要展开悬浮栏，横竖布局均可直接操作。
ipcMain.handle('browsers:context-menu', async (event, state) => {
    const dock = dockOf(event);
    if (!dock || !state) return null;
    const groups = realGroups();
    let currentGroups: string[] = [];
    let accountFound = false;
    let ambiguous = false;
    let duplicateEmails: string[] = [];
    let rowExists = false;
    let rowData: any;
    if (typeof state.rowId === 'string') {
        const { row } = await findRow(state.rowId, 3000);
        rowExists = Boolean(row);
        rowData = row;
        if (row?.dedicatedProcess) {
            const found = accountForRow(await cachedAccounts().catch(() => []), row);
            ambiguous = found.ambiguous;
            duplicateEmails = found.matches.map(account => account.email);
            if (found.account) { accountFound = true; currentGroups = getAccountMeta([found.account.id])[found.account.id].tags.filter(tag => groups.includes(tag)); }
        } else if (row) {
            const match = /^系统 Chrome · (.+)$/.exec(row.name);
            if (match) { accountFound = true; currentGroups = ((lowDb.get(`accountMeta.sys:${match[1]}`).value() as any)?.tags || []).filter(tag => groups.includes(tag)); }
        }
    }
    const rowId = rowExists ? state.rowId : undefined;
    const header = !state.rowId ? '请右键账号图标查看分组'
        : !rowExists ? '该窗口已关闭或暂未识别（稍等几秒再试）'
            : ambiguous ? `重复账号 ${duplicateEmails.length} 条：${duplicateEmails.join('、')}，请到主界面「重复账号」处理`
                : !accountFound ? '账号列表里找不到此窗口对应的账号（可能已删除或改过邮箱）'
                    : `当前分组：${currentGroups.join('、') || '未分组'}`;
    if (!dock.alive()) return null;
    const recent = lowDb.get('miniRecentGroups').value();
    const quickGroups = [...new Set<string>([...(Array.isArray(recent) ? recent.filter(group => groups.includes(group)) : []), ...groups])].slice(0, 5);
    const preview = previewPrefs(dock.key);
    const settings = readSettings();
    return new Promise(resolve => {
        const action = (name: string, group?: string) => () => resolve({ action: name, group, addGroup: settings.addGroup });
        // 画面 / 拆分设置直接在主进程保存，再通知悬浮栏重新读取
        const applyPreview = (patch: Partial<PreviewPrefs>) => () => { setPreviewPrefs(dock.key, patch); resolve({ action: 'reload-layout' }); };
        const applySplit = (patch: Partial<MiniSettings['split']>) => () => {
            const next = readSettings();
            next.split = { ...next.split, ...patch };
            writeSettings(next);
            void syncGroupDocks(true);
            resolve({ action: 'reload-layout' });
        };
        const groupItems = (name: string) => groups.length ? groups.map(group => ({ label: group, type: 'checkbox' as const, checked: currentGroups.includes(group), click: action(name, group) })) : [{ label: '请先在主界面添加分组', enabled: false }];
        const sizes: Array<[string, number]> = [['小', 160], ['中', 240], ['大', 320], ['特大', 420]];
        const qualities: Array<[string, PreviewQuality]> = [['省流（约 1 帧/秒）', 'low'], ['标准（清晰，约 4 帧/秒）', 'std'], ['高清（约 8 帧/秒）', 'high']];
        const menu = Menu.buildFromTemplate([
            { label: header, enabled: false },
            ...(rowId ? [
                { label: '🚫 标记异常并跳过（剔除勾选 · 重跑不再用此号）', enabled: Boolean(rowId), click: action('skip-abnormal') },
                { label: '⏭ 仅跳过此账号（关闭浏览器 · 换下一个号）', enabled: Boolean(rowId), click: action('skip-only') },
                { type: 'separator' as const },
            ] : []),
            // 忙碌状态在点击时由悬浮栏判断，避免菜单按右键瞬间的旧状态整体变灰。
            { label: '添加分组（保留原分组）', type: 'checkbox', checked: settings.addGroup, click: () => { const next = readSettings(); next.addGroup = !next.addGroup; writeSettings(next); resolve(null); } },
            ...quickGroups.map(group => ({ label: `${settings.addGroup ? '添加到' : '移到'}「${group}」`, enabled: rowId ? accountFound : state.selectedCount > 0, click: action(rowId ? 'group-one' : 'group', group) })),
            ...(quickGroups.length ? [{ type: 'separator' as const }] : []),
            { label: `分组（当前账号，${settings.addGroup ? '添加到新组' : '移动到新组'}）`, enabled: Boolean(rowId) && accountFound, submenu: groupItems('group-one') },
            { label: '在大预览中操作…', enabled: Boolean(rowId), click: () => { if (rowData) openPreviewViewer(rowData); resolve(null); } },
            { label: state.checked ? '取消选择当前窗口' : '选择当前窗口', enabled: Boolean(rowId), click: action('select-one') },
            { label: state.marked ? '取消完成标记' : '标记完成', enabled: Boolean(rowId), click: action('mark') },
            { label: '重启当前账号（关闭后重新打开）', enabled: Boolean(rowId) && accountFound, click: action('restart-one') },
            { label: '关闭此窗口', enabled: Boolean(rowId), click: action('close-one') },
            { label: '关闭已完成', enabled: state.completedCount > 0, click: action('close-completed') },
            { label: '关闭所选', enabled: state.selectedCount > 0, click: action('close-selected') },
            { type: 'separator' },
            { label: '全选', click: action('select-all') },
            { label: '清空选择', click: action('clear-selection') },
            { label: '清空完成标记', click: action('clear-marks') },
            { label: `分组（所选账号，${settings.addGroup ? '添加到新组' : '移动到新组'}）`, enabled: state.selectedCount > 0, submenu: groupItems('group') },
            { type: 'separator' },
            { label: '显示浏览器画面', type: 'checkbox', checked: preview.enabled, click: applyPreview({ enabled: !preview.enabled }) },
            { label: '显示账号信息快捷复制按钮', type: 'checkbox', checked: settings.showCopyButtons, click: () => { const next = readSettings(); next.showCopyButtons = !next.showCopyButtons; writeSettings(next); resolve({ action: 'reload-layout' }); } },
            { label: '竖向放不下时自动向右换列', type: 'checkbox', checked: settings.wrapColumns, click: () => { const next = readSettings(); next.wrapColumns = !next.wrapColumns; writeSettings(next); resolve({ action: 'reload-layout' }); } },
            { label: '画面大小', submenu: sizes.map(([label, width]) => ({ label: `${label}（${width}px）`, type: 'radio' as const, checked: preview.width === width, click: applyPreview({ width, enabled: true }) })) },
            { label: '清晰度', submenu: qualities.map(([label, quality]) => ({ label, type: 'radio' as const, checked: preview.quality === quality, click: applyPreview({ quality, enabled: true }) })) },
            { label: '仅悬停时显示画面', type: 'checkbox', checked: preview.hoverOnly, click: applyPreview({ hoverOnly: !preview.hoverOnly }) },
            {
                label: '按分组拆分 mini', submenu: [
                    { label: '启用按分组拆分', type: 'checkbox', checked: settings.split.enabled, click: applySplit({ enabled: !settings.split.enabled }) },
                    { type: 'separator' },
                    ...(groups.length ? groups.map(group => ({ label: group, type: 'checkbox' as const, checked: settings.split.groups.includes(group), click: applySplit({ enabled: true, groups: settings.split.groups.includes(group) ? settings.split.groups.filter(item => item !== group) : [...settings.split.groups, group] }) })) : [{ label: '请先在主界面添加分组', enabled: false }]),
                    { type: 'separator' },
                    { label: '在面板中设置…', click: action('open-settings') },
                ]
            },
            { type: 'separator' },
            { label: '横向显示', type: 'radio', checked: dock.orientation === 'horizontal', click: action('horizontal') },
            { label: '竖向显示', type: 'radio', checked: dock.orientation === 'vertical', click: action('vertical') },
            {
                label: '打开浏览器时自动弹出 Mini 窗',
                type: 'checkbox',
                checked: settings.autoOpen,
                click: () => {
                    const next = readSettings();
                    next.autoOpen = !next.autoOpen;
                    writeSettings(next);
                    broadcastSwitcherState();
                    resolve({ action: 'reload-layout' });
                },
            },
            { type: 'separator' },
            { label: dock.group ? '✕ 隐藏此分组 Mini 窗' : '✕ 关闭 Mini 悬浮窗', click: action('close-dock') },
        ]);
        menu.popup({ window: dock.window, callback: () => resolve(null) });
    });
});

ipcMain.handle('browsers:add-group', async (event, ids, group, addGroup = false) => {
    if (!owns(event) || !Array.isArray(ids) || !ids.length || ids.length > 500 || typeof group !== 'string') return { error: '请选择窗口和分组。' };
    const groups = realGroups();
    if (!groups.includes(group)) return { error: '该分组已不存在，请重新选择。' };
    const current = await refreshList();
    if (current.error) return { error: current.error };
    const rows = ids.map(id => (current.windows || []).find(row => row.id === id));
    if (rows.some(row => !row)) return { error: '所选窗口已关闭，请重新选择。' };
    const accounts = await db.Account.getAllAccounts();
    accountsCache = undefined;
    // 先确认全部窗口的账号归属，再追加分组。
    const targets = rows.map((row): { id: number } | { systemDir: string } | null => {
        if (row.dedicatedProcess) {
            const { account } = accountForRow(accounts, row);
            return account ? { id: account.id } : null;
        }
        const match = /^系统 Chrome · (.+)$/.exec(row.name);
        return match ? { systemDir: match[1] } : null;
    });
    if (targets.some(target => !target)) return { error: '无法确认部分窗口的账号，未修改分组。' };
    const keys = new Set<string>();
    for (const target of targets) {
        if (!target) continue;
        if ('id' in target) {
            if (keys.has(String(target.id))) continue;
            keys.add(String(target.id));
            const meta = getAccountMeta([target.id])[target.id];
            setAccountMeta(target.id, { tags: [...new Set([...(addGroup === true ? meta.tags : meta.tags.filter(tag => !groups.includes(tag))), group])] });
            IPC.send('accountMetaChange', target.id);
        } else {
            const key = `sys:${target.systemDir}`;
            if (keys.has(key)) continue;
            keys.add(key);
            const meta = lowDb.get(`accountMeta.${key}`).value() as any || { tags: [], note: '' };
            lowDb.set(`accountMeta.${key}`, { ...meta, tags: [...new Set([...(addGroup === true ? (meta.tags || []) : (meta.tags || []).filter(tag => !groups.includes(tag))), group])] }).write();
        }
    }
    const recent = lowDb.get('miniRecentGroups').value();
    lowDb.set('miniRecentGroups', [group, ...(Array.isArray(recent) ? recent.filter(item => item !== group && groups.includes(item)) : [])].slice(0, 5)).write();
    IPC.send('accountDataChange');
    // 分组变化后立即刷新分组 mini（窗口会移动到对应分组的 mini）
    void syncGroupDocks(true);
    return { ok: true, count: keys.size };
});

export function refreshBrowserSwitcherDocks(): void {
    void syncGroupDocks(true);
}
