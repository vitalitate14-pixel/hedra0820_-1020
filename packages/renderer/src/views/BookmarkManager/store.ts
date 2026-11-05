/**
 * Bookmark Manager – Data Store (localStorage-based)
 * 管理书签数据的增删改查、分类、标签、搜索
 */
import type {
    BookmarkNode,
    Category,
    Collection,
    BookmarkFilter,
    BookmarkStats,
    ChromeBookmarkFile,
    ChromeBookmarkNode,
    SortField,
    SortOrder,
} from './types';

const STORAGE_KEY_BOOKMARKS = '__BM_BOOKMARKS__';
const STORAGE_KEY_CATEGORIES = '__BM_CATEGORIES__';
const STORAGE_KEY_COUNTER = '__BM_ID_COUNTER__';
const STORAGE_KEY_COLLECTIONS = '__BM_COLLECTIONS__';

// ────────── helpers ──────────

let _counter: number | null = null;
function nextId(): string {
    if (_counter === null) {
        try {
            _counter = parseInt(localStorage.getItem(STORAGE_KEY_COUNTER) || '1000', 10);
        } catch {
            _counter = 1000;
        }
    }
    _counter++;
    localStorage.setItem(STORAGE_KEY_COUNTER, String(_counter));
    return `bm_${_counter}`;
}

function extractDomain(url?: string): string {
    if (!url) return '';
    try {
        const u = new URL(url);
        return u.hostname.replace(/^www\./, '');
    } catch {
        return '';
    }
}

function faviconUrl(url?: string): string {
    if (!url) return '';
    try {
        const u = new URL(url);
        return `https://www.google.com/s2/favicons?domain=${u.hostname}&sz=32`;
    } catch {
        return '';
    }
}

// ────────── Read / Write ──────────

export function readBookmarks(): BookmarkNode[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_BOOKMARKS);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

/** 写入 localStorage 并异步持久化到文件 */
export function writeBookmarks(list: BookmarkNode[]) {
    localStorage.setItem(STORAGE_KEY_BOOKMARKS, JSON.stringify(list));
    _persistToFile();
}

export function readCategories(): Category[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_CATEGORIES);
        return raw ? JSON.parse(raw) : defaultCategories();
    } catch {
        return defaultCategories();
    }
}

/** 写入 localStorage 并异步持久化到文件 */
export function writeCategories(list: Category[]) {
    localStorage.setItem(STORAGE_KEY_CATEGORIES, JSON.stringify(list));
    _persistToFile();
}

// ────────── 文件持久化 ──────────

let _persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 防抖写入文件（500ms），避免频繁 IO */
function _persistToFile() {
    if (_persistTimer) clearTimeout(_persistTimer);
    _persistTimer = setTimeout(() => {
        const bookmarks = readBookmarks();
        const categories = readCategories();
        const collections = readCollections();
        const counter = _counter ?? 1000;
        try {
            (window as any).IPC.send('saveBookmarkStore', { bookmarks, categories, collections, counter });
        } catch (e) {
            console.error('[BookmarkStore] persistToFile failed:', e);
        }
    }, 500);
}

/**
 * 从文件恢复书签数据到 localStorage（启动时调用一次）
 * 如果文件中有数据，覆盖 localStorage
 * 如果文件中没数据但 localStorage 有，把 localStorage 写入文件
 */
export async function initStoreFromFile(): Promise<boolean> {
    try {
        const data = await (window as any).IPC.send('loadBookmarkStore');
        if (data && data.bookmarks) {
            localStorage.setItem(STORAGE_KEY_BOOKMARKS, JSON.stringify(data.bookmarks));
            if (data.categories && data.categories.length > 0) {
                localStorage.setItem(STORAGE_KEY_CATEGORIES, JSON.stringify(data.categories));
            }
            if (data.collections && data.collections.length > 0) {
                localStorage.setItem(STORAGE_KEY_COLLECTIONS, JSON.stringify(data.collections));
            }
            if (data.counter) {
                _counter = data.counter;
                localStorage.setItem(STORAGE_KEY_COUNTER, String(data.counter));
            }
            console.log(`[BookmarkStore] Loaded ${data.bookmarks.length} bookmarks from file`);
            return true;
        } else {
            // 文件不存在但 localStorage 有数据 → 写入文件
            const existing = readBookmarks();
            if (existing.length > 0) {
                _persistToFile();
                console.log('[BookmarkStore] Migrated localStorage data to file');
            }
            return false;
        }
    } catch (e) {
        console.error('[BookmarkStore] initStoreFromFile failed:', e);
        return false;
    }
}

/**
 * 增量同步：扫描浏览器书签，只添加新的（去重 by URL）
 * 同时为已有书签补充缺失的 sourceProfile / sourceAvatar
 * 返回新增数量
 */
