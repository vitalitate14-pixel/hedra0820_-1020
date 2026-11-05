/**
 * 账号使用记录追踪服务
 * 记录每次浏览器打开/关闭的时间和相关信息
 */

import { lowDb } from '@main/lowdb';
import { randomUUID } from 'node:crypto';

export type UsageAction = 'open' | 'close' | 'login_start' | 'login_success' | 'login_fail' | 'error';

export interface UsageRecord {
    id: string;              // UUID
    accountId: number;       // 账号ID
    email: string;           // 邮箱
    action: UsageAction;     // 操作类型
    timestamp: number;       // 时间戳（毫秒）
    group: string;           // 分组名称
    duration?: number;       // 持续时长（毫秒，仅 close 时有）
    loginType?: string;      // 登录类型 (google/email/flow/heygen等)
    error?: string;          // 错误信息（如果有）
    metadata?: Record<string, any>;  // 额外信息
}

export interface UsageStats {
    totalOpens: number;           // 总打开次数
    totalDuration: number;        // 总使用时长（毫秒）
    lastOpenTime: number | null;  // 最后打开时间
    lastCloseTime: number | null; // 最后关闭时间
    opensByGroup: Record<string, number>;  // 按分组的打开次数
    opensByDay: { date: string; count: number }[];  // 按天的打开次数
}

export interface UsageQueryOptions {
    accountId?: number;      // 按账号ID筛选
    email?: string;          // 按邮箱筛选
    action?: UsageAction;    // 按操作类型筛选
    group?: string;          // 按分组筛选
    startDate?: string;      // 开始日期 (YYYY-MM-DD)
    endDate?: string;        // 结束日期 (YYYY-MM-DD)
    limit?: number;          // 返回数量限制
    offset?: number;         // 分页偏移
}

const USAGE_KEY = 'usageRecords';
const MAX_RECORDS = 10000;  // 最多保留记录数
const MAX_AGE_DAYS = 30;    // 最多保留天数

// 确保存储结构存在
function ensure() {
    const has = (lowDb as any).has?.(USAGE_KEY)?.value?.() ?? lowDb.get(USAGE_KEY).value?.();
    if (!has) lowDb.set(USAGE_KEY, []).write();
}

/**
 * 记录使用事件
 */
export function recordUsage(
    accountId: number,
    email: string,
    action: UsageAction,
    group: string = 'default',
    options: {
        duration?: number;
        loginType?: string;
        error?: string;
        metadata?: Record<string, any>;
    } = {}
): UsageRecord {
    ensure();

    const record: UsageRecord = {
        id: randomUUID(),
        accountId,
        email,
        action,
        timestamp: Date.now(),
        group,
        ...options,
    };

    const records = (lowDb.get(USAGE_KEY).value() as UsageRecord[]) || [];
    records.unshift(record);  // 新记录放前面

    // 清理旧记录
    const cutoffTime = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const cleaned = records
        .filter(r => r.timestamp >= cutoffTime)
        .slice(0, MAX_RECORDS);

    lowDb.set(USAGE_KEY, cleaned).write();

    console.log(`[UsageTracker] Recorded: ${action} for ${email} in group ${group}`);

    return record;
}

/**
 * 记录浏览器打开
 */
export function recordBrowserOpen(
    accountId: number,
    email: string,
    group: string = 'default'
): UsageRecord {
    return recordUsage(accountId, email, 'open', group);
}

/**
 * 记录浏览器关闭
 */
export function recordBrowserClose(
    accountId: number,
    email: string,
    group: string = 'default',
    openTime?: number
): UsageRecord {
    const duration = openTime ? Date.now() - openTime : undefined;
    return recordUsage(accountId, email, 'close', group, { duration });
}

/**
 * 记录登录开始
 */
export function recordLoginStart(
    accountId: number,
    email: string,
    loginType: string,
    group: string = 'default'
): UsageRecord {
    return recordUsage(accountId, email, 'login_start', group, { loginType });
}

/**
 * 记录登录成功
 */
export function recordLoginSuccess(
    accountId: number,
    email: string,
    loginType: string,
    group: string = 'default'
): UsageRecord {
    return recordUsage(accountId, email, 'login_success', group, { loginType });
}

/**
 * 记录登录失败
 */
export function recordLoginFail(
    accountId: number,
    email: string,
    loginType: string,
    error: string,
    group: string = 'default'
): UsageRecord {
    return recordUsage(accountId, email, 'login_fail', group, { loginType, error });
}

/**
 * 查询使用记录
 */
