/**
 * 系统浏览器书签读取服务
 * 支持: Chrome / Edge / Brave / Vivaldi / Opera / Arc / Safari / Firefox
 * 
 * macOS 书签文件路径:
 *  - Chromium 系: ~/Library/Application Support/<vendor>/<browser>/<profile>/Bookmarks  (JSON)
 *  - Firefox:     ~/Library/Application Support/Firefox/Profiles/<xxx>/places.sqlite    (SQLite)
 *  - Safari:      ~/Library/Safari/Bookmarks.plist    (binary plist → 用 plutil 转 XML)
 *  - Arc:         ~/Library/Application Support/Arc/StorableSidebar.json  (自定义 JSON)
 */

import { existsSync, readFileSync, readdirSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir, platform } from 'node:os';
import { arch as procArch, platform as procPlatform } from 'node:process';
import { execFileSync, execSync } from 'node:child_process';
import Database from 'better-sqlite3';

function findBetterSqliteBinding(): string | undefined {
    try {
        const betterSqlite3Dir = dirname(require.resolve('better-sqlite3/package.json'));
        const abiVersion = process.versions.modules;
        const bindingPath = join(betterSqlite3Dir, 'bin', `${procPlatform}-${procArch}-${abiVersion}`, 'better-sqlite3.node');
        if (existsSync(bindingPath)) return bindingPath;
    } catch {}
    return undefined;
}
const BETTER_SQLITE_BINDING = findBetterSqliteBinding();

// ─── Types ───

export interface SystemBookmarkEntry {
    name: string;
    url: string;
    folder: string;       // 原始文件夹路径，例如 "书签栏/工作"
    dateAdded?: number;    // 毫秒时间戳
}

export interface BrowserBookmarkSource {
    browser: string;       // 例如 "Chrome", "Safari"
    profile?: string;      // 例如 "Profile 5", "Default"
    profileName?: string;  // 用户名（如有）
    accountEmail?: string; // 登录的 Google 账号邮箱
    accountAvatar?: string; // Google 头像 URL
    bookmarkCount: number;
    bookmarks: SystemBookmarkEntry[];
}

// ─── Chromium 系列浏览器路径配置 ───

interface ChromiumBrowserConfig {
    name: string;
    /** ~/Library/Application Support 下的子路径 */
    macPath: string;
    /** Windows 候选 User Data 目录（支持 LOCALAPPDATA / APPDATA） */
    winPaths: () => string[];
}

const winLocal = () => process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const winRoaming = () => process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');

const CHROMIUM_BROWSERS: ChromiumBrowserConfig[] = [
    { name: 'Chrome', macPath: 'Google/Chrome', winPaths: () => [join(winLocal(), 'Google', 'Chrome', 'User Data')] },
    { name: 'Chrome Canary', macPath: 'Google/Chrome Canary', winPaths: () => [join(winLocal(), 'Google', 'Chrome SxS', 'User Data')] },
    { name: 'Edge', macPath: 'Microsoft Edge', winPaths: () => [join(winLocal(), 'Microsoft', 'Edge', 'User Data')] },
    { name: 'Brave', macPath: 'BraveSoftware/Brave-Browser', winPaths: () => [join(winLocal(), 'BraveSoftware', 'Brave-Browser', 'User Data')] },
    { name: 'Vivaldi', macPath: 'Vivaldi', winPaths: () => [join(winLocal(), 'Vivaldi', 'User Data')] },
    { name: 'Opera', macPath: 'com.operasoftware.Opera', winPaths: () => [join(winRoaming(), 'Opera Software', 'Opera Stable')] },
    { name: 'Opera GX', macPath: 'com.operasoftware.OperaGX', winPaths: () => [join(winRoaming(), 'Opera Software', 'Opera GX Stable')] },
    { name: 'Yandex', macPath: 'Yandex/YandexBrowser', winPaths: () => [join(winLocal(), 'Yandex', 'YandexBrowser', 'User Data')] },
];

function resolveChromiumBrowserDirs(config: ChromiumBrowserConfig): string[] {
    if (platform() === 'win32') {
        return config.winPaths().filter((d) => d && existsSync(d));
    }
    if (platform() === 'darwin') {
        const d = join(homedir(), 'Library', 'Application Support', config.macPath);
        return existsSync(d) ? [d] : [];
    }
    return [];
}