export async function incrementalSync(): Promise<number> {
    try {
        const scanResult = await (window as any).IPC.send('scanSystemBrowserBookmarks');
        if (!scanResult || !Array.isArray(scanResult)) return 0;

        // ── 构建 URL → 来源信息 的映射表 ──
        const urlToSource = new Map<string, { profileLabel: string; avatar?: string; browser?: string; profileDir?: string }>();
        for (const src of scanResult) {
            if (!src.bookmarks || !Array.isArray(src.bookmarks)) continue;
            const profileLabel = src.accountEmail || src.profileName || (src.profile ? `${src.browser}/${src.profile}` : src.browser);
            for (const bm of src.bookmarks) {
                if (!bm.url) continue;
                urlToSource.set(bm.url.toLowerCase(), {
                    profileLabel,
                    avatar: src.accountAvatar || undefined,
                    browser: src.browser || undefined,
                    profileDir: src.profile || undefined,
                });
            }
        }

        const existing = readBookmarks();
        const existingUrls = new Set(existing.map(b => b.url?.toLowerCase()).filter(Boolean));

        // ── 1. 回填已有书签缺失的 sourceProfile / sourceAvatar ──
        let patched = 0;
        for (const bm of existing) {
            if (!bm.url) continue;
            const info = urlToSource.get(bm.url.toLowerCase());
            if (!info) continue;
            let changed = false;
            if (!bm.sourceProfile) { bm.sourceProfile = info.profileLabel; changed = true; }
            if (!bm.sourceAvatar && info.avatar) { bm.sourceAvatar = info.avatar; changed = true; }
            if (!bm.sourceBrowser && info.browser) { bm.sourceBrowser = info.browser; changed = true; }
            if (!bm.sourceProfileDir && info.profileDir) { bm.sourceProfileDir = info.profileDir; changed = true; }
            if (changed) patched++;
        }
        if (patched > 0) {
            writeBookmarks(existing);
            console.log(`[BookmarkStore] Patched ${patched} existing bookmarks with source info`);
        }

        // ── 2. 添加新书签 ──
        const newBookmarks: Partial<BookmarkNode>[] = [];
        for (const src of scanResult) {
            if (!src.bookmarks || !Array.isArray(src.bookmarks)) continue;
            const profileLabel = src.accountEmail || src.profileName || (src.profile ? `${src.browser}/${src.profile}` : src.browser);
            for (const bm of src.bookmarks) {
                if (!bm.url) continue;
                const urlLower = bm.url.toLowerCase();
                if (existingUrls.has(urlLower)) continue;

                existingUrls.add(urlLower);
                const domain = extractDomain(bm.url);
                newBookmarks.push({
                    name: bm.title || bm.name || bm.url,
                    url: bm.url,
                    favicon: faviconUrl(bm.url),
                    domain,
                    categoryId: autoCategorize(domain),
                    tags: [profileLabel],
                    folderPath: bm.folder,
                    dateAdded: bm.dateAdded || undefined,
                    sourceProfile: profileLabel,
                    sourceAvatar: src.accountAvatar || undefined,
                    sourceBrowser: src.browser || undefined,
                    sourceProfileDir: src.profile || undefined,
                });
            }
        }

        if (newBookmarks.length > 0) {
            addBookmarks(newBookmarks);
            console.log(`[BookmarkStore] Incremental sync: added ${newBookmarks.length} new bookmarks`);
        } else {
            console.log('[BookmarkStore] Incremental sync: no new bookmarks');
        }
        return newBookmarks.length;
    } catch (e) {
        console.error('[BookmarkStore] incrementalSync failed:', e);
        return 0;
    }
}

/**
 * 开始监听浏览器书签文件变化
 */
export async function startBookmarkFileWatch(): Promise<void> {
    try {
        await (window as any).IPC.send('startWatchBrowserBookmarks');
        console.log('[BookmarkStore] File watch started');
    } catch (e) {
        console.error('[BookmarkStore] startBookmarkFileWatch failed:', e);
    }
}

/**
 * 停止监听浏览器书签文件变化
 */
export async function stopBookmarkFileWatch(): Promise<void> {
    try {
        await (window as any).IPC.send('stopWatchBrowserBookmarks');
    } catch { }
}

