/**
 * 会话状态检测器
 * 通过读取 Chrome Profile 的 Cookies SQLite 数据库来判断邮箱的登录状态
 * 不需要打开浏览器，直接读取磁盘上的数据库文件
 */

import { existsSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { arch, platform } from 'node:process';
import Database from 'better-sqlite3';
import { getStableProfilePath, candidateProfileDirs } from './bookmarksTemplate';

// ────── Native Binding（和 browserHistory.ts 共享逻辑）──────

function findNativeBinding(): string | undefined {
    try {
        const betterSqlite3Dir = dirname(require.resolve('better-sqlite3/package.json'));
        const abiVersion = process.versions.modules;
        const bindingPath = join(betterSqlite3Dir, 'bin', `${platform}-${arch}-${abiVersion}`, 'better-sqlite3.node');
        if (existsSync(bindingPath)) return bindingPath;
    } catch { }
    return undefined;
}

const NATIVE_BINDING = findNativeBinding();

// ────── 类型定义 ──────

export type LoginStatus = 'logged_in' | 'expired' | 'no_cookie' | 'no_profile' | 'error';

export interface SessionCheckResult {
    email: string;
    status: LoginStatus;
    /** 状态中文说明 */
    label: string;
    /** 检测到的域名 cookie 数量 */
    cookieCount: number;
    /** 最早过期的 cookie 时间（毫秒时间戳），0 表示无 */
    earliestExpiry: number;
    /** 最晚过期的 cookie 时间（毫秒时间戳），0 表示无 */
    latestExpiry: number;
    /** Google 会话状态 */
    googleStatus: LoginStatus;
    googleLabel: string;
    /** 详细信息（调试用） */
    detail?: string;
}

// ────── 网站域名配置 ──────

/** 要检测的目标域名及其关键 cookie 名称 */
const TARGET_SITES: {
    name: string;
    /** 匹配 cookies 数据库中的 host_key（含前缀点） */
    domains: string[];
    /** 关键的 session cookie 名称（任一存在即视为有会话） */
    sessionCookieNames: string[];
}[] = [
    {
        name: 'Hedra',
        domains: ['.hedra.com', 'hedra.com', 'www.hedra.com', '.www.hedra.com'],
        // 常见的认证 cookie 名称：这里用通配搜索，只要有任何 cookie 就算
        sessionCookieNames: [],
    },
    {
        name: 'Google',
        domains: ['.google.com', 'accounts.google.com', '.accounts.google.com'],
        sessionCookieNames: ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'],
    },
];

// ────── Chrome 时间戳转换 ──────

/**
 * Chrome cookies 的 expires_utc 使用 1601-01-01 以来的微秒数
 * 值为 0 表示 session cookie（浏览器关闭时过期）
 */
function chromeExpiryToUnixMs(chromeExpiry: number | bigint): number {
    if (!chromeExpiry || chromeExpiry === 0) return 0;
    const CHROME_EPOCH_OFFSET = 11644473600000000n; // 微秒
    const bigVal = typeof chromeExpiry === 'bigint' ? chromeExpiry : BigInt(chromeExpiry);
    if (bigVal <= 0n) return 0;
    const unixMicro = bigVal - CHROME_EPOCH_OFFSET;
    if (unixMicro <= 0n) return 0;
    return Number(unixMicro / 1000n);
}

// ────── Cookies 文件查找 ──────

function findCookiesPath(email: string): string | null {
    const candidates = candidateProfileDirs(email);
    const stableDir = getStableProfilePath(email);
    const dirs = stableDir && !candidates.includes(stableDir) ? [...candidates, stableDir] : candidates;
    for (const dir of dirs) {
        // Chrome 96+（尤其是 Windows）将 Cookies 存放在 Default/Network/Cookies，旧版和部分 macOS 配置仍在 Default/Cookies
        const networkCookiesPath = join(dir, 'Default', 'Network', 'Cookies');
        if (existsSync(networkCookiesPath)) return networkCookiesPath;
        const cookiesPath = join(dir, 'Default', 'Cookies');
        if (existsSync(cookiesPath)) return cookiesPath;
    }
    return null;
}

// ────── 核心检测逻辑 ──────

function checkSiteCookies(
    db: InstanceType<typeof Database>,
    domains: string[],
    sessionCookieNames: string[],
): { status: LoginStatus; label: string; cookieCount: number; earliestExpiry: number; latestExpiry: number; detail?: string } {
    const now = Date.now();

    // 构建 SQL WHERE 条件
    const domainPlaceholders = domains.map(() => '?').join(', ');
    let query: string;
    let params: any[];

    if (sessionCookieNames.length > 0) {
        // 只检查特定的 session cookie
        const namePlaceholders = sessionCookieNames.map(() => '?').join(', ');
        query = `
            SELECT name, host_key, expires_utc, is_persistent
            FROM cookies
            WHERE host_key IN (${domainPlaceholders})
              AND name IN (${namePlaceholders})
        `;
        params = [...domains, ...sessionCookieNames];
    } else {
        // 检查该域名下的所有 cookie
        query = `
            SELECT name, host_key, expires_utc, is_persistent
            FROM cookies
            WHERE host_key IN (${domainPlaceholders})
        `;
        params = [...domains];
    }

    let rows: any[];
    try {
        rows = db.prepare(query).all(...params) as any[];
    } catch {
        // 如果 cookies 表结构不同（老版本 Chrome），尝试不带 is_persistent
        try {
            const fallbackQuery = sessionCookieNames.length > 0
                ? `SELECT name, host_key, expires_utc FROM cookies WHERE host_key IN (${domainPlaceholders}) AND name IN (${sessionCookieNames.map(() => '?').join(', ')})`
                : `SELECT name, host_key, expires_utc FROM cookies WHERE host_key IN (${domainPlaceholders})`;
            rows = db.prepare(fallbackQuery).all(...params) as any[];
        } catch {
            return { status: 'error', label: '读取失败', cookieCount: 0, earliestExpiry: 0, latestExpiry: 0, detail: 'Cookies 表结构无法解析' };
        }
    }

    if (!rows || rows.length === 0) {
        return { status: 'no_cookie', label: '无 Cookie', cookieCount: 0, earliestExpiry: 0, latestExpiry: 0 };
    }

    // 分析过期时间
    let earliestExpiry = Infinity;
    let latestExpiry = 0;
    let hasValidCookie = false;
    let hasSessionCookie = false;
    const cookieNames: string[] = [];

    for (const row of rows) {
        const expiryMs = chromeExpiryToUnixMs(row.expires_utc);
        cookieNames.push(row.name);

        if (expiryMs === 0) {
            // Session cookie（浏览器关闭就过期）—— 我们认为有效
            hasSessionCookie = true;
            hasValidCookie = true;
            continue;
        }

        if (expiryMs > now) {
            // 尚未过期
            hasValidCookie = true;
            if (expiryMs < earliestExpiry) earliestExpiry = expiryMs;
            if (expiryMs > latestExpiry) latestExpiry = expiryMs;
        }
    }

    if (earliestExpiry === Infinity) earliestExpiry = 0;

    if (hasValidCookie) {
        return {
            status: 'logged_in',
            label: '已登录',
            cookieCount: rows.length,
            earliestExpiry,
            latestExpiry,
            detail: `${rows.length} 个 cookie, 名称: ${[...new Set(cookieNames)].slice(0, 5).join(', ')}${cookieNames.length > 5 ? '...' : ''}`,
        };
    }

    return {
        status: 'expired',
        label: '已过期',
        cookieCount: rows.length,
        earliestExpiry,
        latestExpiry,
        detail: `所有 ${rows.length} 个 cookie 已过期`,
    };
}

// ────── 公开接口 ──────

/**
 * 检查单个邮箱的登录状态
 */
export function checkSessionForEmail(email: string): SessionCheckResult {
    const cookiesPath = findCookiesPath(email);

    if (!cookiesPath) {
        return {
            email,
            status: 'no_profile',
            label: '无配置',
            cookieCount: 0,
            earliestExpiry: 0,
            latestExpiry: 0,
            googleStatus: 'no_profile',
            googleLabel: '无配置',
            detail: '未找到 Profile 目录或 Cookies 文件',
        };
    }

    // Chrome 锁定 Cookies 文件，复制一份来读
    const tempDir = join(tmpdir(), 'hedra-session-checker');
    mkdirSync(tempDir, { recursive: true });
    const tempPath = join(tempDir, `cookies_${email.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}.db`);

    try {
        copyFileSync(cookiesPath, tempPath);

        // 同时复制 WAL 和 SHM 文件（如果存在），否则可能读取不到最新数据
        const walPath = cookiesPath + '-wal';
        const shmPath = cookiesPath + '-shm';
        if (existsSync(walPath)) {
            try { copyFileSync(walPath, tempPath + '-wal'); } catch { }
        }
        if (existsSync(shmPath)) {
            try { copyFileSync(shmPath, tempPath + '-shm'); } catch { }
        }

        const db = new Database(tempPath, { readonly: true, nativeBinding: NATIVE_BINDING });

        // 检测 Hedra 登录状态
        const hedraConfig = TARGET_SITES.find(s => s.name === 'Hedra')!;
        const hedraResult = checkSiteCookies(db, hedraConfig.domains, hedraConfig.sessionCookieNames);

        // 检测 Google 登录状态
        const googleConfig = TARGET_SITES.find(s => s.name === 'Google')!;
        const googleResult = checkSiteCookies(db, googleConfig.domains, googleConfig.sessionCookieNames);

        db.close();

        // 清理临时文件
        try { unlinkSync(tempPath); } catch { }
        try { unlinkSync(tempPath + '-wal'); } catch { }
        try { unlinkSync(tempPath + '-shm'); } catch { }

        return {
            email,
            status: hedraResult.status,
            label: hedraResult.label,
            cookieCount: hedraResult.cookieCount,
            earliestExpiry: hedraResult.earliestExpiry,
            latestExpiry: hedraResult.latestExpiry,
            googleStatus: googleResult.status,
            googleLabel: googleResult.label,
            detail: `Hedra: ${hedraResult.detail || hedraResult.label} | Google: ${googleResult.detail || googleResult.label}`,
        };

    } catch (error: any) {
        console.error(`[SessionChecker] Error checking ${email}:`, error.message);
        // 清理
        try { unlinkSync(tempPath); } catch { }
        try { unlinkSync(tempPath + '-wal'); } catch { }
        try { unlinkSync(tempPath + '-shm'); } catch { }

        return {
            email,
            status: 'error',
            label: '检测失败',
            cookieCount: 0,
            earliestExpiry: 0,
            latestExpiry: 0,
            googleStatus: 'error',
            googleLabel: '检测失败',
            detail: error.message,
        };
    }
}

/**
 * 批量检查多个邮箱的登录状态
 */
export function checkSessionsForEmails(emails: string[]): SessionCheckResult[] {
    return emails.map(email => {
        try {
            return checkSessionForEmail(email);
        } catch (error: any) {
            return {
                email,
                status: 'error' as LoginStatus,
                label: '检测失败',
                cookieCount: 0,
                earliestExpiry: 0,
                latestExpiry: 0,
                googleStatus: 'error' as LoginStatus,
                googleLabel: '检测失败',
                detail: error.message,
            };
        }
    });
}