function resolveFirefoxProfilesDir(): string | null {
    if (platform() === 'win32') {
        const d = join(winRoaming(), 'Mozilla', 'Firefox', 'Profiles');
        return existsSync(d) ? d : null;
    }
    if (platform() === 'darwin') {
        const d = join(homedir(), 'Library', 'Application Support', 'Firefox', 'Profiles');
        return existsSync(d) ? d : null;
    }
    const linuxDir = join(homedir(), '.mozilla', 'firefox');
    return existsSync(linuxDir) ? linuxDir : null;
}

function resolveArcSidebarPath(): string | null {
    if (platform() === 'darwin') {
        const p = join(homedir(), 'Library', 'Application Support', 'Arc', 'StorableSidebar.json');
        return existsSync(p) ? p : null;
    }
    if (platform() === 'win32') {
        const pkgsDir = join(winLocal(), 'Packages');
        if (existsSync(pkgsDir)) {
            try {
                const arcPkg = readdirSync(pkgsDir).find((n) => n.startsWith('TheBrowserCompany.Arc_'));
                if (arcPkg) {
                    const p = join(pkgsDir, arcPkg, 'LocalCache', 'Local', 'Arc', 'StorableSidebar.json');
                    if (existsSync(p)) return p;
                }
            } catch {}
        }
        const direct = join(winLocal(), 'Arc', 'StorableSidebar.json');
        if (existsSync(direct)) return direct;
    }
    return null;
}

// ─── Chrome JSON 时间戳 → 毫秒 ───

function chromeTimeToMs(chromeDate: string | number): number {
    try {
        const CHROME_EPOCH_OFFSET = 11644473600000n; // ms
        const n = BigInt(String(chromeDate));
        return Number(n / 1000n - CHROME_EPOCH_OFFSET);
    } catch {
        return 0;
    }
}

// ─── Chromium JSON 解析 ───

function parseChromiumBookmarks(filePath: string): SystemBookmarkEntry[] {
    const raw = readFileSync(filePath, 'utf-8');
    const data = JSON.parse(raw);
    const entries: SystemBookmarkEntry[] = [];

    function walk(node: any, folderPath: string) {
        if (!node) return;
        if (node.type === 'url' && node.url) {
            entries.push({
                name: (node.name || '').trim() || node.url,
                url: node.url,
                folder: folderPath,
                dateAdded: node.date_added ? chromeTimeToMs(node.date_added) : undefined,
            });
        } else if (node.type === 'folder' && node.children) {
            const nextPath = folderPath ? `${folderPath}/${node.name}` : node.name;
            for (const child of node.children) {
                walk(child, nextPath);
            }
        }
    }

    if (data?.roots) {
        if (data.roots.bookmark_bar) walk(data.roots.bookmark_bar, '书签栏');
        if (data.roots.other) walk(data.roots.other, '其他书签');
        if (data.roots.synced) walk(data.roots.synced, '移动设备');
    }
    return entries;
}

/** 读取 Chromium 系浏览器的 profile 名称和账户信息 */
function getChromiumProfileInfo(profileDir: string): {
    profileName?: string;
    accountEmail?: string;
    accountAvatar?: string;
} {
    try {
        const prefsPath = join(profileDir, 'Preferences');
        if (!existsSync(prefsPath)) return {};
        const prefs = JSON.parse(readFileSync(prefsPath, 'utf-8'));
        const profileName = prefs?.profile?.name || prefs?.account_info?.[0]?.full_name || undefined;
        const accountEmail = prefs?.account_info?.[0]?.email || undefined;
        const accountAvatar = prefs?.account_info?.[0]?.picture_url || undefined;
        return { profileName, accountEmail, accountAvatar };
    } catch {
        return {};
    }
}