function defaultCategories(): Category[] {
    return [
        { id: 'cat_all', name: '全部书签', icon: '📚', color: '#6366f1', parentId: null, order: 0 },
        { id: 'cat_uncategorized', name: '未分类', icon: '📁', color: '#94a3b8', parentId: null, order: 1 },
        { id: 'cat_work', name: '工作', icon: '💼', color: '#3b82f6', parentId: null, order: 2 },
        { id: 'cat_learn', name: '学习', icon: '📖', color: '#10b981', parentId: null, order: 3 },
        { id: 'cat_tools', name: '工具', icon: '🔧', color: '#f59e0b', parentId: null, order: 4 },
        { id: 'cat_social', name: '社交', icon: '💬', color: '#ec4899', parentId: null, order: 5 },
        { id: 'cat_media', name: '媒体', icon: '🎬', color: '#ef4444', parentId: null, order: 6 },
        { id: 'cat_shopping', name: '购物', icon: '🛍️', color: '#8b5cf6', parentId: null, order: 7 },
        { id: 'cat_dev', name: '开发', icon: '💻', color: '#06b6d4', parentId: null, order: 8 },
        { id: 'cat_design', name: '设计', icon: '🎨', color: '#f97316', parentId: null, order: 9 },
        { id: 'cat_ai', name: 'AI', icon: '🤖', color: '#a855f7', parentId: null, order: 10 },
        { id: 'cat_assets', name: '素材', icon: '🖼️', color: '#14b8a6', parentId: null, order: 11 },
    ];
}

// ────────── CRUD ──────────

export function addBookmark(input: Partial<BookmarkNode>): BookmarkNode {
    const list = readBookmarks();
    const node: BookmarkNode = {
        id: nextId(),
        type: input.type || 'url',
        name: input.name || input.url || '',
        url: input.url || '',
        favicon: input.favicon || faviconUrl(input.url),
        dateAdded: input.dateAdded || Date.now(),
        categoryId: input.categoryId || 'cat_uncategorized',
        tags: input.tags || [],
        domain: input.domain || extractDomain(input.url),
        note: input.note || '',
        alive: null,
        folderPath: input.folderPath || '',
    };
    list.push(node);
    writeBookmarks(list);
    return node;
}

export function addBookmarks(inputs: Partial<BookmarkNode>[]): BookmarkNode[] {
    const list = readBookmarks();
    const created: BookmarkNode[] = [];
    for (const input of inputs) {
        const node: BookmarkNode = {
            id: nextId(),
            type: input.type || 'url',
            name: input.name || input.url || '',
            url: input.url || '',
            favicon: input.favicon || faviconUrl(input.url),
            dateAdded: input.dateAdded || Date.now(),
            categoryId: input.categoryId || 'cat_uncategorized',
            tags: input.tags || [],
            domain: input.domain || extractDomain(input.url),
            note: input.note || '',
            alive: null,
            folderPath: input.folderPath || '',
            sourceProfile: input.sourceProfile,
            sourceAvatar: input.sourceAvatar,
            sourceBrowser: input.sourceBrowser,
            sourceProfileDir: input.sourceProfileDir,
        };
        list.push(node);
        created.push(node);
    }
    writeBookmarks(list);
    return created;
}

export function updateBookmark(id: string, patch: Partial<BookmarkNode>) {
    const list = readBookmarks();
    const idx = list.findIndex((b) => b.id === id);
    if (idx === -1) return;
    list[idx] = { ...list[idx], ...patch };
    if (patch.url && !patch.domain) {
        list[idx].domain = extractDomain(patch.url);
        list[idx].favicon = faviconUrl(patch.url);
    }
    writeBookmarks(list);
}

export function deleteBookmarks(ids: string[]) {
    const set = new Set(ids);
    const list = readBookmarks().filter((b) => !set.has(b.id));
    writeBookmarks(list);
}

// ────────── Batch Ops ──────────

export function batchSetCategory(ids: string[], categoryId: string) {
    const list = readBookmarks();
    const set = new Set(ids);
    list.forEach((b) => {
        if (set.has(b.id)) b.categoryId = categoryId;
    });
    writeBookmarks(list);
}

export function batchAddTags(ids: string[], newTags: string[]) {
    const list = readBookmarks();
    const set = new Set(ids);
    list.forEach((b) => {
        if (set.has(b.id)) {
            const ts = new Set(b.tags);
            newTags.forEach((t) => ts.add(t));
            b.tags = Array.from(ts);
        }
    });
    writeBookmarks(list);
}

export function batchRemoveTags(ids: string[], removeTags: string[]) {
    const list = readBookmarks();
    const set = new Set(ids);
    const rmSet = new Set(removeTags);
    list.forEach((b) => {
        if (set.has(b.id)) {
            b.tags = b.tags.filter((t) => !rmSet.has(t));
        }
    });
    writeBookmarks(list);
}

// ────────── Search & Filter ──────────

