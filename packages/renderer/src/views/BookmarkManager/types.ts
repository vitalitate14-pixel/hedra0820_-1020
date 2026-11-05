/** ========== Bookmark Manager – Shared Types ========== */

export interface BookmarkNode {
    id: string;
    type: 'url' | 'folder';
    name: string;
    url?: string;
    /** 展示用的图标 URL（favicon） */
    favicon?: string;
    /** 从 Chrome 书签 JSON `date_added` 转换的毫秒时间戳 */
    dateAdded?: number;
    /** 所属分类 ID（与 Category.id 对应） */
    categoryId?: string;
    /** 标签列表 */
    tags: string[];
    /** 从 URL 提取到的域名 */
    domain?: string;
    /** 用户备注 */
    note?: string;
    /** 死链检测结果：null = 未检测 */
    alive?: boolean | null;
    /** 子节点（仅 folder 类型有效） */
    children?: BookmarkNode[];
    /** 源文件夹路径，用于保留原始层级 */
    folderPath?: string;
    /** 导入来源标识（如 "Chrome/Profile 6" 或 "xxx@gmail.com"） */
    sourceProfile?: string;
    /** 导入来源头像 URL */
    sourceAvatar?: string;
    /** 来源浏览器名（如 "Chrome", "Edge", "Brave"） */
    sourceBrowser?: string;
    /** 来源浏览器 profile 目录名（如 "Profile 6", "Default"） */
    sourceProfileDir?: string;
    /** 所属收藏夹 ID 列表（一个书签可属于多个收藏夹） */
    collectionIds?: string[];
}

/** 收藏夹 */
export interface Collection {
    id: string;
    name: string;
    icon: string;
    color: string;
    order: number;
}

export interface Category {
    id: string;
    name: string;
    icon?: string;
    color?: string;
    parentId?: string | null;
    order: number;
    pinned?: boolean;
    count?: number;
}

export interface BookmarkFilter {
    search: string;
    tags: string[];
    tagMode: 'any' | 'all';
    categoryId: string | null;
    domain: string | null;
    aliveStatus: 'all' | 'alive' | 'dead' | 'unchecked';
    dateRange: [string | null, string | null];
}

export type ViewMode = 'list' | 'card' | 'tree';
export type SortField = 'name' | 'dateAdded' | 'domain' | 'url';
export type SortOrder = 'asc' | 'desc';

export interface BookmarkStats {
    total: number;
    categories: number;
    tags: number;
    domains: number;
    alive: number;
    dead: number;
    unchecked: number;
}

/** Chrome 书签 JSON 格式 */
export interface ChromeBookmarkFile {
    version: number;
    roots: {
        bookmark_bar: ChromeBookmarkNode;
        other: ChromeBookmarkNode;
        synced: ChromeBookmarkNode;
    };
}

export interface ChromeBookmarkNode {
    name: string;
    type: 'folder' | 'url';
    url?: string;
    date_added?: string;
    id?: string;
    children?: ChromeBookmarkNode[];
}