/** 扫描一个 Chromium 浏览器的所有 profile */
function scanChromiumBrowser(config: ChromiumBrowserConfig): BrowserBookmarkSource[] {
    const browserDirs = resolveChromiumBrowserDirs(config);
    if (browserDirs.length === 0) return [];

    const results: BrowserBookmarkSource[] = [];

    for (const browserDir of browserDirs) {
        // Opera Stable / Opera GX 在 Windows 上 Bookmarks 直接位于根目录下
        const directBookmarks = join(browserDir, 'Bookmarks');
        const entries = readdirSync(browserDir, { withFileTypes: true });
        const profileDirs = entries
            .filter((e) => e.isDirectory() && (e.name === 'Default' || /^Profile\s+\d+$/i.test(e.name)))
            .map((e) => e.name);

        if (profileDirs.length === 0 && existsSync(directBookmarks)) {
            try {
                const bookmarks = parseChromiumBookmarks(directBookmarks);
                if (bookmarks.length > 0) {
                    const info = getChromiumProfileInfo(browserDir);
                    results.push({
                        browser: config.name,
                        profile: 'Default',
                        profileName: info.profileName,
                        accountEmail: info.accountEmail,
                        accountAvatar: info.accountAvatar,
                        bookmarkCount: bookmarks.length,
                        bookmarks,
                    });
                }
            } catch (err: any) {
                console.warn(`[SystemBookmarks] Failed to parse ${config.name}:`, err.message);
            }
            continue;
        }

        for (const profDirName of profileDirs) {
            const profDir = join(browserDir, profDirName);
            const bookmarksFile = join(profDir, 'Bookmarks');
            if (!existsSync(bookmarksFile)) continue;

            try {
                const bookmarks = parseChromiumBookmarks(bookmarksFile);
                if (bookmarks.length === 0) continue;

                const info = getChromiumProfileInfo(profDir);
                results.push({
                    browser: config.name,
                    profile: profDirName,
                    profileName: info.profileName,
                    accountEmail: info.accountEmail,
                    accountAvatar: info.accountAvatar,
                    bookmarkCount: bookmarks.length,
                    bookmarks,
                });
            } catch (err: any) {
                console.warn(`[SystemBookmarks] Failed to parse ${config.name}/${profDirName}:`, err.message);
            }
        }
    }

    return results;
}

// ─── Safari ───

function scanSafari(): BrowserBookmarkSource[] {
    if (platform() !== 'darwin') return [];
    const plistPath = join(homedir(), 'Library', 'Safari', 'Bookmarks.plist');
    if (!existsSync(plistPath)) return [];

    try {
        // 使用 plutil 将 binary plist 转为 XML
        const tempXml = join(tmpdir(), `safari_bookmarks_${Date.now()}.xml`);
        execSync(`plutil -convert xml1 -o "${tempXml}" "${plistPath}"`, { timeout: 10000 });

        const xml = readFileSync(tempXml, 'utf-8');
        try { unlinkSync(tempXml); } catch { }

        const entries = parseSafariXml(xml);
        if (entries.length === 0) return [];

        return [{
            browser: 'Safari',
            bookmarkCount: entries.length,
            bookmarks: entries,
        }];
    } catch (err: any) {
        console.warn(`[SystemBookmarks] Failed to read Safari bookmarks:`, err.message);
        return [];
    }
}

/** 简易Safari plist XML解析器 */
function parseSafariXml(xml: string): SystemBookmarkEntry[] {
    const entries: SystemBookmarkEntry[] = [];

    // Safari plist 结构：Children 数组中递归嵌套
    // 用正则按 dict 块抽取 URLString 和 URIDictionary.title
    const dictBlockRe = /<dict>([\s\S]*?)<\/dict>/g;
    let match: RegExpExecArray | null;

    // 更直接的方法：找所有 URLString + 上下文中的 title
    const urlRe = /<key>URLString<\/key>\s*<string>([^<]*)<\/string>/g;
    const titleRe = /<key>title<\/key>\s*<string>([^<]*)<\/string>/g;

    const urls: string[] = [];
    const titles: string[] = [];

    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(xml))) urls.push(m[1]);

    // 提取所有 URIDictionary 下的 title
    const uriDictRe = /<key>URIDictionary<\/key>\s*<dict>\s*<key>title<\/key>\s*<string>([^<]*)<\/string>/g;
    while ((m = uriDictRe.exec(xml))) titles.push(m[1]);

    for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        if (!url || url.startsWith('javascript:')) continue;
        entries.push({
            name: titles[i] || url,
            url,
            folder: 'Safari',
        });
    }

    return entries;
}

// ─── Firefox ───