export function filterBookmarks(
    list: BookmarkNode[],
    filter: BookmarkFilter,
    sort: { field: SortField; order: SortOrder } = { field: 'dateAdded', order: 'desc' },
): BookmarkNode[] {
    let result = [...list];

    // Category
    if (filter.categoryId && filter.categoryId !== 'cat_all') {
        result = result.filter((b) => b.categoryId === filter.categoryId);
    }

    // Search
    if (filter.search.trim()) {
        const q = filter.search.toLowerCase();
        result = result.filter(
            (b) =>
                b.name.toLowerCase().includes(q) ||
                (b.url || '').toLowerCase().includes(q) ||
                (b.note || '').toLowerCase().includes(q) ||
                b.tags.some((t) => t.toLowerCase().includes(q)) ||
                (b.domain || '').toLowerCase().includes(q),
        );
    }

    // Tags
    if (filter.tags.length > 0) {
        if (filter.tagMode === 'all') {
            result = result.filter((b) => filter.tags.every((t) => b.tags.includes(t)));
        } else {
            result = result.filter((b) => filter.tags.some((t) => b.tags.includes(t)));
        }
    }

    // Domain
    if (filter.domain) {
        result = result.filter((b) => (b.domain || '') === filter.domain);
    }

    // Alive status
    if (filter.aliveStatus !== 'all') {
        if (filter.aliveStatus === 'alive') result = result.filter((b) => b.alive === true);
        else if (filter.aliveStatus === 'dead') result = result.filter((b) => b.alive === false);
        else if (filter.aliveStatus === 'unchecked') result = result.filter((b) => b.alive == null);
    }

    // Date range
    if (filter.dateRange[0]) {
        const start = new Date(filter.dateRange[0]).getTime();
        result = result.filter((b) => (b.dateAdded || 0) >= start);
    }
    if (filter.dateRange[1]) {
        const end = new Date(filter.dateRange[1]).getTime() + 86400000;
        result = result.filter((b) => (b.dateAdded || 0) < end);
    }

    // Sort
    result.sort((a, b) => {
        let va: any, vb: any;
        switch (sort.field) {
            case 'name':
                va = a.name.toLowerCase();
                vb = b.name.toLowerCase();
                break;
            case 'domain':
                va = a.domain || '';
                vb = b.domain || '';
                break;
            case 'url':
                va = a.url || '';
                vb = b.url || '';
                break;
            case 'dateAdded':
            default:
                va = a.dateAdded || 0;
                vb = b.dateAdded || 0;
        }
        if (va < vb) return sort.order === 'asc' ? -1 : 1;
        if (va > vb) return sort.order === 'asc' ? 1 : -1;
        return 0;
    });

    return result;
}

// ────────── Stats ──────────

export function computeStats(list: BookmarkNode[]): BookmarkStats {
    const tagSet = new Set<string>();
    const domainSet = new Set<string>();
    let alive = 0,
        dead = 0,
        unchecked = 0;

    for (const b of list) {
        b.tags.forEach((t) => tagSet.add(t));
        if (b.domain) domainSet.add(b.domain);
        if (b.alive === true) alive++;
        else if (b.alive === false) dead++;
        else unchecked++;
    }

    return {
        total: list.length,
        categories: readCategories().filter((c) => c.id !== 'cat_all').length,
        tags: tagSet.size,
        domains: domainSet.size,
        alive,
        dead,
        unchecked,
    };
}

// ────────── Domain-based auto-categorize ──────────

