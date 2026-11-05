/**
 * 浏览器历史记录读取服务
 * Chrome 的历史记录存储在 SQLite 数据库中
 */

import { existsSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { arch, platform } from 'node:process';
import Database from 'better-sqlite3';
import { getStableProfilePath, candidateProfileDirs } from './bookmarksTemplate';

/**
 * 查找 better-sqlite3 预编译 .node 文件路径
 * better-sqlite3 v12+ 将预编译文件放在 bin/{platform}-{arch}-{abi}/ 下
 */
function findNativeBinding(): string | undefined {
    try {
        const betterSqlite3Dir = dirname(require.resolve('better-sqlite3/package.json'));
        const abiVersion = process.versions.modules; // e.g. "116"
        const bindingPath = join(betterSqlite3Dir, 'bin', `${platform}-${arch}-${abiVersion}`, 'better-sqlite3.node');
        if (existsSync(bindingPath)) {
            console.log(`[BrowserHistory] Using native binding: ${bindingPath}`);
            return bindingPath;
        }
        console.log(`[BrowserHistory] Native binding not found at: ${bindingPath}`);
    } catch (e: any) {
        console.warn(`[BrowserHistory] Error finding native binding: ${e.message}`);
    }
    return undefined;
}

const NATIVE_BINDING = findNativeBinding();

/**
 * 查找账号的 History 文件路径（遍历所有候选目录）
 */
function findHistoryPath(email: string): string | null {
    // 优先检查候选目录
    const candidates = candidateProfileDirs(email);
    for (const dir of candidates) {
        const historyPath = join(dir, 'Default', 'History');
        if (existsSync(historyPath)) {
            return historyPath;
        }
    }
    // 兜底：检查稳定目录
    const stablePath = join(getStableProfilePath(email), 'Default', 'History');
    if (existsSync(stablePath)) {
        return stablePath;
    }
    return null;
}

export interface HistoryEntry {
    id: number;
    url: string;
    title: string;
    visitCount: number;
    lastVisitTime: string;       // ISO 格式时间
    lastVisitTimestamp: number;  // 毫秒时间戳
}

export interface HistoryQueryOptions {
    limit?: number;              // 返回数量限制，默认 100
    offset?: number;             // 分页偏移
    search?: string;             // 搜索关键词（URL 或标题）
    startDate?: string;          // 开始日期 (YYYY-MM-DD)
    endDate?: string;            // 结束日期 (YYYY-MM-DD)
    domain?: string;             // 按域名筛选
}

export interface HistoryStats {
    totalUrls: number;           // 总URL数
    totalVisits: number;         // 总访问次数
    topDomains: { domain: string; count: number }[];  // 最常访问域名
    recentHours24: number;       // 最近24小时访问数
    latestVisitTime: string | null;      // 最近一次访问时间（ISO）
    latestVisitTimestamp: number | null; // 最近一次访问时间戳（毫秒）
}

export interface HistorySummary {
    totalUrls: number;
    latestVisitTimestamp: number | null;
}

/**
 * Chrome 时间戳转换为 Unix 毫秒时间戳
 * Chrome 使用的是 1601年1月1日 以来的微秒数
 */
function chromeTimeToUnix(chromeTime: number): number {
    // Chrome epoch: 1601-01-01 00:00:00 UTC
    // Unix epoch: 1970-01-01 00:00:00 UTC
    // 差值: 11644473600 秒
    const CHROME_EPOCH_OFFSET = 11644473600000000n; // 微秒
    return Number((BigInt(chromeTime) - CHROME_EPOCH_OFFSET) / 1000n);
}

/**
 * 获取账号的浏览器历史记录
 */
export function getBrowserHistory(email: string, options: HistoryQueryOptions = {}): HistoryEntry[] {
    const historyPath = findHistoryPath(email);

    if (!historyPath) {
        console.log(`[BrowserHistory] History file not found for: ${email}`);
        return [];
    }

    // Chrome 锁定 History 文件，需要复制一份来读取
    const tempDir = join(tmpdir(), 'hedra-history-reader');
    mkdirSync(tempDir, { recursive: true });
    const tempPath = join(tempDir, `history_${email.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}.db`);

    try {
        copyFileSync(historyPath, tempPath);

        const db = new Database(tempPath, { readonly: true, nativeBinding: NATIVE_BINDING });

        const limit = options.limit || 100;
        const offset = options.offset || 0;

        let whereClause = '1=1';
        const params: any[] = [];

        // 搜索关键词
        if (options.search) {
            whereClause += ' AND (url LIKE ? OR title LIKE ?)';
            const searchTerm = `%${options.search}%`;
            params.push(searchTerm, searchTerm);
        }

        // 域名筛选
        if (options.domain) {
            whereClause += ' AND url LIKE ?';
            params.push(`%${options.domain}%`);
        }

        // 日期范围筛选
        if (options.startDate) {
            const startTime = new Date(options.startDate).getTime();
            // 转换为 Chrome 时间戳
            const chromeStartTime = (BigInt(startTime) * 1000n + 11644473600000000n);
            whereClause += ' AND last_visit_time >= ?';
            params.push(chromeStartTime.toString());
        }

        if (options.endDate) {
            const endTime = new Date(options.endDate).getTime() + 86400000; // 加一天
            const chromeEndTime = (BigInt(endTime) * 1000n + 11644473600000000n);
            whereClause += ' AND last_visit_time < ?';
            params.push(chromeEndTime.toString());
        }

        const query = `
            SELECT 
                id,
                url,
                title,
                visit_count as visitCount,
                last_visit_time as lastVisitTime
            FROM urls 
            WHERE ${whereClause}
            ORDER BY last_visit_time DESC 
            LIMIT ? OFFSET ?
        `;

        params.push(limit, offset);

        const rows = db.prepare(query).all(...params) as any[];

        db.close();

        // 清理临时文件
        try { unlinkSync(tempPath); } catch { }

        return rows.map(row => ({
            id: row.id,
            url: row.url,
            title: row.title || '',
            visitCount: row.visitCount,
            lastVisitTimestamp: chromeTimeToUnix(row.lastVisitTime),
            lastVisitTime: new Date(chromeTimeToUnix(row.lastVisitTime)).toISOString(),
        }));

    } catch (error: any) {
        console.error(`[BrowserHistory] Error reading history: ${error.message}`);
        // 清理临时文件
        try { unlinkSync(tempPath); } catch { }
        return [];
    }
}

/**
 * 获取账号的浏览历史统计
 */
export function getBrowserHistoryStats(email: string): HistoryStats | null {
    const historyPath = findHistoryPath(email);

    if (!historyPath) {
        return null;
    }

    const tempDir = join(tmpdir(), 'hedra-history-reader');
    mkdirSync(tempDir, { recursive: true });
    const tempPath = join(tempDir, `history_stats_${email.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}.db`);

    try {
        copyFileSync(historyPath, tempPath);

        const db = new Database(tempPath, { readonly: true, nativeBinding: NATIVE_BINDING });

        // 总URL数
        const totalUrls = (db.prepare('SELECT COUNT(*) as count FROM urls').get() as any)?.count || 0;

        // 总访问次数
        const totalVisits = (db.prepare('SELECT SUM(visit_count) as sum FROM urls').get() as any)?.sum || 0;

        // 最近24小时访问数
        const now = Date.now();
        const yesterday = now - 86400000;
        const chromeYesterday = (BigInt(yesterday) * 1000n + 11644473600000000n);
        const recentHours24 = (db.prepare(`
            SELECT COUNT(*) as count FROM urls WHERE last_visit_time >= ?
        `).get(chromeYesterday.toString()) as any)?.count || 0;

        // 最近一次访问时间
        const latestVisitRaw = (db.prepare(`
            SELECT MAX(last_visit_time) as maxVisitTime FROM urls
        `).get() as any)?.maxVisitTime;
        const latestVisitTimestamp = latestVisitRaw ? chromeTimeToUnix(Number(latestVisitRaw)) : null;
        const latestVisitTime = latestVisitTimestamp ? new Date(latestVisitTimestamp).toISOString() : null;

        // 最常访问的域名（Top 10）
        const domainRows = db.prepare(`
            SELECT 
                CASE 
                    WHEN url LIKE 'http://%' THEN substr(url, 8, instr(substr(url, 8), '/') - 1)
                    WHEN url LIKE 'https://%' THEN substr(url, 9, instr(substr(url, 9), '/') - 1)
                    ELSE url
                END as domain,
                SUM(visit_count) as count
            FROM urls
            GROUP BY domain
            HAVING domain != ''
            ORDER BY count DESC
            LIMIT 10
        `).all() as any[];

        db.close();

        try { unlinkSync(tempPath); } catch { }

        return {
            totalUrls,
            totalVisits,
            recentHours24,
            topDomains: domainRows.map(r => ({ domain: r.domain, count: r.count })),
            latestVisitTime,
            latestVisitTimestamp,
        };

    } catch (error: any) {
        console.error(`[BrowserHistory] Error reading stats: ${error.message}`);
        try { unlinkSync(tempPath); } catch { }
        return null;
    }
}

/** 列表页专用轻量摘要：直接只读查询，不复制数据库，也不计算域名排行。 */
export function getBrowserHistorySummary(email: string): HistorySummary | null {
    const historyPath = findHistoryPath(email);
    if (!historyPath) return null;

    let db: InstanceType<typeof Database> | null = null;
    try {
        db = new Database(historyPath, {
            readonly: true,
            fileMustExist: true,
            timeout: 100,
            nativeBinding: NATIVE_BINDING,
        });
        const row = db.prepare(
            'SELECT COUNT(*) AS totalUrls, MAX(last_visit_time) AS latestVisitTime FROM urls',
        ).get() as any;
        const latestVisitTimestamp = row?.latestVisitTime
            ? chromeTimeToUnix(Number(row.latestVisitTime))
            : null;
        return { totalUrls: Number(row?.totalUrls) || 0, latestVisitTimestamp };
    } catch {
        return null;
    } finally {
        try { db?.close(); } catch { }
    }
}

/**
 * 获取所有账号的历史记录汇总
 */
export async function getAllAccountsHistory(
    emails: string[],
    options: HistoryQueryOptions = {}
): Promise<{ email: string; entries: HistoryEntry[] }[]> {
    const results: { email: string; entries: HistoryEntry[] }[] = [];

    for (const email of emails) {
        const entries = getBrowserHistory(email, options);
        if (entries.length > 0) {
            results.push({ email, entries });
        }
    }

    return results;
}

/**
 * 搜索所有账号的历史记录
 */
export async function searchAllAccountsHistory(
    emails: string[],
    searchTerm: string,
    limit: number = 50
): Promise<{ email: string; entry: HistoryEntry }[]> {
    const allResults: { email: string; entry: HistoryEntry }[] = [];

    for (const email of emails) {
        const entries = getBrowserHistory(email, { search: searchTerm, limit: 20 });
        for (const entry of entries) {
            allResults.push({ email, entry });
        }
    }

    // 按时间排序
    allResults.sort((a, b) => b.entry.lastVisitTimestamp - a.entry.lastVisitTimestamp);

    return allResults.slice(0, limit);
}