function scanFirefox(): BrowserBookmarkSource[] {
    const firefoxDir = resolveFirefoxProfilesDir();
    if (!firefoxDir || !existsSync(firefoxDir)) return [];

    const results: BrowserBookmarkSource[] = [];

    try {
        const profiles = readdirSync(firefoxDir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);

        for (const profName of profiles) {
            const placesDb = join(firefoxDir, profName, 'places.sqlite');
            if (!existsSync(placesDb)) continue;

            try {
                const entries = readFirefoxPlaces(placesDb, profName);
                if (entries.length === 0) continue;
                results.push({
                    browser: 'Firefox',
                    profile: profName,
                    bookmarkCount: entries.length,
                    bookmarks: entries,
                });
            } catch (err: any) {
                console.warn(`[SystemBookmarks] Firefox profile ${profName} error:`, err.message);
            }
        }
    } catch { }

    return results;
}

function readFirefoxPlaces(dbPath: string, profileName: string): SystemBookmarkEntry[] {
    // Firefox 锁定数据库，需要复制
    const tempDir = join(tmpdir(), 'hedra-firefox-bm');
    mkdirSync(tempDir, { recursive: true });
    const safeProf = profileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const tempDb = join(tempDir, `places_${safeProf}_${Date.now()}.sqlite`);
    const cleanup = () => {
        for (const f of [tempDb, `${tempDb}-wal`, `${tempDb}-shm`]) {
            try { if (existsSync(f)) unlinkSync(f); } catch { }
        }
    };

    try {
        copyFileSync(dbPath, tempDb);
        for (const suffix of ['-wal', '-shm']) {
            const srcSidecar = `${dbPath}${suffix}`;
            if (existsSync(srcSidecar)) {
                try { copyFileSync(srcSidecar, `${tempDb}${suffix}`); } catch { }
            }
        }

        const sql = `
      SELECT b.title, p.url, b.dateAdded,
             (SELECT GROUP_CONCAT(pp.title, '/')
              FROM moz_bookmarks AS bb
              JOIN moz_bookmarks AS pp ON bb.parent = pp.id
              WHERE bb.id = b.id) as folderPath
      FROM moz_bookmarks b
      JOIN moz_places p ON b.fk = p.id
      WHERE b.type = 1 AND p.url NOT LIKE 'place:%'
      ORDER BY b.dateAdded DESC;
    `;

        // macOS 优先使用系统自带 sqlite3 CLI；Windows 通常无 sqlite3 CLI，自动回退 better-sqlite3 原生驱动
        let rows: any[] = [];
        let cliLoaded = false;
        if (platform() !== 'win32') {
            const sqliteBin = platform() === 'darwin' && existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';
            try {
                const out = execFileSync(sqliteBin, ['-readonly', '-json', tempDb, sql], {
                    encoding: 'utf-8',
                    timeout: 10_000,
                    maxBuffer: 20 * 1024 * 1024,
                }).trim();
                rows = out ? JSON.parse(out) : [];
                cliLoaded = true;
            } catch (cliErr: any) {
                console.warn(`[SystemBookmarks] sqlite3 CLI 读取 Firefox 书签失败 (${profileName})，尝试 better-sqlite3:`, cliErr?.message || cliErr);
            }
        }
        if (!cliLoaded) {
            let dbConn: InstanceType<typeof Database> | null = null;
            try {
                const opts: any = { readonly: true, fileMustExist: true };
                if (BETTER_SQLITE_BINDING) opts.nativeBinding = BETTER_SQLITE_BINDING;
                dbConn = new Database(tempDb, opts);
                rows = dbConn.prepare(sql).all();
            } catch (dbErr: any) {
                console.warn(`[SystemBookmarks] better-sqlite3 读取 Firefox 书签失败 (${profileName}):`, dbErr?.message || dbErr);
                cleanup();
                return [];
            } finally {
                try { dbConn?.close(); } catch {}
            }
        }

        cleanup();

        return (Array.isArray(rows) ? rows : []).map((r: any) => ({
            name: String(r.title || '').trim() || String(r.url || ''),
            url: String(r.url || ''),
            folder: String(r.folderPath || 'Firefox'),
            dateAdded: r.dateAdded ? Math.floor(Number(r.dateAdded) / 1000) : undefined, // Firefox 用微秒
        })).filter((r) => Boolean(r.url));
    } catch (err: any) {
        cleanup();
        throw err;
    }
}