const DOMAIN_CATEGORY_MAP: Record<string, string> = {
    // AI
    'openai.com': 'cat_ai',
    'chat.openai.com': 'cat_ai',
    'claude.ai': 'cat_ai',
    'gemini.google.com': 'cat_ai',
    'huggingface.co': 'cat_ai',
    'midjourney.com': 'cat_ai',
    'perplexity.ai': 'cat_ai',
    'poe.com': 'cat_ai',
    'bard.google.com': 'cat_ai',
    'copilot.microsoft.com': 'cat_ai',
    'anthropic.com': 'cat_ai',
    'stability.ai': 'cat_ai',
    'replicate.com': 'cat_ai',
    'civitai.com': 'cat_ai',
    'runway.ml': 'cat_ai',
    'runwayml.com': 'cat_ai',
    'elevenlabs.io': 'cat_ai',
    'playground.bfl.ai': 'cat_ai',
    'hedra.com': 'cat_ai',
    'suno.ai': 'cat_ai',
    'suno.com': 'cat_ai',
    'udio.com': 'cat_ai',
    'leonardo.ai': 'cat_ai',
    'deepseek.com': 'cat_ai',
    'klingai.com': 'cat_ai',
    'pika.art': 'cat_ai',
    'luma.ai': 'cat_ai',
    // Dev
    'github.com': 'cat_dev',
    'gitlab.com': 'cat_dev',
    'stackoverflow.com': 'cat_dev',
    'npmjs.com': 'cat_dev',
    'developer.mozilla.org': 'cat_dev',
    'dev.to': 'cat_dev',
    'codepen.io': 'cat_dev',
    'vercel.com': 'cat_dev',
    'netlify.com': 'cat_dev',
    'codesandbox.io': 'cat_dev',
    'replit.com': 'cat_dev',
    'bitbucket.org': 'cat_dev',
    'pypi.org': 'cat_dev',
    'crates.io': 'cat_dev',
    'docker.com': 'cat_dev',
    'cloud.google.com': 'cat_dev',
    'aws.amazon.com': 'cat_dev',
    'console.cloud.google.com': 'cat_dev',
    'firebase.google.com': 'cat_dev',
    'console.firebase.google.com': 'cat_dev',
    'heroku.com': 'cat_dev',
    'digitalocean.com': 'cat_dev',
    'supabase.com': 'cat_dev',
    'railway.app': 'cat_dev',
    // Social
    'twitter.com': 'cat_social',
    'x.com': 'cat_social',
    'facebook.com': 'cat_social',
    'instagram.com': 'cat_social',
    'linkedin.com': 'cat_social',
    'reddit.com': 'cat_social',
    'discord.com': 'cat_social',
    'weibo.com': 'cat_social',
    'zhihu.com': 'cat_social',
    'messenger.com': 'cat_social',
    'telegram.org': 'cat_social',
    'web.telegram.org': 'cat_social',
    'whatsapp.com': 'cat_social',
    'web.whatsapp.com': 'cat_social',
    'threads.net': 'cat_social',
    'mastodon.social': 'cat_social',
    'line.me': 'cat_social',
    'snapchat.com': 'cat_social',
    'pinterest.com': 'cat_social',
    'tumblr.com': 'cat_social',
    'xiaohongshu.com': 'cat_social',
    // Media
    'youtube.com': 'cat_media',
    'bilibili.com': 'cat_media',
    'netflix.com': 'cat_media',
    'spotify.com': 'cat_media',
    'douyin.com': 'cat_media',
    'tiktok.com': 'cat_media',
    'twitch.tv': 'cat_media',
    'vimeo.com': 'cat_media',
    'soundcloud.com': 'cat_media',
    'music.apple.com': 'cat_media',
    'music.youtube.com': 'cat_media',
    'podcasts.apple.com': 'cat_media',
    'disneyplus.com': 'cat_media',
    'hbomax.com': 'cat_media',
    'primevideo.com': 'cat_media',
    'iqiyi.com': 'cat_media',
    'youku.com': 'cat_media',
    // Design
    'figma.com': 'cat_design',
    'dribbble.com': 'cat_design',
    'behance.net': 'cat_design',
    'canva.com': 'cat_design',
    'sketch.com': 'cat_design',
    'adobe.com': 'cat_design',
    'coolors.co': 'cat_design',
    'fontawesome.com': 'cat_design',
    'fonts.google.com': 'cat_design',
    // Assets / Stock
    'unsplash.com': 'cat_assets',
    'pexels.com': 'cat_assets',
    'pixabay.com': 'cat_assets',
    'shutterstock.com': 'cat_assets',
    'istockphoto.com': 'cat_assets',
    'gettyimages.com': 'cat_assets',
    'stock.adobe.com': 'cat_assets',
    'depositphotos.com': 'cat_assets',
    'dreamstime.com': 'cat_assets',
    '123rf.com': 'cat_assets',
    'stocksnap.io': 'cat_assets',
    'burst.shopify.com': 'cat_assets',
    'freepik.com': 'cat_assets',
    'flaticon.com': 'cat_assets',
    'icons8.com': 'cat_assets',
    'iconfinder.com': 'cat_assets',
    'thenounproject.com': 'cat_assets',
    'vecteezy.com': 'cat_assets',
    'rawpixel.com': 'cat_assets',
    'kaboompics.com': 'cat_assets',
    'reshot.com': 'cat_assets',
    'mixkit.co': 'cat_assets',
    'videvo.net': 'cat_assets',
    'coverr.co': 'cat_assets',
    'artlist.io': 'cat_assets',
    'epidemicsound.com': 'cat_assets',
    'audiojungle.net': 'cat_assets',
    'envato.com': 'cat_assets',
    'elements.envato.com': 'cat_assets',
    'themeforest.net': 'cat_assets',
    'graphicriver.net': 'cat_assets',
    'videohive.net': 'cat_assets',
    'creative-market.com': 'cat_assets',
    'creativemarket.com': 'cat_assets',
    'motionarray.com': 'cat_assets',
    'storyblocks.com': 'cat_assets',
    'pond5.com': 'cat_assets',
    'stocksy.com': 'cat_assets',
    'alamy.com': 'cat_assets',
    'bigstockphoto.com': 'cat_assets',
    'vectorstock.com': 'cat_assets',
    'lottiefiles.com': 'cat_assets',
    'huaban.com': 'cat_assets',
    'zcool.com.cn': 'cat_assets',
    'nipic.com': 'cat_assets',
    'vcg.com': 'cat_assets',
    '699pic.com': 'cat_assets',
    'ibaotu.com': 'cat_assets',
    '588ku.com': 'cat_assets',
    'lovepik.com': 'cat_assets',
    // Shopping
    'amazon.com': 'cat_shopping',
    'taobao.com': 'cat_shopping',
    'jd.com': 'cat_shopping',
    'ebay.com': 'cat_shopping',
    'aliexpress.com': 'cat_shopping',
    'shopee.com': 'cat_shopping',
    'etsy.com': 'cat_shopping',
    'walmart.com': 'cat_shopping',
    'target.com': 'cat_shopping',
    'tmall.com': 'cat_shopping',
    'pdd.com': 'cat_shopping',
    // Tools
    'notion.so': 'cat_tools',
    'docs.google.com': 'cat_tools',
    'sheets.google.com': 'cat_tools',
    'slides.google.com': 'cat_tools',
    'drive.google.com': 'cat_tools',
    'trello.com': 'cat_tools',
    'airtable.com': 'cat_tools',
    'miro.com': 'cat_tools',
    'todoist.com': 'cat_tools',
    'evernote.com': 'cat_tools',
    'grammarly.com': 'cat_tools',
    'deepl.com': 'cat_tools',
    'translate.google.com': 'cat_tools',
    'wolframalpha.com': 'cat_tools',
    '1password.com': 'cat_tools',
    'lastpass.com': 'cat_tools',
    'bitwarden.com': 'cat_tools',
    'zapier.com': 'cat_tools',
    'ifttt.com': 'cat_tools',
    'chromewebstore.google.com': 'cat_tools',
    // Learn
    'coursera.org': 'cat_learn',
    'udemy.com': 'cat_learn',
    'wikipedia.org': 'cat_learn',
    'khanacademy.org': 'cat_learn',
    'edx.org': 'cat_learn',
    'medium.com': 'cat_learn',
    'arxiv.org': 'cat_learn',
    'scholar.google.com': 'cat_learn',
    'quora.com': 'cat_learn',
    'w3schools.com': 'cat_learn',
    'freecodecamp.org': 'cat_learn',
    'leetcode.com': 'cat_learn',
    'hackerrank.com': 'cat_learn',
    // Work
    'mail.google.com': 'cat_work',
    'outlook.com': 'cat_work',
    'outlook.office.com': 'cat_work',
    'slack.com': 'cat_work',
    'zoom.us': 'cat_work',
    'teams.microsoft.com': 'cat_work',
    'meet.google.com': 'cat_work',
    'calendar.google.com': 'cat_work',
    'asana.com': 'cat_work',
    'monday.com': 'cat_work',
    'jira.atlassian.com': 'cat_work',
    'confluence.atlassian.com': 'cat_work',
    'basecamp.com': 'cat_work',
    'clickup.com': 'cat_work',
    'linear.app': 'cat_work',
};

