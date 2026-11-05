/**
 * 重复账号检测
 *
 * 账号浏览器目录名 = sanitizeForFolder(email)（非 [a-zA-Z0-9._-] 字符替换为 _），
 * 且 macOS 文件系统默认不区分大小写。因此以下情况会共用同一个浏览器目录，
 * 悬浮窗也就无法判断窗口属于哪一条账号：
 *   - 同一邮箱被导入了两次
 *   - 仅大小写不同：A@gmail.com / a@gmail.com
 *   - 首尾空格、或特殊字符不同但替换后相同：a+b@x.com / a_b@x.com
 */
export function duplicateKey(email: string): string {
    return String(email || '').replace(/[^a-zA-Z0-9._-]+/g, '_').toLowerCase();
}

/** 返回 key -> 账号列表，仅包含出现 2 次及以上的 key */
export function findDuplicateGroups<T extends { email?: string }>(rows: T[]): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const row of rows) {
        if (!row?.email) continue;
        const key = duplicateKey(row.email);
        const list = map.get(key);
        if (list) list.push(row);
        else map.set(key, [row]);
    }
    for (const [key, list] of map) if (list.length < 2) map.delete(key);
    return map;
}