// ─── Arc ───

function scanArc(): BrowserBookmarkSource[] {
    const arcPath = resolveArcSidebarPath();
    if (!arcPath || !existsSync(arcPath)) return [];

    try {
        const raw = readFileSync(arcPath, 'utf-8');
        const data = JSON.parse(raw);
        const entries: SystemBookmarkEntry[] = [];

        // Arc 的 StorableSidebar 结构比较特殊
        function walkArc(items: any[], folder: string) {
            if (!Array.isArray(items)) return;
            for (const item of items) {
                if (item.data?.tab?.savedURL || item.data?.tab?.url) {
                    const url = item.data.tab.savedURL || item.data.tab.url;
                    const title = item.data?.tab?.savedTitle || item.title || url;
                    entries.push({ name: title, url, folder });
                }
                if (item.childrenIds && item.data?.list?.title) {
                    // Arc 使用 ID 引用子节点，简化处理
                }
            }
        }

        // Arc sidebarItems
        if (data.sidebarItems) {
            walkArc(data.sidebarItems, 'Arc');
        }
        // 也检查 containers → items
        if (data.sidebar?.containers) {
            for (const container of data.sidebar.containers) {
                if (container.items) {
                    walkArc(container.items, `Arc/${container.title || 'Tab'}`);
                }
            }
        }

        if (entries.length === 0) return [];
        return [{
            browser: 'Arc',
            bookmarkCount: entries.length,
            bookmarks: entries,
        }];
    } catch (err: any) {
        console.warn('[SystemBookmarks] Arc reading error:', err.message);
        return [];
    }
}

// ─── Main Export ───

/**
 * 扫描系统上所有已安装浏览器的书签
 * 返回按浏览器/profile 分组的结果
 */
export function scanAllBrowserBookmarks(): BrowserBookmarkSource[] {
    console.log('[SystemBookmarks] Starting full browser scan...');
    const allSources: BrowserBookmarkSource[] = [];

    // 1. Chromium 系列
    for (const config of CHROMIUM_BROWSERS) {
        try {
            const sources = scanChromiumBrowser(config);
            allSources.push(...sources);
            if (sources.length > 0) {
                const total = sources.reduce((s, x) => s + x.bookmarkCount, 0);
                console.log(`[SystemBookmarks] ${config.name}: ${sources.length} profile(s), ${total} bookmarks`);
            }
        } catch (err: any) {
            console.warn(`[SystemBookmarks] ${config.name} scan error:`, err.message);
        }
    }

    // 2. Safari
    try {
        const safari = scanSafari();
        allSources.push(...safari);
        if (safari.length > 0) {
            console.log(`[SystemBookmarks] Safari: ${safari[0].bookmarkCount} bookmarks`);
        }
    } catch (err: any) {
        console.warn('[SystemBookmarks] Safari scan error:', err.message);
    }

    // 3. Firefox
    try {
        const firefox = scanFirefox();
        allSources.push(...firefox);
        if (firefox.length > 0) {
            const total = firefox.reduce((s, x) => s + x.bookmarkCount, 0);
            console.log(`[SystemBookmarks] Firefox: ${firefox.length} profile(s), ${total} bookmarks`);
        }
    } catch (err: any) {
        console.warn('[SystemBookmarks] Firefox scan error:', err.message);
    }

    // 4. Arc
    try {
        const arc = scanArc();
        allSources.push(...arc);
        if (arc.length > 0) {
            console.log(`[SystemBookmarks] Arc: ${arc[0].bookmarkCount} bookmarks`);
        }
    } catch (err: any) {
        console.warn('[SystemBookmarks] Arc scan error:', err.message);
    }

    console.log(`[SystemBookmarks] Scan complete. Found ${allSources.length} source(s), ${allSources.reduce((s, x) => s + x.bookmarkCount, 0)} total bookmarks`);
    return allSources;
}

/**
 * 获取系统上已安装的浏览器列表（不读取书签内容，仅检测）
 */