export function autoCategorize(domain: string): string {
    if (!domain) return 'cat_uncategorized';
    // 精确匹配
    if (DOMAIN_CATEGORY_MAP[domain]) return DOMAIN_CATEGORY_MAP[domain];
    // 子域匹配
    for (const [key, cat] of Object.entries(DOMAIN_CATEGORY_MAP)) {
        if (domain.endsWith('.' + key) || domain === key) return cat;
    }
    return 'cat_uncategorized';
}

// ────────── Import ──────────

/** 解析 Chrome JSON 格式书签 */
export function parseChromeJSON(raw: string): Partial<BookmarkNode>[] {
    const data: ChromeBookmarkFile = JSON.parse(raw);
    const results: Partial<BookmarkNode>[] = [];

    function walk(node: ChromeBookmarkNode, folderPath: string) {
        if (!node) return;
        if (node.type === 'url' && node.url) {
            const domain = extractDomain(node.url);
            results.push({
                type: 'url',
                name: node.name || node.url,
                url: node.url,
                favicon: faviconUrl(node.url),
                dateAdded: node.date_added ? chromeDateToMs(node.date_added) : Date.now(),
                domain,
                categoryId: autoCategorize(domain),
                tags: [],
                folderPath,
            });
        } else if (node.children) {
            const path = folderPath ? `${folderPath}/${node.name}` : node.name;
            node.children.forEach((c) => walk(c, path));
        }
    }

    if (data.roots) {
        walk(data.roots.bookmark_bar, '书签栏');
        walk(data.roots.other, '其他书签');
        walk(data.roots.synced, '移动设备书签');
    }
    return results;
}