export function getUsageRecords(options: UsageQueryOptions = {}): UsageRecord[] {
    ensure();

    let records = (lowDb.get(USAGE_KEY).value() as UsageRecord[]) || [];

    // 筛选
    if (options.accountId !== undefined) {
        records = records.filter(r => r.accountId === options.accountId);
    }
    if (options.email) {
        records = records.filter(r => r.email === options.email);
    }
    if (options.action) {
        records = records.filter(r => r.action === options.action);
    }
    if (options.group) {
        records = records.filter(r => r.group === options.group);
    }
    if (options.startDate) {
        const start = new Date(options.startDate).getTime();
        records = records.filter(r => r.timestamp >= start);
    }
    if (options.endDate) {
        const end = new Date(options.endDate).getTime() + 86400000;
        records = records.filter(r => r.timestamp < end);
    }

    // 分页
    const offset = options.offset || 0;
    const limit = options.limit || 100;

    return records.slice(offset, offset + limit);
}

/**
 * 获取账号的使用统计
 */
export function getUsageStats(accountId?: number, email?: string): UsageStats {
    ensure();

    let records = (lowDb.get(USAGE_KEY).value() as UsageRecord[]) || [];

    if (accountId !== undefined) {
        records = records.filter(r => r.accountId === accountId);
    }
    if (email) {
        records = records.filter(r => r.email === email);
    }

    const opens = records.filter(r => r.action === 'open');
    const closes = records.filter(r => r.action === 'close');

    // 按分组统计
    const opensByGroup: Record<string, number> = {};
    for (const r of opens) {
        opensByGroup[r.group] = (opensByGroup[r.group] || 0) + 1;
    }

    // 按天统计（最近7天）
    const dayMap: Record<string, number> = {};
    const now = Date.now();
    for (let i = 0; i < 7; i++) {
        const d = new Date(now - i * 86400000);
        dayMap[d.toISOString().split('T')[0]] = 0;
    }
    for (const r of opens) {
        const day = new Date(r.timestamp).toISOString().split('T')[0];
        if (dayMap[day] !== undefined) {
            dayMap[day]++;
        }
    }

    // 计算总时长
    const totalDuration = closes.reduce((sum, r) => sum + (r.duration || 0), 0);

    // 最后打开/关闭时间
    const lastOpen = opens.length > 0 ? opens[0].timestamp : null;
    const lastClose = closes.length > 0 ? closes[0].timestamp : null;

    return {
        totalOpens: opens.length,
        totalDuration,
        lastOpenTime: lastOpen,
        lastCloseTime: lastClose,
        opensByGroup,
        opensByDay: Object.entries(dayMap)
            .map(([date, count]) => ({ date, count }))
            .sort((a, b) => b.date.localeCompare(a.date)),
    };
}

/**
 * 获取今日使用统计
 */
export function getTodayStats(): { totalOpens: number; uniqueAccounts: number; totalDuration: number } {
    ensure();

    const records = (lowDb.get(USAGE_KEY).value() as UsageRecord[]) || [];
    const today = new Date().toISOString().split('T')[0];

    const todayRecords = records.filter(r =>
        new Date(r.timestamp).toISOString().split('T')[0] === today
    );

    const todayOpens = todayRecords.filter(r => r.action === 'open');
    const todayCloses = todayRecords.filter(r => r.action === 'close');
    const uniqueEmails = new Set(todayOpens.map(r => r.email));
    const totalDuration = todayCloses.reduce((sum, r) => sum + (r.duration || 0), 0);

    return {
        totalOpens: todayOpens.length,
        uniqueAccounts: uniqueEmails.size,
        totalDuration,
    };
}

/**
 * 清理所有使用记录
 */
export function clearUsageRecords(): void {
    lowDb.set(USAGE_KEY, []).write();
}

/**
 * 获取最近活跃的账号
 */
export function getRecentlyActiveAccounts(limit: number = 10): { email: string; lastOpen: number; openCount: number }[] {
    ensure();

    const records = (lowDb.get(USAGE_KEY).value() as UsageRecord[]) || [];
    const opens = records.filter(r => r.action === 'open');

    // 按邮箱分组
    const emailMap: Record<string, { lastOpen: number; openCount: number }> = {};
    for (const r of opens) {
        if (!emailMap[r.email] || emailMap[r.email].lastOpen < r.timestamp) {
            emailMap[r.email] = {
                lastOpen: r.timestamp,
                openCount: (emailMap[r.email]?.openCount || 0) + 1,
            };
        } else {
            emailMap[r.email].openCount++;
        }
    }

    return Object.entries(emailMap)
        .map(([email, stats]) => ({ email, ...stats }))
        .sort((a, b) => b.lastOpen - a.lastOpen)
        .slice(0, limit);
}