export function detectInstalledBrowsers(): { name: string; profiles: number; hasBookmarks: boolean }[] {
    const results: { name: string; profiles: number; hasBookmarks: boolean }[] = [];

    // Chromium 系列
    for (const config of CHROMIUM_BROWSERS) {
        const browserDirs = resolveChromiumBrowserDirs(config);
        let profileCount = 0;
        let hasBookmarks = false;
        for (const browserDir of browserDirs) {
            try {
                const entries = readdirSync(browserDir, { withFileTypes: true });
                const profileDirs = entries.filter(
                    (e) => e.isDirectory() && (e.name === 'Default' || /^Profile\s+\d+$/i.test(e.name)),
                );
                if (profileDirs.length > 0) {
                    profileCount += profileDirs.length;
                    if (profileDirs.some((p) => existsSync(join(browserDir, p.name, 'Bookmarks')))) {
                        hasBookmarks = true;
                    }
                } else if (existsSync(join(browserDir, 'Bookmarks'))) {
                    profileCount += 1;
                    hasBookmarks = true;
                }
            } catch { }
        }
        if (profileCount > 0) {
            results.push({ name: config.name, profiles: profileCount, hasBookmarks });
        }
    }

    // Safari (仅 macOS)
    if (platform() === 'darwin' && existsSync(join(homedir(), 'Library', 'Safari', 'Bookmarks.plist'))) {
        results.push({ name: 'Safari', profiles: 1, hasBookmarks: true });
    }

    // Firefox
    const ffDir = resolveFirefoxProfilesDir();
    if (ffDir && existsSync(ffDir)) {
        try {
            const profiles = readdirSync(ffDir, { withFileTypes: true }).filter((e) => e.isDirectory());
            const hasBookmarks = profiles.some((p) => existsSync(join(ffDir, p.name, 'places.sqlite')));
            if (profiles.length > 0) {
                results.push({ name: 'Firefox', profiles: profiles.length, hasBookmarks });
            }
        } catch { }
    }

    // Arc
    if (resolveArcSidebarPath()) {
        results.push({ name: 'Arc', profiles: 1, hasBookmarks: true });
    }

    return results;
}

// ─── 应用管理的账号浏览器书签（自定义路径下的 Profiles） ───

/**
 * 扫描应用管理的所有账号浏览器的书签
 * 每个账号都有独立的 Chrome profile 目录: baseDataPath/Profiles/<email>/Default/Bookmarks
 */
export function scanAccountBrowserBookmarks(profilesRoot: string): BrowserBookmarkSource[] {
    if (!profilesRoot || !existsSync(profilesRoot)) {
        console.warn('[AccountBookmarks] profilesRoot not found:', profilesRoot);
        return [];
    }

    console.log('[AccountBookmarks] Scanning:', profilesRoot);
    const results: BrowserBookmarkSource[] = [];

    try {
        const accountDirs = readdirSync(profilesRoot, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => e.name);

        let totalBookmarks = 0;

        for (const accountDir of accountDirs) {
            // 查找 Bookmarks 文件：可能在 Default/Bookmarks 或直接在 Bookmarks
            const candidates = [
                join(profilesRoot, accountDir, 'Default', 'Bookmarks'),
                join(profilesRoot, accountDir, 'Bookmarks'),
            ];

            const bookmarksFile = candidates.find((p) => existsSync(p));
            if (!bookmarksFile) continue;

            try {
                const bookmarks = parseChromiumBookmarks(bookmarksFile);
                if (bookmarks.length === 0) continue;

                // 从目录名提取邮箱
                const displayName = accountDir.includes('_') ? accountDir.replace(/_/, '@') : accountDir;

                // 尝试从 Preferences 读取账户信息（兼容 Windows 反斜杠路径）
                const prefDir = dirname(bookmarksFile);
                const info = getChromiumProfileInfo(prefDir);

                results.push({
                    browser: '📋 账号浏览器',
                    profile: accountDir,
                    profileName: info.profileName || displayName,
                    accountEmail: info.accountEmail || displayName,
                    accountAvatar: info.accountAvatar,
                    bookmarkCount: bookmarks.length,
                    bookmarks,
                });

                totalBookmarks += bookmarks.length;
            } catch (err: any) {
                // 忽略解析失败的单个 profile
            }
        }

        console.log(`[AccountBookmarks] Found ${results.length} accounts with bookmarks, ${totalBookmarks} total`);
    } catch (err: any) {
        console.warn('[AccountBookmarks] Scan error:', err.message);
    }

    return results;
}