/** 解析 Netscape HTML 格式书签 */
export function parseBookmarkHTML(raw: string): Partial<BookmarkNode>[] {
    const results: Partial<BookmarkNode>[] = [];
    const re = /<a\s+[^>]*href\s*=\s*["']([^"']+)["'][^>]*(?:add_date\s*=\s*["'](\d+)["'])?[^>]*>(.*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
        const url = m[1];
        const addDate = m[2] ? parseInt(m[2], 10) * 1000 : Date.now();
        const name = m[3].replace(/<[^>]+>/g, '').trim();
        if (url && !url.startsWith('javascript:')) {
            const domain = extractDomain(url);
            results.push({
                type: 'url',
                name: name || url,
                url,
                favicon: faviconUrl(url),
                dateAdded: addDate,
                domain,
                categoryId: autoCategorize(domain),
                tags: [],
            });
        }
    }
    return results;
}

function chromeDateToMs(chromeDate: string): number {
    // Chrome 使用 1601-01-01 起的微秒数
    const CHROME_EPOCH_OFFSET = 11644473600000n;
    try {
        const n = BigInt(chromeDate);
        return Number(n / 1000n - CHROME_EPOCH_OFFSET);
    } catch {
        return Date.now();
    }
}

// ────────── Export ──────────

export function exportAsJSON(list: BookmarkNode[]): string {
    return JSON.stringify(list, null, 2);
}

export function exportAsHTML(list: BookmarkNode[]): string {
    const lines: string[] = [
        '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
        '<!-- This is an automatically generated file. -->',
        '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
        '<TITLE>Bookmarks</TITLE>',
        '<H1>Bookmarks</H1>',
        '<DL><p>',
    ];
    for (const b of list) {
        const ts = Math.floor((b.dateAdded || Date.now()) / 1000);
        lines.push(`    <DT><A HREF="${b.url || ''}" ADD_DATE="${ts}">${b.name}</A>`);
    }
    lines.push('</DL><p>');
    return lines.join('\n');
}

export function exportAsCSV(list: BookmarkNode[]): string {
    const header = '名称,URL,域名,分类,标签,添加日期,备注';
    const rows = list.map((b) => {
        const date = b.dateAdded ? new Date(b.dateAdded).toISOString().split('T')[0] : '';
        return `"${(b.name || '').replace(/"/g, '""')}","${b.url || ''}","${b.domain || ''}","${b.categoryId || ''}","${(b.tags || []).join(';')}","${date}","${(b.note || '').replace(/"/g, '""')}"`;
    });
    return [header, ...rows].join('\n');
}

function sanitizeSheetText(input: string): string {
    return (input || '').replace(/\r?\n/g, ' ').replace(/\t/g, ' ').replace(/"/g, '""');
}

function toSheetHyperlinkCell(bookmark: BookmarkNode): string {
    const rawUrl = (bookmark.url || '').trim();
    if (!rawUrl) return '';
    const title = sanitizeSheetText((bookmark.name || '').trim() || rawUrl);
    const url = sanitizeSheetText(rawUrl);
    return `=HYPERLINK("${url}","${title}")`;
}

/**
 * 导出“按分类分列”的 TSV（可直接粘贴到 Google Sheets）
 * - 第一行：分类名称
 * - 后续行：对应分类下的超链接公式（每格一个书签）
 */
export function exportAsCategoryColumnsTSV(list: BookmarkNode[], categories: Category[]): string {
    if (!list.length) return '';

    const categoryById = new Map<string, Category>();
    categories.forEach((c) => categoryById.set(c.id, c));

    const grouped = new Map<string, BookmarkNode[]>();
    const pushToGroup = (name: string, b: BookmarkNode) => {
        if (!grouped.has(name)) grouped.set(name, []);
        grouped.get(name)!.push(b);
    };

    for (const b of list) {
        const cid = b.categoryId || 'cat_uncategorized';
        const cat = categoryById.get(cid);
        const cname = cat?.name || (cid === 'cat_all' ? '全部书签' : cid || '未分类');
        pushToGroup(cname, b);
    }

    const orderedKnown = [...categories]
        .filter((c) => c.id !== 'cat_all' && grouped.has(c.name))
        .sort((a, b) => a.order - b.order)
        .map((c) => c.name);
    const extras = [...grouped.keys()].filter((name) => !orderedKnown.includes(name)).sort((a, b) => a.localeCompare(b));
    const columns = [...orderedKnown, ...extras];
    if (!columns.length) return '';

    const maxRows = columns.reduce((mx, col) => Math.max(mx, grouped.get(col)?.length || 0), 0);
    const matrix: string[][] = [columns];

    for (let row = 0; row < maxRows; row++) {
        const rowCells = columns.map((col) => {
            const b = grouped.get(col)?.[row];
            return b ? toSheetHyperlinkCell(b) : '';
        });
        matrix.push(rowCells);
    }

    return matrix.map((r) => r.join('\t')).join('\n');
}

// ────────── Duplicate detection ──────────

export function findDuplicates(list: BookmarkNode[]): Map<string, BookmarkNode[]> {
    const urlMap = new Map<string, BookmarkNode[]>();
    for (const b of list) {
        if (!b.url) continue;
        const key = b.url.replace(/\/$/, '').toLowerCase();
        if (!urlMap.has(key)) urlMap.set(key, []);
        urlMap.get(key)!.push(b);
    }
    // 只保留重复的
    const result = new Map<string, BookmarkNode[]>();
    for (const [url, nodes] of urlMap) {
        if (nodes.length > 1) result.set(url, nodes);
    }
    return result;
}

// ────────── Dead Link Check ──────────

export async function checkLink(url: string, timeout = 8000): Promise<boolean> {
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        const resp = await fetch(url, {
            method: 'HEAD',
            mode: 'no-cors',
            signal: controller.signal,
        });
        clearTimeout(timer);
        return resp.ok || resp.type === 'opaque'; // no-cors always returns opaque
    } catch {
        return false;
    }
}

// ────────── Category CRUD ──────────

export function addCategory(input: Partial<Category>): Category {
    const list = readCategories();
    const cat: Category = {
        id: nextId(),
        name: input.name || '新分类',
        icon: input.icon || '📁',
        color: input.color || '#6366f1',
        parentId: input.parentId ?? null,
        pinned: !!input.pinned,
        order: list.length,
    };
    list.push(cat);
    writeCategories(list);
    return cat;
}

export function updateCategory(id: string, patch: Partial<Category>) {
    const list = readCategories();
    const idx = list.findIndex((c) => c.id === id);
    if (idx === -1) return;
    list[idx] = { ...list[idx], ...patch };
    writeCategories(list);
}

export function deleteCategory(id: string) {
    // 不能删除 "全部" 和 "未分类"
    if (id === 'cat_all' || id === 'cat_uncategorized') return;
    const list = readCategories().filter((c) => c.id !== id);
    writeCategories(list);
    // 将属于此分类的书签移到未分类
    const bookmarks = readBookmarks();
    bookmarks.forEach((b) => {
        if (b.categoryId === id) b.categoryId = 'cat_uncategorized';
    });
    writeBookmarks(bookmarks);
}

// ────────── Get all unique tags / domains ──────────

export function getAllTags(list: BookmarkNode[]): { name: string; count: number }[] {
    const map = new Map<string, number>();
    for (const b of list) {
        for (const t of b.tags) {
            map.set(t, (map.get(t) || 0) + 1);
        }
    }
    return Array.from(map.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
}

export function getAllDomains(list: BookmarkNode[]): { name: string; count: number }[] {
    const map = new Map<string, number>();
    for (const b of list) {
        if (b.domain) {
            map.set(b.domain, (map.get(b.domain) || 0) + 1);
        }
    }
    return Array.from(map.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
}

// ────────── 收藏夹 ──────────

export function readCollections(): Collection[] {
    try {
        const raw = localStorage.getItem(STORAGE_KEY_COLLECTIONS);
        return raw ? JSON.parse(raw) : defaultCollections();
    } catch {
        return defaultCollections();
    }
}

export function writeCollections(list: Collection[]) {
    localStorage.setItem(STORAGE_KEY_COLLECTIONS, JSON.stringify(list));
    _persistToFile();
}

function defaultCollections(): Collection[] {
    return [
        { id: 'col_favorites', name: '我的收藏', icon: '⭐', color: '#f59e0b', order: 0 },
    ];
}

export function addCollection(input: Partial<Collection>): Collection {
    const list = readCollections();
    const col: Collection = {
        id: nextId(),
        name: input.name || '新收藏夹',
        icon: input.icon || '📌',
        color: input.color || '#6366f1',
        order: list.length,
    };
    list.push(col);
    writeCollections(list);
    return col;
}

export function updateCollection(id: string, patch: Partial<Collection>) {
    const list = readCollections();
    const idx = list.findIndex(c => c.id === id);
    if (idx === -1) return;
    list[idx] = { ...list[idx], ...patch };
    writeCollections(list);
}

export function deleteCollection(id: string) {
    const list = readCollections().filter(c => c.id !== id);
    writeCollections(list);
    // 同时从所有书签中移除该收藏夹引用
    const bookmarks = readBookmarks();
    let changed = false;
    for (const b of bookmarks) {
        if (b.collectionIds?.includes(id)) {
            b.collectionIds = b.collectionIds.filter(cid => cid !== id);
            changed = true;
        }
    }
    if (changed) writeBookmarks(bookmarks);
}

/** 切换书签是否属于某收藏夹 */
export function toggleBookmarkCollection(bookmarkId: string, collectionId: string): boolean {
    const list = readBookmarks();
    const bm = list.find(b => b.id === bookmarkId);
    if (!bm) return false;
    if (!bm.collectionIds) bm.collectionIds = [];
    const idx = bm.collectionIds.indexOf(collectionId);
    if (idx >= 0) {
        bm.collectionIds.splice(idx, 1);
    } else {
        bm.collectionIds.push(collectionId);
    }
    writeBookmarks(list);
    return idx < 0; // true = added, false = removed
}

/** 批量添加书签到收藏夹 */
export function batchAddToCollection(ids: string[], collectionId: string) {
    const list = readBookmarks();
    for (const b of list) {
        if (!ids.includes(b.id)) continue;
        if (!b.collectionIds) b.collectionIds = [];
        if (!b.collectionIds.includes(collectionId)) {
            b.collectionIds.push(collectionId);
        }
    }
    writeBookmarks(list);
}
