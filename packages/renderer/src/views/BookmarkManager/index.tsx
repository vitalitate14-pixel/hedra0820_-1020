/**
 * BookmarkManager – 书签管理器主视图
 * 集成到 Electron 应用的完整书签管理模块
 */
import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
    Layout, Input, Button, Space, Tag, Tooltip, Modal, Select, Dropdown,
    Checkbox, App, Empty, Spin, Badge, Popover, Divider, Typography,
    Switch, InputNumber, message as antdMessage, Progress, Segmented, DatePicker,
} from 'antd';
import {
    SearchOutlined, PlusOutlined, ImportOutlined, ExportOutlined,
    DeleteOutlined, EditOutlined, FolderOutlined, TagOutlined,
    LinkOutlined, CopyOutlined, CheckCircleOutlined, CloseCircleOutlined,
    QuestionCircleOutlined, StarOutlined, StarFilled,
    AppstoreOutlined, UnorderedListOutlined, ApartmentOutlined,
    FilterOutlined, SortAscendingOutlined, SortDescendingOutlined,
    WarningOutlined, CloudDownloadOutlined, SettingOutlined,
    ReloadOutlined, FolderAddOutlined, TagsOutlined, PushpinOutlined, PushpinFilled,
} from '@ant-design/icons';
import { Icon } from '@iconify/react';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

import type {
    BookmarkNode, BookmarkFilter, ViewMode, SortField, SortOrder, Collection, Category,
} from './types';
import * as store from './store';
import EmojiPicker from './EmojiPicker';
import './styles.less';

const { Sider, Content } = Layout;
const { Paragraph, Text } = Typography;
const { RangePicker } = DatePicker;

const DEFAULT_FILTER: BookmarkFilter = {
    search: '',
    tags: [],
    tagMode: 'any',
    categoryId: 'cat_all',
    domain: null,
    aliveStatus: 'all',
    dateRange: [null, null],
};

const BROWSER_FALLBACK_ICON: Record<string, string> = {
    Chrome: '🟢',
    'Chrome Canary': '🟡',
    Edge: '🔷',
    Brave: '🦁',
    Firefox: '🦊',
    Safari: '🔵',
    Arc: '🌈',
    Vivaldi: '🎨',
    Opera: '🔴',
    'Opera GX': '🎮',
    Yandex: '🟣',
    '📋 账号浏览器': '📋',
};

export default function BookmarkManager() {
    const { message: appMsg } = App.useApp();

    // ── Core State ──
    const [bookmarks, setBookmarks] = useState<BookmarkNode[]>(() => store.readBookmarks());
    const [categories, setCategories] = useState(() => store.readCategories());
    const [collections, setCollections] = useState<Collection[]>(() => store.readCollections());
    const [filter, setFilter] = useState<BookmarkFilter>({ ...DEFAULT_FILTER });
    const [viewMode, setViewMode] = useState<ViewMode>('card');
    const [sortField, setSortField] = useState<SortField>('dateAdded');
    const [sortOrder, setSortOrder] = useState<SortOrder>('desc');
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [loading, setLoading] = useState(false);
    const [activeCollectionId, setActiveCollectionId] = useState<string | null>(null);

    // ── UI State ──
    const [addModalOpen, setAddModalOpen] = useState(false);
    const [editingBookmark, setEditingBookmark] = useState<BookmarkNode | null>(null);
    const [addCategoryOpen, setAddCategoryOpen] = useState(false);
    const [editCategoryOpen, setEditCategoryOpen] = useState(false);
    const [editingCategory, setEditingCategory] = useState<Category | null>(null);
    const [addCollectionOpen, setAddCollectionOpen] = useState(false);
    const [importModalOpen, setImportModalOpen] = useState(false);
    const [browserImportOpen, setBrowserImportOpen] = useState(false);
    const [browserSources, setBrowserSources] = useState<any[]>([]);
    const [accountBrowserSources, setAccountBrowserSources] = useState<any[]>([]);
    const [browserSourcesLoading, setBrowserSourcesLoading] = useState(false);
    const [selectedBrowserSources, setSelectedBrowserSources] = useState<Set<string>>(new Set());
    const [browserImportTab, setBrowserImportTab] = useState<'system' | 'account'>('system');
    const [statsOpen, setStatsOpen] = useState(false);
    const [duplicateOpen, setDuplicateOpen] = useState(false);
    const [dupSelectedToDelete, setDupSelectedToDelete] = useState<Set<string>>(new Set());
    const [dupSourceFilter, setDupSourceFilter] = useState<string>('__all__');
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [batchTagOpen, setBatchTagOpen] = useState(false);
    const [batchCategoryOpen, setBatchCategoryOpen] = useState(false);
    const [linkCheckProgress, setLinkCheckProgress] = useState<{ done: number; total: number } | null>(null);

    // ── Form State ──
    const [formName, setFormName] = useState('');
    const [formUrl, setFormUrl] = useState('');
    const [formTags, setFormTags] = useState<string[]>([]);
    const [formCategory, setFormCategory] = useState('cat_uncategorized');
    const [formNote, setFormNote] = useState('');
    const [newCategoryName, setNewCategoryName] = useState('');
    const [newCategoryIcon, setNewCategoryIcon] = useState('📁');
    const [newCategoryColor, setNewCategoryColor] = useState('#6366f1');
    const [newCategoryParentId, setNewCategoryParentId] = useState<string | null>(null);
    const [newCollectionName, setNewCollectionName] = useState('');
    const [newCollectionIcon, setNewCollectionIcon] = useState('📌');
    const [newCollectionColor, setNewCollectionColor] = useState('#6366f1');
    const [batchTagsInput, setBatchTagsInput] = useState<string[]>([]);
    const [batchCategoryInput, setBatchCategoryInput] = useState<string>('cat_uncategorized');

    // ── Quick-add URL input ──
    const [quickUrl, setQuickUrl] = useState('');
    const quickInputRef = useRef<any>(null);

    // Sync changes to localStorage
    const reload = useCallback(() => {
        setBookmarks(store.readBookmarks());
        setCategories(store.readCategories());
        setCollections(store.readCollections());
    }, []);

    // ── 启动初始化：从文件恢复 → 增量同步 → 开始监听 ──
    useEffect(() => {
        let cancelled = false;
        let unsubscribe: (() => void) | null = null;

        (async () => {
            // 1. 从文件恢复数据
            await store.initStoreFromFile();
            if (cancelled) return;
            reload();

            // 2. 增量同步浏览器书签
            const added = await store.incrementalSync();
            if (cancelled) return;
            if (added > 0) {
                reload();
                appMsg.success(`自动同步：新增 ${added} 个书签`);
            }

            // 3. 开始监听浏览器书签文件变化
            await store.startBookmarkFileWatch();
        })();

        // 4. 监听主进程的书签文件变化通知
        const ipc = (window as any).IPC;
        if (ipc && ipc.on) {
            unsubscribe = ipc.on('bookmarkFileChanged', async () => {
                console.log('[BookmarkManager] Browser bookmarks changed, running incremental sync...');
                const added = await store.incrementalSync();
                if (!cancelled && added > 0) {
                    reload();
                    appMsg.info(`检测到浏览器书签变化，新增 ${added} 个书签`);
                }
            });
        }

        return () => {
            cancelled = true;
            store.stopBookmarkFileWatch();
            if (unsubscribe) unsubscribe();
        };
    }, [reload, appMsg]);

    // ── Computed ──
    const filteredBookmarks = useMemo(() => {
        let result = store.filterBookmarks(bookmarks, filter, { field: sortField, order: sortOrder });
        if (activeCollectionId) {
            result = result.filter(b => b.collectionIds?.includes(activeCollectionId));
        }
        return result;
    }, [bookmarks, filter, sortField, sortOrder, activeCollectionId]);

    const stats = useMemo(() => store.computeStats(bookmarks), [bookmarks]);
    const allTags = useMemo(() => store.getAllTags(bookmarks), [bookmarks]);
    const allDomains = useMemo(() => store.getAllDomains(bookmarks), [bookmarks]);
    const duplicates = useMemo(() => store.findDuplicates(bookmarks), [bookmarks]);
    const sortCategoriesByPinAndOrder = useCallback((a: Category, b: Category) => {
        if (a.id === 'cat_all') return -1;
        if (b.id === 'cat_all') return 1;
        const ap = !!a.pinned;
        const bp = !!b.pinned;
        if (ap !== bp) return ap ? -1 : 1;
        return (a.order || 0) - (b.order || 0);
    }, []);

    const rootCategories = useMemo(() => {
        const roots = categories.filter((c) => !c.parentId);
        return [...roots].sort(sortCategoriesByPinAndOrder);
    }, [categories, sortCategoriesByPinAndOrder]);

    const childCategoriesByParent = useMemo(() => {
        const map = new Map<string, Category[]>();
        for (const c of categories) {
            if (!c.parentId) continue;
            if (!map.has(c.parentId)) map.set(c.parentId, []);
            map.get(c.parentId)!.push(c);
        }
        for (const [pid, list] of map) {
            map.set(pid, [...list].sort(sortCategoriesByPinAndOrder));
        }
        return map;
    }, [categories, sortCategoriesByPinAndOrder]);

    // Category counts
    const categoryCounts = useMemo(() => {
        const map: Record<string, number> = { cat_all: bookmarks.length };
        for (const b of bookmarks) {
            const cid = b.categoryId || 'cat_uncategorized';
            map[cid] = (map[cid] || 0) + 1;
        }
        return map;
    }, [bookmarks]);

    // Selection helpers
    const isAllSelected = filteredBookmarks.length > 0 && filteredBookmarks.every((b) => selectedIds.has(b.id));
    const hasSelection = selectedIds.size > 0;

    const toggleSelect = useCallback((id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    }, []);

    const toggleSelectAll = useCallback(() => {
        if (isAllSelected) {
            setSelectedIds(new Set());
        } else {
            setSelectedIds(new Set(filteredBookmarks.map((b) => b.id)));
        }
    }, [isAllSelected, filteredBookmarks]);

    // ───────── Handlers ─────────

    // Quick add
    const handleQuickAdd = useCallback(() => {
        const url = quickUrl.trim();
        if (!url) return;
        let finalUrl = url;
        if (!/^https?:\/\//i.test(finalUrl)) finalUrl = 'https://' + finalUrl;
        try { new URL(finalUrl); } catch {
            appMsg.error('无效的 URL');
            return;
        }
        store.addBookmark({ url: finalUrl, name: finalUrl });
        reload();
        setQuickUrl('');
        appMsg.success('书签已添加');
    }, [quickUrl, reload, appMsg]);

    // Full add
    const handleAdd = useCallback(() => {
        if (!formUrl.trim()) {
            appMsg.warning('请输入 URL');
            return;
        }
        let finalUrl = formUrl.trim();
        if (!/^https?:\/\//i.test(finalUrl)) finalUrl = 'https://' + finalUrl;
        store.addBookmark({
            name: formName.trim() || finalUrl,
            url: finalUrl,
            tags: formTags,
            categoryId: formCategory,
            note: formNote,
        });
        reload();
        setAddModalOpen(false);
        setFormName(''); setFormUrl(''); setFormTags([]); setFormNote('');
        appMsg.success('书签已添加');
    }, [formName, formUrl, formTags, formCategory, formNote, reload, appMsg]);

    // Edit
    const handleEdit = useCallback(() => {
        if (!editingBookmark) return;
        store.updateBookmark(editingBookmark.id, {
            name: formName,
            url: formUrl,
            tags: formTags,
            categoryId: formCategory,
            note: formNote,
        });
        reload();
        setEditingBookmark(null);
        appMsg.success('已更新');
    }, [editingBookmark, formName, formUrl, formTags, formCategory, formNote, reload, appMsg]);

    const openEditModal = useCallback((b: BookmarkNode) => {
        setEditingBookmark(b);
        setFormName(b.name);
        setFormUrl(b.url || '');
        setFormTags(b.tags);
        setFormCategory(b.categoryId || 'cat_uncategorized');
        setFormNote(b.note || '');
    }, []);

    const deleteBookmarkFromBrowserSource = useCallback(async (b: BookmarkNode): Promise<{ ok: boolean; skipped: boolean; reason?: string }> => {
        if (!b.url) return { ok: false, skipped: false, reason: '书签 URL 为空' };
        if (!b.sourceBrowser && !b.sourceProfileDir) return { ok: true, skipped: true };
        try {
            const ipc = (window as any).IPC;
            const call = typeof ipc?.sendWithoutErrorPopup === 'function'
                ? ipc.sendWithoutErrorPopup.bind(ipc)
                : ipc.send.bind(ipc);
            const res = await call('deleteBookmarkInBrowserProfile', {
                url: b.url,
                name: b.name,
                browser: b.sourceBrowser,
                profileDir: b.sourceProfileDir,
                folderPath: b.folderPath,
            });
            if (res?.ok && Number(res?.removed || 0) > 0) {
                return { ok: true, skipped: false };
            }
            return { ok: false, skipped: false, reason: res?.reason || '未在来源浏览器中删除成功' };
        } catch (err: any) {
            return { ok: false, skipped: false, reason: err?.message || String(err) };
        }
    }, []);

    // Delete selected
    const handleDeleteSelected = useCallback(() => {
        if (selectedIds.size === 0) return;
        Modal.confirm({
            title: `确认删除 ${selectedIds.size} 个书签？`,
            content: '将尝试同时删除来源浏览器中的真实书签',
            okText: '删除',
            okType: 'danger',
            onOk: async () => {
                const selectedList = bookmarks.filter((x) => selectedIds.has(x.id));
                let sourceDeleted = 0;
                let sourceFailed = 0;

                for (const b of selectedList) {
                    const ret = await deleteBookmarkFromBrowserSource(b);
                    if (ret.ok && !ret.skipped) sourceDeleted++;
                    if (!ret.ok) sourceFailed++;
                }

                store.deleteBookmarks(Array.from(selectedIds));
                reload();
                setSelectedIds(new Set());

                if (sourceFailed > 0) {
                    appMsg.warning(`已删除 ${selectedList.length} 个书签（${sourceFailed} 个来源浏览器删除失败）`);
                } else if (sourceDeleted > 0) {
                    appMsg.success(`已从浏览器和管理器删除 ${selectedList.length} 个书签`);
                } else {
                    appMsg.success(`已删除 ${selectedList.length} 个书签`);
                }
            },
        });
    }, [selectedIds, bookmarks, deleteBookmarkFromBrowserSource, reload, appMsg]);

    // Import from file
    const handleImportFile = useCallback(() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.html,.htm,.json';
        input.onchange = async (e: any) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setLoading(true);
            try {
                const text = await file.text();
                let parsed: Partial<BookmarkNode>[];
                if (file.name.endsWith('.json')) {
                    parsed = store.parseChromeJSON(text);
                } else {
                    parsed = store.parseBookmarkHTML(text);
                }
                if (parsed.length === 0) {
                    appMsg.warning('未找到任何书签');
                    return;
                }
                // Dedup against existing
                const existing = new Set(bookmarks.map((b) => (b.url || '').replace(/\/$/, '').toLowerCase()));
                const fresh = parsed.filter((p) => !existing.has((p.url || '').replace(/\/$/, '').toLowerCase()));
                if (fresh.length === 0) {
                    appMsg.info('所有书签已存在，无需导入');
                    return;
                }
                store.addBookmarks(fresh);
                reload();
                appMsg.success(`成功导入 ${fresh.length} 个书签（跳过 ${parsed.length - fresh.length} 个重复）`);
            } catch (err: any) {
                appMsg.error('导入失败：' + (err?.message || err));
            } finally {
                setLoading(false);
            }
        };
        input.click();
    }, [bookmarks, reload, appMsg]);

    // Import from template (existing app bookmarks)
    const handleImportFromTemplate = useCallback(async () => {
        try {
            setLoading(true);
            const res = await (window as any).IPC.send('getPresetBookmarks');
            if (!res?.data) {
                appMsg.warning('没有找到模板书签');
                return;
            }
            const existing = new Set(bookmarks.map((b) => (b.url || '').replace(/\/$/, '').toLowerCase()));
            const results: Partial<BookmarkNode>[] = [];
            const walk = (node: any, folder: string) => {
                if (!node) return;
                if (node.type === 'url' && node.url) {
                    const domain = node.url ? (() => { try { return new URL(node.url).hostname.replace(/^www\./, ''); } catch { return ''; } })() : '';
                    if (!existing.has(node.url.replace(/\/$/, '').toLowerCase())) {
                        results.push({
                            type: 'url',
                            name: node.name || node.url,
                            url: node.url,
                            domain,
                            categoryId: store.autoCategorize(domain),
                            tags: [],
                            folderPath: folder,
                        });
                    }
                }
                if (node.children) {
                    const path = folder ? `${folder}/${node.name}` : node.name;
                    node.children.forEach((c: any) => walk(c, path));
                }
            };
            walk(res.data.roots?.bookmark_bar, '书签栏');
            walk(res.data.roots?.other, '其他');
            walk(res.data.roots?.synced, '移动设备');
            if (results.length === 0) {
                appMsg.info('模板中没有新书签');
                return;
            }
            store.addBookmarks(results);
            reload();
            appMsg.success(`从模板导入 ${results.length} 个书签`);
        } catch (err: any) {
            appMsg.error('导入失败：' + (err?.message || err));
        } finally {
            setLoading(false);
        }
    }, [bookmarks, reload, appMsg]);

    // Import from system browsers / account browsers
    const handleScanBrowsers = useCallback(async (tab: 'system' | 'account' = 'system') => {
        setBrowserImportOpen(true);
        setBrowserImportTab(tab);
        setBrowserSourcesLoading(true);
        setSelectedBrowserSources(new Set());
        try {
            const [sysSources, accSources] = await Promise.all([
                (window as any).IPC.send('scanSystemBrowserBookmarks'),
                (window as any).IPC.send('scanAccountBrowserBookmarks'),
            ]);
            setBrowserSources(sysSources || []);
            setAccountBrowserSources(accSources || []);
            // Auto-select all sources of the active tab
            const activeSources = tab === 'system' ? (sysSources || []) : (accSources || []);
            const allKeys = new Set<string>(activeSources.map((_: any, i: number) => `${tab}:${i}`));
            setSelectedBrowserSources(allKeys);
        } catch (err: any) {
            appMsg.error('扫描浏览器失败：' + (err?.message || err));
        } finally {
            setBrowserSourcesLoading(false);
        }
    }, [appMsg]);

    // When tab switches, re-select all sources of the new tab
    const handleBrowserTabChange = useCallback((tab: 'system' | 'account') => {
        setBrowserImportTab(tab);
        const sources = tab === 'system' ? browserSources : accountBrowserSources;
        const allKeys = new Set<string>(sources.map((_: any, i: number) => `${tab}:${i}`));
        setSelectedBrowserSources(allKeys);
    }, [browserSources, accountBrowserSources]);

    const handleImportFromBrowsers = useCallback(() => {
        if (selectedBrowserSources.size === 0) {
            appMsg.warning('请选择要导入的浏览器');
            return;
        }
        const existing = new Set(bookmarks.map((b) => (b.url || '').replace(/\/$/, '').toLowerCase()));
        const toImport: Partial<BookmarkNode>[] = [];

        for (const key of selectedBrowserSources) {
            const [tab, idxStr] = key.split(':');
            const sources = tab === 'system' ? browserSources : accountBrowserSources;
            const src = sources[Number(idxStr)];
            if (!src) continue;
            for (const bm of src.bookmarks) {
                const normalizedUrl = (bm.url || '').replace(/\/$/, '').toLowerCase();
                if (existing.has(normalizedUrl)) continue;
                existing.add(normalizedUrl);
                const domain = (() => { try { return new URL(bm.url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
                const profileLabel = src.accountEmail || src.profileName || (src.profile ? `${src.browser}/${src.profile}` : src.browser);
                toImport.push({
                    type: 'url',
                    name: bm.name || bm.url,
                    url: bm.url,
                    domain,
                    categoryId: store.autoCategorize(domain),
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

        if (toImport.length === 0) {
            appMsg.info('所有书签已存在，无需导入');
            return;
        }

        store.addBookmarks(toImport);
        reload();
        setBrowserImportOpen(false);
        appMsg.success(`成功导入 ${toImport.length} 个书签`);
    }, [selectedBrowserSources, browserSources, accountBrowserSources, bookmarks, reload, appMsg]);

    // Export
    const handleExport = useCallback((format: 'json' | 'html' | 'csv') => {
        const list = hasSelection
            ? bookmarks.filter((b) => selectedIds.has(b.id))
            : filteredBookmarks;
        let content: string, mime: string, ext: string;
        switch (format) {
            case 'json':
                content = store.exportAsJSON(list);
                mime = 'application/json'; ext = 'json';
                break;
            case 'html':
                content = store.exportAsHTML(list);
                mime = 'text/html'; ext = 'html';
                break;
            case 'csv':
                content = store.exportAsCSV(list);
                mime = 'text/csv'; ext = 'csv';
                break;
        }
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `bookmarks_${dayjs().format('YYYYMMDD_HHmmss')}.${ext}`;
        a.click();
        URL.revokeObjectURL(url);
        appMsg.success(`已导出 ${list.length} 个书签 (.${ext})`);
    }, [bookmarks, filteredBookmarks, selectedIds, hasSelection, appMsg]);

    // Copy for Google Sheets (category columns, one bookmark per cell)
    const handleCopyForGoogleSheets = useCallback(async () => {
        const list = hasSelection
            ? bookmarks.filter((b) => selectedIds.has(b.id))
            : filteredBookmarks;
        if (list.length === 0) {
            appMsg.warning('没有可复制的书签');
            return;
        }

        const tsv = store.exportAsCategoryColumnsTSV(list, categories);
        if (!tsv.trim()) {
            appMsg.warning('没有可复制的数据');
            return;
        }

        try {
            await navigator.clipboard.writeText(tsv);
            appMsg.success(`已复制 ${list.length} 个书签，可直接粘贴到 Google 表格`);
            return;
        } catch { }

        try {
            await (window as any).IPC.send('writeToClipboard', tsv);
            appMsg.success(`已复制 ${list.length} 个书签，可直接粘贴到 Google 表格`);
        } catch {
            appMsg.error('复制失败，请检查剪贴板权限');
        }
    }, [hasSelection, bookmarks, selectedIds, filteredBookmarks, categories, appMsg]);

    // Dead link check
    const handleCheckLinks = useCallback(async () => {
        const list = hasSelection
            ? bookmarks.filter((b) => selectedIds.has(b.id))
            : filteredBookmarks;
        if (list.length === 0) return;
        setLinkCheckProgress({ done: 0, total: list.length });
        let done = 0;
        const BATCH = 5;
        for (let i = 0; i < list.length; i += BATCH) {
            const batch = list.slice(i, i + BATCH);
            await Promise.all(
                batch.map(async (b) => {
                    if (!b.url) return;
                    const ok = await store.checkLink(b.url);
                    store.updateBookmark(b.id, { alive: ok });
                    done++;
                    setLinkCheckProgress({ done, total: list.length });
                }),
            );
        }
        reload();
        setLinkCheckProgress(null);
        appMsg.success('链接检测完成');
    }, [bookmarks, filteredBookmarks, selectedIds, hasSelection, reload, appMsg]);

    // Batch set category
    const handleBatchCategory = useCallback(() => {
        if (selectedIds.size === 0) return;
        store.batchSetCategory(Array.from(selectedIds), batchCategoryInput);
        reload();
        setSelectedIds(new Set());
        setBatchCategoryOpen(false);
        appMsg.success(`已移动 ${selectedIds.size} 个书签`);
    }, [selectedIds, batchCategoryInput, reload, appMsg]);

    // Batch add tags
    const handleBatchTags = useCallback(() => {
        if (selectedIds.size === 0 || batchTagsInput.length === 0) return;
        store.batchAddTags(Array.from(selectedIds), batchTagsInput);
        reload();
        setBatchTagOpen(false);
        appMsg.success(`已为 ${selectedIds.size} 个书签添加标签`);
    }, [selectedIds, batchTagsInput, reload, appMsg]);

    // Add category
    const handleAddCategory = useCallback(() => {
        if (!newCategoryName.trim()) { appMsg.warning('请输入分类名'); return; }
        store.addCategory({ name: newCategoryName.trim(), icon: newCategoryIcon, color: newCategoryColor, parentId: newCategoryParentId });
        reload();
        setAddCategoryOpen(false);
        setNewCategoryName(''); setNewCategoryIcon('📁'); setNewCategoryColor('#6366f1'); setNewCategoryParentId(null);
        appMsg.success('分类已创建');
    }, [newCategoryName, newCategoryIcon, newCategoryColor, newCategoryParentId, reload, appMsg]);

    // Edit category
    const openEditCategory = useCallback((cat: Category) => {
        setEditingCategory(cat);
        setNewCategoryName(cat.name);
        setNewCategoryIcon(cat.icon || '📁');
        setNewCategoryColor(cat.color || '#6366f1');
        setNewCategoryParentId(cat.parentId || null);
        setEditCategoryOpen(true);
    }, []);

    const handleSaveCategory = useCallback(() => {
        if (!editingCategory) return;
        if (!newCategoryName.trim()) { appMsg.warning('请输入分类名'); return; }
        store.updateCategory(editingCategory.id, {
            name: newCategoryName.trim(),
            icon: newCategoryIcon,
            color: newCategoryColor,
            parentId: newCategoryParentId,
        });
        reload();
        setEditCategoryOpen(false);
        setEditingCategory(null);
        setNewCategoryName(''); setNewCategoryIcon('📁'); setNewCategoryColor('#6366f1'); setNewCategoryParentId(null);
        appMsg.success('分类已更新');
    }, [editingCategory, newCategoryName, newCategoryIcon, newCategoryColor, newCategoryParentId, reload, appMsg]);

    const toggleCategoryPinned = useCallback((cat: Category) => {
        if (cat.id === 'cat_all') return;
        const nextPinned = !cat.pinned;
        store.updateCategory(cat.id, { pinned: nextPinned });
        reload();
        appMsg.success(nextPinned ? `已钉选「${cat.name}」` : `已取消钉选「${cat.name}」`);
    }, [reload, appMsg]);

    // Collections
    const handleAddCollection = useCallback(() => {
        if (!newCollectionName.trim()) { appMsg.warning('请输入收藏夹名'); return; }
        store.addCollection({ name: newCollectionName.trim(), icon: newCollectionIcon, color: newCollectionColor });
        reload();
        setAddCollectionOpen(false);
        setNewCollectionName(''); setNewCollectionIcon('📌'); setNewCollectionColor('#6366f1');
        appMsg.success('收藏夹已创建');
    }, [newCollectionName, newCollectionIcon, newCollectionColor, reload, appMsg]);

    const toggleFavorite = useCallback((bookmarkId: string, collectionId: string) => {
        store.toggleBookmarkCollection(bookmarkId, collectionId);
        reload();
    }, [reload]);

    // Collection counts
    const collectionCounts = useMemo(() => {
        const counts: Record<string, number> = {};
        for (const col of collections) {
            counts[col.id] = bookmarks.filter(b => b.collectionIds?.includes(col.id)).length;
        }
        return counts;
    }, [collections, bookmarks]);

    // Copy URL
    const copyUrl = useCallback((url: string) => {
        navigator.clipboard.writeText(url).then(() => appMsg.success('已复制'));
    }, [appMsg]);

    /** 在来源浏览器 profile 中打开书签 */
    const openInSourceBrowser = useCallback((b: BookmarkNode) => {
        if (!b.url) return;
        (window as any).IPC.send('openUrlInBrowserProfile', b.url, b.sourceBrowser, b.sourceProfileDir);
    }, []);

    const getSourceLabel = useCallback((b: BookmarkNode): string => (
        b.sourceProfile || b.tags.find(t => !!t?.trim()) || b.sourceBrowser || ''
    ), []);

    const getSourceFallbackIcon = useCallback((browser?: string): string => (
        BROWSER_FALLBACK_ICON[browser || ''] || '👤'
    ), []);

    const confirmDeleteBookmark = useCallback((b: BookmarkNode) => {
        Modal.confirm({
            title: `删除书签「${b.name}」？`,
            content: '将同时尝试删除来源浏览器中的真实书签',
            okText: '删除',
            okType: 'danger',
            onOk: async () => {
                const ret = await deleteBookmarkFromBrowserSource(b);
                store.deleteBookmarks([b.id]);
                reload();
                if (ret.skipped) {
                    appMsg.success('已从管理器删除');
                } else if (ret.ok) {
                    appMsg.success('已从浏览器和管理器删除');
                } else {
                    appMsg.warning(`已从管理器删除，但来源浏览器删除失败: ${ret.reason || '未知'}`);
                }
            },
        });
    }, [deleteBookmarkFromBrowserSource, reload, appMsg]);

    // Auto-categorize all uncategorized
    const handleAutoCategorize = useCallback(() => {
        const list = store.readBookmarks();
        let changed = 0;
        list.forEach((b) => {
            if (b.categoryId === 'cat_uncategorized' && b.domain) {
                const cat = store.autoCategorize(b.domain);
                if (cat !== 'cat_uncategorized') {
                    b.categoryId = cat;
                    changed++;
                }
            }
        });
        store.writeBookmarks(list);
        reload();
        appMsg.success(`自动分类了 ${changed} 个书签`);
    }, [reload, appMsg]);

    // Open duplicate management modal
    const handleOpenDuplicates = useCallback(() => {
        const dups = store.findDuplicates(bookmarks);
        if (dups.size === 0) {
            appMsg.info('没有找到重复书签');
            return;
        }
        // Default: select all except the earliest in each group for deletion
        const toDelete = new Set<string>();
        for (const [, nodes] of dups) {
            const sorted = [...nodes].sort((a, b) => (a.dateAdded || 0) - (b.dateAdded || 0));
            for (let i = 1; i < sorted.length; i++) {
                toDelete.add(sorted[i].id);
            }
        }
        setDupSelectedToDelete(toDelete);
        setDupSourceFilter('__all__');
        setDuplicateOpen(true);
    }, [bookmarks, appMsg]);

    // Get all unique sources from the current duplicates for filtering
    const dupSources = useMemo(() => {
        const srcSet = new Set<string>();
        for (const [, nodes] of duplicates) {
            for (const n of nodes) {
                srcSet.add(n.sourceProfile || n.tags?.[0] || '未知来源');
            }
        }
        return Array.from(srcSet).sort();
    }, [duplicates]);

    // Filtered duplicate groups
    const filteredDuplicates = useMemo(() => {
        if (dupSourceFilter === '__all__') return duplicates;
        const filtered = new Map<string, BookmarkNode[]>();
        for (const [url, nodes] of duplicates) {
            const matching = nodes.filter(n => (n.sourceProfile || n.tags?.[0] || '未知来源') === dupSourceFilter);
            // Only show groups where duplicates exist within this filter
            if (matching.length > 1) {
                filtered.set(url, matching);
            } else if (matching.length === 1) {
                // Show groups where this source's bookmark duplicates with another source
                const hasOther = nodes.some(n => (n.sourceProfile || n.tags?.[0] || '未知来源') !== dupSourceFilter);
                if (hasOther) filtered.set(url, nodes);
            }
        }
        return filtered;
    }, [duplicates, dupSourceFilter]);

    const handleConfirmDeleteDuplicates = useCallback(async () => {
        if (dupSelectedToDelete.size === 0) {
            appMsg.info('请选择要删除的重复项');
            return;
        }
        const targetSet = new Set(dupSelectedToDelete);
        const targets = bookmarks.filter((b) => targetSet.has(b.id));
        let sourceFailed = 0;

        for (const b of targets) {
            const ret = await deleteBookmarkFromBrowserSource(b);
            if (!ret.ok) sourceFailed++;
        }

        store.deleteBookmarks(Array.from(dupSelectedToDelete));
        reload();

        if (sourceFailed > 0) {
            appMsg.warning(`已删除 ${targets.length} 个重复书签（${sourceFailed} 个来源浏览器删除失败）`);
        } else {
            appMsg.success(`已删除 ${targets.length} 个重复书签`);
        }
        setDuplicateOpen(false);
    }, [dupSelectedToDelete, bookmarks, deleteBookmarkFromBrowserSource, reload, appMsg]);

    // ───────── Render Helpers ─────────

    const bookmarkContextMenu = useCallback((b: BookmarkNode) => ({
        items: [
            { key: 'open', label: '打开链接', icon: <LinkOutlined />, onClick: () => openInSourceBrowser(b) },
            { key: 'copy', label: '复制 URL', icon: <CopyOutlined />, onClick: () => copyUrl(b.url || '') },
            { key: 'edit', label: '编辑', icon: <EditOutlined />, onClick: () => openEditModal(b) },
            { type: 'divider' as const },
            {
                key: 'delete', label: '删除', icon: <DeleteOutlined />, danger: true,
                onClick: () => confirmDeleteBookmark(b),
            },
        ],
    }), [copyUrl, openEditModal, openInSourceBrowser, confirmDeleteBookmark]);

    // ───────── Render: Bookmark Card ─────────
    const renderBookmarkCard = useCallback((b: BookmarkNode) => {
        const isSelected = selectedIds.has(b.id);
        const cat = categories.find((c) => c.id === b.categoryId);
        const isFav = b.collectionIds?.includes('col_favorites');
        const sourceLabel = getSourceLabel(b);
        const sourceFallbackIcon = getSourceFallbackIcon(b.sourceBrowser);
        const displayName = (b.name || '').trim() || b.url || '未命名书签';
        const displayDomain = (b.domain || '').trim() || (b.url || '');
        return (
            <div
                key={b.id}
                className={`bm-card ${isSelected ? 'bm-card--selected' : ''} ${b.alive === false ? 'bm-card--dead' : ''}`}
            >
                <div className="bm-card__check">
                    <Checkbox checked={isSelected} onChange={() => toggleSelect(b.id)} />
                </div>
                {/* Favorite Star */}
                <span
                    title={isFav ? '取消收藏' : '收藏'}
                    className={`bm-card__star ${isFav ? 'bm-card__star--active' : ''}`}
                    onClick={(e) => { e.stopPropagation(); toggleFavorite(b.id, 'col_favorites'); }}
                >
                    {isFav ? <StarFilled /> : <StarOutlined />}
                </span>
                <Dropdown menu={bookmarkContextMenu(b)} trigger={['contextMenu']}>
                    <div className="bm-card__body" onDoubleClick={() => openInSourceBrowser(b)}>
                        {/* Header: Favicon + Title + URL */}
                        <div className="bm-card__header">
                            <img
                                className="bm-card__favicon"
                                src={b.favicon || `https://www.google.com/s2/favicons?domain=${b.domain}&sz=32`}
                                alt=""
                                onError={(e) => { (e.target as HTMLImageElement).src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="4" y="18" font-size="16">🔗</text></svg>'; }}
                            />
                            <div className="bm-card__title-wrap">
                                <div className="bm-card__title" title={displayName}>{displayName}</div>
                                <div className="bm-card__url" title={b.url}>{displayDomain}</div>
                            </div>
                            {b.alive === false && (
                                <CloseCircleOutlined className="bm-card__dead-icon" title="链接失效" />
                            )}
                            {b.alive === true && (
                                <CheckCircleOutlined className="bm-card__alive-icon" title="链接正常" />
                            )}
                        </div>

                        {/* Tags */}
                        {(b.tags.length > 0 || cat) && (
                            <div className="bm-card__meta">
                                {cat && cat.id !== 'cat_all' && (
                                    <Tag color={cat.color} className="bm-card__cat-tag">
                                        {cat.icon} {cat.name}
                                    </Tag>
                                )}
                                {b.tags.slice(0, 3).map((t) => (
                                    <Tag key={t} className="bm-card__tag">{t}</Tag>
                                ))}
                                {b.tags.length > 3 && <Tag>+{b.tags.length - 3}</Tag>}
                            </div>
                        )}

                        {/* Note */}
                        {b.note && (
                            <div className="bm-card__note">{b.note}</div>
                        )}

                        {/* Footer */}
                        <div className="bm-card__footer">
                            {/* Info layer: visible by default, hidden on hover */}
                            <div className="bm-card__footer-info">
                                <span className="bm-card__date">
                                    {b.dateAdded ? dayjs(b.dateAdded).fromNow() : ''}
                                </span>
                                {sourceLabel && (
                                    <div className="bm-card__footer-source" title={sourceLabel}>
                                        {b.sourceAvatar ? (
                                            <img src={b.sourceAvatar} alt="" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                                        ) : (
                                            <span className="bm-source-fallback">{sourceFallbackIcon}</span>
                                        )}
                                        <span>{sourceLabel}</span>
                                    </div>
                                )}
                            </div>
                            {/* Actions layer: hidden by default, visible on hover */}
                            <div className="bm-card__footer-actions">
                                <Button
                                    type="text"
                                    size="small"
                                    icon={<EditOutlined />}
                                    onClick={(e) => { e.stopPropagation(); openEditModal(b); }}
                                >编辑</Button>
                                <Button
                                    type="text"
                                    size="small"
                                    icon={<CopyOutlined />}
                                    onClick={(e) => { e.stopPropagation(); copyUrl(b.url || ''); }}
                                >复制</Button>
                                <Button
                                    type="text"
                                    size="small"
                                    icon={<LinkOutlined />}
                                    onClick={(e) => { e.stopPropagation(); openInSourceBrowser(b); }}
                                >打开</Button>
                                <Button
                                    type="text"
                                    size="small"
                                    danger
                                    icon={<DeleteOutlined />}
                                    onClick={(e) => { e.stopPropagation(); confirmDeleteBookmark(b); }}
                                >删除</Button>
                            </div>
                        </div>
                    </div>
                </Dropdown>
            </div>
        );
    }, [selectedIds, categories, toggleSelect, toggleFavorite, bookmarkContextMenu, openEditModal, openInSourceBrowser, copyUrl, getSourceLabel, getSourceFallbackIcon, confirmDeleteBookmark]);

    // ───────── Render: Bookmark List Item ─────────
    const renderBookmarkRow = useCallback((b: BookmarkNode) => {
        const isSelected = selectedIds.has(b.id);
        const cat = categories.find((c) => c.id === b.categoryId);
        const sourceLabel = getSourceLabel(b);
        const sourceFallbackIcon = getSourceFallbackIcon(b.sourceBrowser);
        const displayName = (b.name || '').trim() || b.url || '未命名书签';
        const displayDomain = (b.domain || '').trim() || (b.url || '');
        return (
            <Dropdown key={b.id} menu={bookmarkContextMenu(b)} trigger={['contextMenu']}>
                <div className={`bm-row ${isSelected ? 'bm-row--selected' : ''} ${b.alive === false ? 'bm-row--dead' : ''}`}>
                    <Checkbox className="bm-row__check" checked={isSelected} onChange={() => toggleSelect(b.id)} />
                    <img
                        className="bm-row__favicon"
                        src={b.favicon || `https://www.google.com/s2/favicons?domain=${b.domain}&sz=16`}
                        alt=""
                        onError={(e) => { (e.target as HTMLImageElement).src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="4" y="18" font-size="16">🔗</text></svg>'; }}
                    />
                    <div className="bm-row__name" title={displayName}>{displayName}</div>
                    <div className="bm-row__url" title={b.url}>{displayDomain}</div>
                    {cat && <Tag color={cat.color} className="bm-row__cat">{cat.icon} {cat.name}</Tag>}
                    {sourceLabel ? (
                        <div className="bm-row__source" title={sourceLabel}>
                            {b.sourceAvatar ? (
                                <img src={b.sourceAvatar} alt="" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                            ) : (
                                <span className="bm-source-fallback">{sourceFallbackIcon}</span>
                            )}
                            <span>{sourceLabel}</span>
                        </div>
                    ) : (
                        b.tags.slice(0, 2).map((t) => <Tag key={t} className="bm-row__tag">{t}</Tag>)
                    )}
                    {b.alive === false && <CloseCircleOutlined style={{ color: '#ef4444' }} />}
                    {b.alive === true && <CheckCircleOutlined style={{ color: '#10b981' }} />}
                    <span className="bm-row__date">{b.dateAdded ? dayjs(b.dateAdded).format('MM-DD HH:mm') : ''}</span>
                    <Space size={2} className="bm-row__actions">
                        <Button type="text" size="small" icon={<EditOutlined />} onClick={(e) => { e.stopPropagation(); openEditModal(b); }} />
                        <Button type="text" size="small" icon={<CopyOutlined />} onClick={(e) => { e.stopPropagation(); copyUrl(b.url || ''); }} />
                        <Button type="text" size="small" icon={<LinkOutlined />} onClick={(e) => { e.stopPropagation(); openInSourceBrowser(b); }} />
                        <Button type="text" size="small" danger icon={<DeleteOutlined />} onClick={(e) => { e.stopPropagation(); confirmDeleteBookmark(b); }} />
                    </Space>
                </div>
            </Dropdown>
        );
    }, [selectedIds, categories, toggleSelect, bookmarkContextMenu, openEditModal, openInSourceBrowser, copyUrl, getSourceLabel, getSourceFallbackIcon, confirmDeleteBookmark]);

    // ───────── Available tag options for forms ─────────
    const tagOptions = useMemo(() =>
        allTags.map((t) => ({ label: `${t.name} (${t.count})`, value: t.name })),
        [allTags]);

    // ───────── Main Render ─────────
    return (
        <Layout className="bm-layout">
            {/* ─── Sidebar ─── */}
            <Sider
                width={240}
                collapsedWidth={0}
                collapsible
                collapsed={sidebarCollapsed}
                onCollapse={setSidebarCollapsed}
                className="bm-sidebar"
                trigger={null}
            >
                <div className="bm-sidebar__inner">
                    {/* 分类列表 */}
                    <div className="bm-sidebar__section">
                        <div className="bm-sidebar__section-header">
                            <span>📂 分类</span>
                            <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => setAddCategoryOpen(true)} />
                        </div>
                        <div className="bm-sidebar__categories">
                            {rootCategories.map((cat) => (
                                <React.Fragment key={cat.id}>
                                    <div
                                        className={`bm-sidebar__cat-item ${filter.categoryId === cat.id ? 'bm-sidebar__cat-item--active' : ''}`}
                                        onClick={() => { setFilter((f) => ({ ...f, categoryId: cat.id })); setActiveCollectionId(null); }}
                                    >
                                        <span className="bm-sidebar__cat-icon">{cat.icon}</span>
                                        <span className="bm-sidebar__cat-name">{cat.name}</span>
                                        <Badge
                                            count={categoryCounts[cat.id] || 0}
                                            overflowCount={9999}
                                            showZero={false}
                                            className="bm-sidebar__cat-badge"
                                            style={{ backgroundColor: cat.color || '#6366f1' }}
                                        />
                                        {cat.id !== 'cat_all' && (
                                            <Button
                                                type="text"
                                                size="small"
                                                title={cat.pinned ? '取消钉选' : '钉选到顶部'}
                                                icon={cat.pinned ? <PushpinFilled /> : <PushpinOutlined />}
                                                className={`bm-sidebar__cat-pin ${cat.pinned ? 'bm-sidebar__cat-pin--active' : ''}`}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    toggleCategoryPinned(cat);
                                                }}
                                            />
                                        )}
                                        {cat.id !== 'cat_all' && cat.id !== 'cat_uncategorized' && (
                                            <>
                                                <Button
                                                    type="text"
                                                    size="small"
                                                    icon={<EditOutlined />}
                                                    className="bm-sidebar__cat-edit"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        openEditCategory(cat);
                                                    }}
                                                />
                                                <Button
                                                    type="text"
                                                    size="small"
                                                    danger
                                                    icon={<DeleteOutlined />}
                                                    className="bm-sidebar__cat-delete"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        Modal.confirm({
                                                            title: `删除分类「${cat.name}」？`,
                                                            content: '该分类下的书签将移入"未分类"',
                                                            onOk: () => { store.deleteCategory(cat.id); reload(); },
                                                        });
                                                    }}
                                                />
                                            </>
                                        )}
                                    </div>
                                    {/* 子分类 */}
                                    {(childCategoriesByParent.get(cat.id) || []).map(sub => (
                                        <div
                                            key={sub.id}
                                            className={`bm-sidebar__cat-item ${filter.categoryId === sub.id ? 'bm-sidebar__cat-item--active' : ''}`}
                                            style={{ paddingLeft: 28 }}
                                            onClick={() => { setFilter((f) => ({ ...f, categoryId: sub.id })); setActiveCollectionId(null); }}
                                        >
                                            <span className="bm-sidebar__cat-icon">{sub.icon}</span>
                                            <span className="bm-sidebar__cat-name">{sub.name}</span>
                                            <Badge
                                                count={categoryCounts[sub.id] || 0}
                                                overflowCount={9999}
                                                showZero={false}
                                                className="bm-sidebar__cat-badge"
                                                style={{ backgroundColor: sub.color || '#6366f1' }}
                                            />
                                            <Button
                                                type="text"
                                                size="small"
                                                title={sub.pinned ? '取消钉选' : '钉选到顶部'}
                                                icon={sub.pinned ? <PushpinFilled /> : <PushpinOutlined />}
                                                className={`bm-sidebar__cat-pin ${sub.pinned ? 'bm-sidebar__cat-pin--active' : ''}`}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    toggleCategoryPinned(sub);
                                                }}
                                            />
                                            <Button
                                                type="text"
                                                size="small"
                                                icon={<EditOutlined />}
                                                className="bm-sidebar__cat-edit"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    openEditCategory(sub);
                                                }}
                                            />
                                            <Button
                                                type="text"
                                                size="small"
                                                danger
                                                icon={<DeleteOutlined />}
                                                className="bm-sidebar__cat-delete"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    Modal.confirm({
                                                        title: `删除子分类「${sub.name}」？`,
                                                        content: '该分类下的书签将移入"未分类"',
                                                        onOk: () => { store.deleteCategory(sub.id); reload(); },
                                                    });
                                                }}
                                            />
                                        </div>
                                    ))}
                                </React.Fragment>
                            ))}
                        </div>
                    </div>

                    <Divider style={{ margin: '8px 0' }} />

                    {/* ⭐ 收藏夹 */}
                    <div className="bm-sidebar__section">
                        <div className="bm-sidebar__section-header">
                            <span>⭐ 收藏夹</span>
                            <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => setAddCollectionOpen(true)} />
                        </div>
                        <div className="bm-sidebar__collections">
                            {collections.map((col) => (
                                <div
                                    key={col.id}
                                    className={`bm-sidebar__col-item ${activeCollectionId === col.id ? 'bm-sidebar__col-item--active' : ''}`}
                                    onClick={() => {
                                        setActiveCollectionId(prev => prev === col.id ? null : col.id);
                                        setFilter(f => ({ ...f, categoryId: 'cat_all' }));
                                    }}
                                >
                                    <span className="bm-sidebar__col-icon">{col.icon}</span>
                                    <span className="bm-sidebar__col-name">{col.name}</span>
                                    <span className="bm-sidebar__col-count">{collectionCounts[col.id] || 0}</span>
                                    {col.id !== 'col_favorites' && (
                                        <Button
                                            type="text"
                                            size="small"
                                            danger
                                            icon={<DeleteOutlined />}
                                            className="bm-sidebar__col-delete"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                Modal.confirm({
                                                    title: `删除收藏夹「${col.name}」？`,
                                                    content: '书签不会被删除，只会从该收藏夹中移除',
                                                    onOk: () => { store.deleteCollection(col.id); reload(); if (activeCollectionId === col.id) setActiveCollectionId(null); },
                                                });
                                            }}
                                        />
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>

                    <Divider style={{ margin: '8px 0' }} />

                    {/* 热门标签 */}
                    <div className="bm-sidebar__section">
                        <div className="bm-sidebar__section-header">
                            <span>🏷️ 标签</span>
                        </div>
                        <div className="bm-sidebar__tags">
                            {allTags.slice(0, 20).map((t) => (
                                <Tag
                                    key={t.name}
                                    className={`bm-sidebar__tag ${filter.tags.includes(t.name) ? 'bm-sidebar__tag--active' : ''}`}
                                    onClick={() => {
                                        setFilter((f) => {
                                            const tags = f.tags.includes(t.name)
                                                ? f.tags.filter((x) => x !== t.name)
                                                : [...f.tags, t.name];
                                            return { ...f, tags };
                                        });
                                    }}
                                >
                                    {t.name} <span className="bm-sidebar__tag-count">{t.count}</span>
                                </Tag>
                            ))}
                            {allTags.length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>暂无标签</Text>}
                        </div>
                    </div>

                    <Divider style={{ margin: '8px 0' }} />

                    {/* 热门域名 */}
                    <div className="bm-sidebar__section">
                        <div className="bm-sidebar__section-header">
                            <span>🌐 域名</span>
                        </div>
                        <div className="bm-sidebar__domains">
                            {allDomains.slice(0, 15).map((d) => (
                                <div
                                    key={d.name}
                                    className={`bm-sidebar__domain-item ${filter.domain === d.name ? 'bm-sidebar__domain-item--active' : ''}`}
                                    onClick={() => setFilter((f) => ({ ...f, domain: f.domain === d.name ? null : d.name }))}
                                >
                                    <img
                                        src={`https://www.google.com/s2/favicons?domain=${d.name}&sz=16`}
                                        alt="" className="bm-sidebar__domain-icon"
                                    />
                                    <span className="bm-sidebar__domain-name">{d.name}</span>
                                    <span className="bm-sidebar__domain-count">{d.count}</span>
                                </div>
                            ))}
                            {allDomains.length === 0 && <Text type="secondary" style={{ fontSize: 12 }}>暂无数据</Text>}
                        </div>
                    </div>

                    <Divider style={{ margin: '8px 0' }} />

                    {/* 统计 */}
                    <div className="bm-sidebar__section bm-sidebar__stats">
                        <div className="bm-sidebar__stat-row">
                            <span>📊 总书签</span>
                            <strong>{stats.total}</strong>
                        </div>
                        <div className="bm-sidebar__stat-row">
                            <span>📂 分类数</span>
                            <strong>{stats.categories}</strong>
                        </div>
                        <div className="bm-sidebar__stat-row">
                            <span>🏷️ 标签数</span>
                            <strong>{stats.tags}</strong>
                        </div>
                        <div className="bm-sidebar__stat-row">
                            <span>🌐 域名数</span>
                            <strong>{stats.domains}</strong>
                        </div>
                        {duplicates.size > 0 && (
                            <div className="bm-sidebar__stat-row bm-sidebar__stat-row--warn">
                                <span>⚠️ 重复</span>
                                <strong>{duplicates.size} 组</strong>
                            </div>
                        )}
                    </div>
                </div>
            </Sider>

            {/* ─── Main Content ─── */}
            <Content className="bm-content">
                {/* ─── Compact Single-Row Header ─── */}
                <div className="bm-header">
                    <div className="bm-header__row">
                        <div className="bm-header__left">
                            {!sidebarCollapsed ? null : (
                                <Button
                                    type="text"
                                    icon={<Icon icon="mdi:menu" width={18} />}
                                    onClick={() => setSidebarCollapsed(false)}
                                    size="small"
                                />
                            )}
                            <Input.Search
                                placeholder="搜索书签..."
                                allowClear
                                value={filter.search}
                                onChange={(e) => setFilter((f) => ({ ...f, search: e.target.value }))}
                                style={{ width: 160 }}
                                size="small"
                            />
                            <Checkbox
                                checked={isAllSelected && filteredBookmarks.length > 0}
                                indeterminate={hasSelection && !isAllSelected}
                                onChange={toggleSelectAll}
                                style={{ marginLeft: 4 }}
                            >
                                {hasSelection ? `${selectedIds.size}` : '全'}
                            </Checkbox>
                            {hasSelection && (
                                <>
                                    <Button size="small" icon={<FolderOutlined />} onClick={() => setBatchCategoryOpen(true)} />
                                    <Button size="small" icon={<TagsOutlined />} onClick={() => setBatchTagOpen(true)} />
                                    <Button size="small" danger icon={<DeleteOutlined />} onClick={handleDeleteSelected} />
                                </>
                            )}
                        </div>
                        <div className="bm-header__right">
                            <Segmented
                                value={viewMode}
                                onChange={(v) => setViewMode(v as ViewMode)}
                                options={[
                                    { value: 'card', icon: <AppstoreOutlined /> },
                                    { value: 'list', icon: <UnorderedListOutlined /> },
                                ]}
                                size="small"
                            />
                            <Select
                                value={sortField}
                                onChange={setSortField}
                                size="small"
                                style={{ width: 72 }}
                                options={[
                                    { value: 'dateAdded', label: '时间' },
                                    { value: 'name', label: '名称' },
                                    { value: 'domain', label: '域名' },
                                ]}
                            />
                            <Button
                                type="text"
                                size="small"
                                icon={sortOrder === 'asc' ? <SortAscendingOutlined /> : <SortDescendingOutlined />}
                                onClick={() => setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))}
                            />
                            <Popover
                                trigger="click"
                                placement="bottomRight"
                                content={
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: 280 }}>
                                        <Input.Search
                                            ref={quickInputRef}
                                            placeholder="快速添加 URL..."
                                            enterButton={<PlusOutlined />}
                                            value={quickUrl}
                                            onChange={(e) => setQuickUrl(e.target.value)}
                                            onSearch={handleQuickAdd}
                                            size="small"
                                        />
                                        <RangePicker
                                            size="small"
                                            allowClear
                                            format="YYYY-MM-DD"
                                            placeholder={['开始日期', '结束日期']}
                                            value={[
                                                filter.dateRange[0] ? dayjs(filter.dateRange[0]) : null,
                                                filter.dateRange[1] ? dayjs(filter.dateRange[1]) : null,
                                            ]}
                                            onChange={(_, dateStrings) => {
                                                setFilter((f) => ({
                                                    ...f,
                                                    dateRange: [
                                                        dateStrings?.[0] || null,
                                                        dateStrings?.[1] || null,
                                                    ],
                                                }));
                                            }}
                                        />
                                    </div>
                                }
                            >
                                <Button size="small" type="text" icon={<Icon icon="mdi:filter-outline" width={16} />} />
                            </Popover>
                            <Dropdown menu={{
                                items: [
                                    { key: 'browsers', label: '🌐 从系统浏览器导入', icon: <ImportOutlined />, onClick: () => handleScanBrowsers('system') },
                                    { key: 'accounts', label: '📋 从账号浏览器导入', icon: <ImportOutlined />, onClick: () => handleScanBrowsers('account') },
                                    { type: 'divider' as const },
                                    { key: 'file', label: '从文件导入 (HTML/JSON)', icon: <ImportOutlined />, onClick: handleImportFile },
                                    { key: 'template', label: '从模板书签导入', icon: <CloudDownloadOutlined />, onClick: handleImportFromTemplate },
                                ],
                            }}>
                                <Button size="small" icon={<ImportOutlined />}>导入</Button>
                            </Dropdown>
                            <Dropdown menu={{
                                items: [
                                    { key: 'json', label: '导出 JSON', onClick: () => handleExport('json') },
                                    { key: 'html', label: '导出 HTML', onClick: () => handleExport('html') },
                                    { key: 'csv', label: '导出 CSV', onClick: () => handleExport('csv') },
                                    { type: 'divider' as const },
                                    { key: 'gsheet-copy', label: '复制到 Google 表格', onClick: handleCopyForGoogleSheets },
                                ],
                            }}>
                                <Button size="small" icon={<ExportOutlined />}>导出</Button>
                            </Dropdown>
                            <Button size="small" icon={<PlusOutlined />} type="primary" onClick={() => {
                                setFormName(''); setFormUrl(''); setFormTags([]); setFormNote('');
                                setFormCategory('cat_uncategorized');
                                setAddModalOpen(true);
                            }}>
                                添加
                            </Button>
                            <Dropdown menu={{
                                items: [
                                    { key: 'autocat', label: '智能分类', icon: <FolderAddOutlined />, onClick: handleAutoCategorize },
                                    { key: 'dedup', label: `去重${duplicates.size > 0 ? ` (${duplicates.size})` : ''}`, icon: <WarningOutlined />, onClick: handleOpenDuplicates },
                                    { key: 'check', label: '检测死链', icon: <LinkOutlined />, onClick: handleCheckLinks },
                                ],
                            }}>
                                <Button size="small" icon={<SettingOutlined />} />
                            </Dropdown>
                        </div>
                    </div>
                </div>

                {/* Active filters */}
                {(filter.tags.length > 0 || filter.domain || filter.aliveStatus !== 'all' || filter.dateRange[0] || filter.dateRange[1]) && (
                    <div className="bm-active-filters">
                        {filter.tags.map((t) => (
                            <Tag
                                key={t}
                                closable
                                onClose={() => setFilter((f) => ({ ...f, tags: f.tags.filter((x) => x !== t) }))}
                            >
                                🏷️ {t}
                            </Tag>
                        ))}
                        {filter.domain && (
                            <Tag closable onClose={() => setFilter((f) => ({ ...f, domain: null }))}>
                                🌐 {filter.domain}
                            </Tag>
                        )}
                        {filter.aliveStatus !== 'all' && (
                            <Tag closable onClose={() => setFilter((f) => ({ ...f, aliveStatus: 'all' }))}>
                                🔗 {filter.aliveStatus === 'alive' ? '正常' : filter.aliveStatus === 'dead' ? '失效' : '未检测'}
                            </Tag>
                        )}
                        {(filter.dateRange[0] || filter.dateRange[1]) && (
                            <Tag closable onClose={() => setFilter((f) => ({ ...f, dateRange: [null, null] }))}>
                                📅 {filter.dateRange[0] || '不限'} ~ {filter.dateRange[1] || '不限'}
                            </Tag>
                        )}
                        <Button type="link" size="small" onClick={() => setFilter({ ...DEFAULT_FILTER })}>
                            清除全部筛选
                        </Button>
                    </div>
                )}

                {/* Link check progress */}
                {linkCheckProgress && (
                    <div className="bm-progress">
                        <Progress
                            percent={Math.round((linkCheckProgress.done / linkCheckProgress.total) * 100)}
                            size="small"
                            format={() => `${linkCheckProgress.done}/${linkCheckProgress.total}`}
                        />
                    </div>
                )}

                {/* Bookmark Grid / List */}
                <Spin spinning={loading}>
                    {filteredBookmarks.length === 0 ? (
                        <div className="bm-empty">
                            <Empty
                                description={
                                    bookmarks.length === 0
                                        ? '还没有书签，点击"导入"或"添加"开始收集'
                                        : '没有匹配的书签'
                                }
                            />
                            {bookmarks.length === 0 && (
                                <Space style={{ marginTop: 16 }}>
                                    <Button type="primary" icon={<ImportOutlined />} onClick={handleImportFile}>
                                        从文件导入
                                    </Button>
                                    <Button icon={<CloudDownloadOutlined />} onClick={handleImportFromTemplate}>
                                        从应用模板导入
                                    </Button>
                                </Space>
                            )}
                        </div>
                    ) : (
                        <>
                            <div className="bm-count-bar">
                                显示 {filteredBookmarks.length} / {bookmarks.length} 个书签
                            </div>
                            <div className={viewMode === 'card' ? 'bm-grid' : 'bm-list'}>
                                {filteredBookmarks.map((b) =>
                                    viewMode === 'card' ? renderBookmarkCard(b) : renderBookmarkRow(b),
                                )}
                            </div>
                        </>
                    )}
                </Spin>
            </Content>

            {/* ─── Modals ─── */}

            {/* Add / Edit modal */}
            <Modal
                open={addModalOpen || !!editingBookmark}
                title={editingBookmark ? '编辑书签' : '添加书签'}
                onOk={editingBookmark ? handleEdit : handleAdd}
                onCancel={() => { setAddModalOpen(false); setEditingBookmark(null); }}
                okText={editingBookmark ? '保存' : '添加'}
                cancelText="取消"
                width={520}
            >
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <div>
                        <Text type="secondary">URL</Text>
                        <Input
                            placeholder="https://example.com"
                            value={formUrl}
                            onChange={(e) => setFormUrl(e.target.value)}
                            onBlur={() => {
                                // 自动填充名称
                                if (!formName && formUrl) {
                                    try {
                                        const u = new URL(formUrl.startsWith('http') ? formUrl : 'https://' + formUrl);
                                        setFormName(u.hostname);
                                    } catch { }
                                }
                            }}
                        />
                    </div>
                    <div>
                        <Text type="secondary">名称</Text>
                        <Input placeholder="书签名称" value={formName} onChange={(e) => setFormName(e.target.value)} />
                    </div>
                    <div>
                        <Text type="secondary">分类</Text>
                        <Select
                            style={{ width: '100%' }}
                            value={formCategory}
                            onChange={setFormCategory}
                            options={categories.filter((c) => c.id !== 'cat_all').map((c) => ({
                                value: c.id,
                                label: `${c.icon} ${c.name}`,
                            }))}
                        />
                    </div>
                    <div>
                        <Text type="secondary">标签</Text>
                        <Select
                            mode="tags"
                            style={{ width: '100%' }}
                            value={formTags}
                            onChange={setFormTags}
                            placeholder="输入或选择标签"
                            options={tagOptions}
                        />
                    </div>
                    <div>
                        <Text type="secondary">备注</Text>
                        <Input.TextArea
                            rows={2}
                            placeholder="可选备注..."
                            value={formNote}
                            onChange={(e) => setFormNote(e.target.value)}
                        />
                    </div>
                </Space>
            </Modal>

            {/* Add Category Modal */}
            <Modal
                open={addCategoryOpen}
                title="新建分类"
                onOk={handleAddCategory}
                onCancel={() => { setAddCategoryOpen(false); setNewCategoryParentId(null); }}
                okText="创建"
                width={480}
            >
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <div>
                        <Text type="secondary">分类名称</Text>
                        <Input value={newCategoryName} onChange={(e) => setNewCategoryName(e.target.value)} placeholder="例如：金融" />
                    </div>
                    <div>
                        <Text type="secondary">父分类（可选，创建子分类）</Text>
                        <Select
                            style={{ width: '100%' }}
                            value={newCategoryParentId}
                            onChange={setNewCategoryParentId}
                            allowClear
                            placeholder="无（顶级分类）"
                            options={categories
                                .filter(c => c.id !== 'cat_all' && c.id !== 'cat_uncategorized' && !c.parentId)
                                .map(c => ({ label: `${c.icon} ${c.name}`, value: c.id }))}
                        />
                    </div>
                    <div>
                        <Text type="secondary">图标 (Emoji)</Text>
                        <EmojiPicker value={newCategoryIcon} onChange={setNewCategoryIcon} />
                    </div>
                    <div>
                        <Text type="secondary">颜色</Text>
                        <Input type="color" value={newCategoryColor} onChange={(e) => setNewCategoryColor(e.target.value)} style={{ width: 80 }} />
                    </div>
                </Space>
            </Modal>

            {/* Edit Category Modal */}
            <Modal
                open={editCategoryOpen}
                title={`编辑分类「${editingCategory?.name || ''}」`}
                onOk={handleSaveCategory}
                onCancel={() => { setEditCategoryOpen(false); setEditingCategory(null); }}
                okText="保存"
                width={480}
            >
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <div>
                        <Text type="secondary">分类名称</Text>
                        <Input value={newCategoryName} onChange={(e) => setNewCategoryName(e.target.value)} />
                    </div>
                    <div>
                        <Text type="secondary">父分类</Text>
                        <Select
                            style={{ width: '100%' }}
                            value={newCategoryParentId}
                            onChange={setNewCategoryParentId}
                            allowClear
                            placeholder="无（顶级分类）"
                            options={categories
                                .filter(c => c.id !== 'cat_all' && c.id !== 'cat_uncategorized' && !c.parentId && c.id !== editingCategory?.id)
                                .map(c => ({ label: `${c.icon} ${c.name}`, value: c.id }))}
                        />
                    </div>
                    <div>
                        <Text type="secondary">图标 (Emoji)</Text>
                        <EmojiPicker value={newCategoryIcon} onChange={setNewCategoryIcon} />
                    </div>
                    <div>
                        <Text type="secondary">颜色</Text>
                        <Input type="color" value={newCategoryColor} onChange={(e) => setNewCategoryColor(e.target.value)} style={{ width: 80 }} />
                    </div>
                </Space>
            </Modal>

            {/* Add Collection Modal */}
            <Modal
                open={addCollectionOpen}
                title="新建收藏夹"
                onOk={handleAddCollection}
                onCancel={() => setAddCollectionOpen(false)}
                okText="创建"
                width={480}
            >
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <div>
                        <Text type="secondary">收藏夹名称</Text>
                        <Input value={newCollectionName} onChange={(e) => setNewCollectionName(e.target.value)} placeholder="例如：稍后阅读" />
                    </div>
                    <div>
                        <Text type="secondary">图标 (Emoji)</Text>
                        <EmojiPicker value={newCollectionIcon} onChange={setNewCollectionIcon} />
                    </div>
                    <div>
                        <Text type="secondary">颜色</Text>
                        <Input type="color" value={newCollectionColor} onChange={(e) => setNewCollectionColor(e.target.value)} style={{ width: 80 }} />
                    </div>
                </Space>
            </Modal>

            {/* Batch Category Modal */}
            <Modal
                open={batchCategoryOpen}
                title={`批量移动 ${selectedIds.size} 个书签到分类`}
                onOk={handleBatchCategory}
                onCancel={() => setBatchCategoryOpen(false)}
                okText="移动"
            >
                <Select
                    style={{ width: '100%' }}
                    value={batchCategoryInput}
                    onChange={setBatchCategoryInput}
                    options={categories.filter((c) => c.id !== 'cat_all').map((c) => ({
                        value: c.id,
                        label: `${c.icon} ${c.name}`,
                    }))}
                />
            </Modal>

            {/* Batch Tag Modal */}
            <Modal
                open={batchTagOpen}
                title={`为 ${selectedIds.size} 个书签添加标签`}
                onOk={handleBatchTags}
                onCancel={() => setBatchTagOpen(false)}
                okText="添加标签"
            >
                <Select
                    mode="tags"
                    style={{ width: '100%' }}
                    value={batchTagsInput}
                    onChange={setBatchTagsInput}
                    placeholder="输入新标签或选择已有标签"
                    options={tagOptions}
                />
            </Modal>

            {/* Browser Import Modal */}
            <Modal
                open={browserImportOpen}
                title={browserImportTab === 'system' ? '🌐 从系统浏览器导入书签' : '📋 从账号浏览器导入书签'}
                onOk={handleImportFromBrowsers}
                onCancel={() => setBrowserImportOpen(false)}
                okText={`导入选中 (${selectedBrowserSources.size} 个来源)`}
                cancelText="取消"
                width={640}
                okButtonProps={{ disabled: selectedBrowserSources.size === 0 || browserSourcesLoading }}
            >
                <div style={{ marginBottom: 12 }}>
                    <Segmented
                        value={browserImportTab}
                        onChange={(v) => handleBrowserTabChange(v as 'system' | 'account')}
                        options={[
                            { value: 'system', label: `🌐 系统浏览器 (${browserSources.length})` },
                            { value: 'account', label: `📋 账号浏览器 (${accountBrowserSources.length})` },
                        ]}
                        block
                    />
                </div>
                <Spin spinning={browserSourcesLoading}>
                    {(() => {
                        const activeSources = browserImportTab === 'system' ? browserSources : accountBrowserSources;
                        const tabKey = browserImportTab;

                        if (activeSources.length === 0 && !browserSourcesLoading) {
                            return <Empty description={tabKey === 'system' ? '未检测到已安装的浏览器书签' : '未检测到账号浏览器书签'} />;
                        }

                        const allSelected = activeSources.length > 0 && activeSources.every((_: any, i: number) => selectedBrowserSources.has(`${tabKey}:${i}`));

                        return (
                            <div style={{ maxHeight: 380, overflowY: 'auto' }}>
                                <div style={{ marginBottom: 8, fontSize: 12, color: 'var(--text-muted, #646A73)', display: 'flex', justifyContent: 'space-between' }}>
                                    <span>
                                        检测到 {activeSources.length} 个书签来源，共{' '}
                                        {activeSources.reduce((s: number, x: any) => s + x.bookmarkCount, 0)} 个书签
                                    </span>
                                    <a onClick={() => {
                                        if (allSelected) {
                                            setSelectedBrowserSources(new Set());
                                        } else {
                                            const allKeys = new Set<string>(activeSources.map((_: any, i: number) => `${tabKey}:${i}`));
                                            setSelectedBrowserSources(allKeys);
                                        }
                                    }} style={{ cursor: 'pointer', fontSize: 12 }}>
                                        {allSelected ? '取消全选' : '全选'}
                                    </a>
                                </div>
                                {activeSources.map((src: any, idx: number) => {
                                    const key = `${tabKey}:${idx}`;
                                    const checked = selectedBrowserSources.has(key);
                                    const browserIcons: Record<string, string> = {
                                        Chrome: '🟢', Safari: '🔵', Edge: '🔷', Brave: '🦁',
                                        Firefox: '🦊', Arc: '🌈', Vivaldi: '🎨', Opera: '🔴',
                                        'Chrome Canary': '🟡', 'Opera GX': '🎮', Yandex: '🟣',
                                        '📋 账号浏览器': '📋',
                                    };
                                    return (
                                        <div
                                            key={key}
                                            style={{
                                                display: 'flex', alignItems: 'center', gap: 10,
                                                padding: '8px 12px', borderRadius: 8, marginBottom: 4,
                                                background: checked ? 'var(--color-primary-weak, #EFF6FF)' : 'var(--color-bg-subtle, #F2F4F7)',
                                                border: `1px solid ${checked ? 'var(--color-primary-border, #BFDBFE)' : 'var(--color-border-weak, #EFF0F3)'}`,
                                                cursor: 'pointer',
                                                transition: 'all 0.15s',
                                            }}
                                            onClick={() => {
                                                setSelectedBrowserSources(prev => {
                                                    const n = new Set(prev);
                                                    if (n.has(key)) n.delete(key); else n.add(key);
                                                    return n;
                                                });
                                            }}
                                        >
                                            <Checkbox checked={checked} />
                                            {src.accountAvatar ? (
                                                <img
                                                    src={src.accountAvatar}
                                                    alt=""
                                                    style={{ width: 24, height: 24, borderRadius: '50%', flexShrink: 0, background: 'var(--color-bg-subtle, #F2F4F7)' }}
                                                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                                />
                                            ) : (
                                                <span style={{ fontSize: 18 }}>
                                                    {browserIcons[src.browser] || '🌐'}
                                                </span>
                                            )}
                                            <div style={{ flex: 1, minWidth: 0 }}>
                                                <div style={{ fontWeight: 500, fontSize: 13, color: 'var(--text-strong, #1F2329)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                    {tabKey === 'account' ? (src.accountEmail || src.profileName || src.profile) : src.browser}
                                                    {tabKey === 'system' && src.profileName && (
                                                        <span style={{ fontWeight: 400, opacity: 0.65, marginLeft: 6 }}>
                                                            ({src.profileName})
                                                        </span>
                                                    )}
                                                    {tabKey === 'system' && src.profile && !src.profileName && (
                                                        <span style={{ fontWeight: 400, opacity: 0.55, marginLeft: 6 }}>
                                                            {src.profile}
                                                        </span>
                                                    )}
                                                    {tabKey === 'account' && src.profileName && src.profileName !== src.accountEmail && (
                                                        <span style={{ fontWeight: 400, opacity: 0.65, marginLeft: 6 }}>
                                                            ({src.profileName})
                                                        </span>
                                                    )}
                                                </div>
                                                {src.accountEmail && (
                                                    <div style={{ fontSize: 11, color: 'var(--text-muted, #646A73)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                        {src.accountEmail}
                                                    </div>
                                                )}
                                            </div>
                                            <Badge
                                                count={src.bookmarkCount}
                                                overflowCount={99999}
                                                style={{
                                                    backgroundColor: checked ? '#2563EB' : '#94A3B8',
                                                    fontSize: 11,
                                                }}
                                            />
                                        </div>
                                    );
                                })}
                            </div>
                        );
                    })()}
                </Spin>
            </Modal>
            {/* ─── Duplicate Management Modal ─── */}
            <Modal
                open={duplicateOpen}
                title={`🔍 重复书签管理 — ${filteredDuplicates.size} 组重复`}
                onCancel={() => setDuplicateOpen(false)}
                width={780}
                okText={`删除选中 (${dupSelectedToDelete.size} 项)`}
                okType="danger"
                okButtonProps={{ disabled: dupSelectedToDelete.size === 0 }}
                cancelText="取消"
                onOk={handleConfirmDeleteDuplicates}
            >
                {/* Toolbar: source filter + quick actions */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12, color: 'var(--text-muted, #646A73)' }}>筛选来源：</span>
                    <Select
                        value={dupSourceFilter}
                        onChange={setDupSourceFilter}
                        style={{ minWidth: 200 }}
                        size="small"
                        options={[
                            { value: '__all__', label: `全部来源 (${duplicates.size} 组)` },
                            ...dupSources.map(s => ({ value: s, label: s })),
                        ]}
                    />
                    <div style={{ flex: 1 }} />
                    <Button
                        size="small"
                        onClick={() => {
                            // Auto-select: keep earliest, delete rest
                            const toDelete = new Set<string>();
                            for (const [, nodes] of filteredDuplicates) {
                                const sorted = [...nodes].sort((a, b) => (a.dateAdded || 0) - (b.dateAdded || 0));
                                for (let i = 1; i < sorted.length; i++) toDelete.add(sorted[i].id);
                            }
                            setDupSelectedToDelete(toDelete);
                        }}
                    >
                        保留最早
                    </Button>
                    <Button
                        size="small"
                        onClick={() => {
                            // Auto-select: keep latest, delete rest
                            const toDelete = new Set<string>();
                            for (const [, nodes] of filteredDuplicates) {
                                const sorted = [...nodes].sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
                                for (let i = 1; i < sorted.length; i++) toDelete.add(sorted[i].id);
                            }
                            setDupSelectedToDelete(toDelete);
                        }}
                    >
                        保留最新
                    </Button>
                    <Button
                        size="small"
                        onClick={() => setDupSelectedToDelete(new Set())}
                    >
                        全部取消
                    </Button>
                </div>

                {/* Duplicate groups list */}
                <div style={{ maxHeight: 480, overflowY: 'auto', paddingRight: 4 }}>
                    {filteredDuplicates.size === 0 && (
                        <Empty description="当前筛选条件下没有重复书签" />
                    )}
                    {Array.from(filteredDuplicates.entries()).map(([url, nodes]) => {
                        const domain = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
                        return (
                            <div
                                key={url}
                                style={{
                                    marginBottom: 12,
                                    border: '1px solid var(--color-border, #E5E6EB)',
                                    borderRadius: 8,
                                    overflow: 'hidden',
                                    background: '#FFFFFF',
                                }}
                            >
                                {/* Group header */}
                                <div style={{
                                    padding: '8px 12px',
                                    background: 'var(--color-bg-sidebar, #F8F9FB)',
                                    borderBottom: '1px solid var(--color-border-weak, #EFF0F3)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 8,
                                }}>
                                    <img
                                        src={`https://www.google.com/s2/favicons?domain=${domain}&sz=16`}
                                        alt=""
                                        style={{ width: 14, height: 14, borderRadius: 2, flexShrink: 0 }}
                                        onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                    />
                                    <span style={{
                                        fontSize: 12,
                                        fontWeight: 500,
                                        flex: 1,
                                        overflow: 'hidden',
                                        textOverflow: 'ellipsis',
                                        whiteSpace: 'nowrap',
                                        color: 'var(--text-strong, #1F2329)',
                                    }} title={url}>
                                        {nodes[0]?.name || url}
                                    </span>
                                    <span style={{ fontSize: 11, color: 'var(--text-subtle, #8F959E)', flexShrink: 0 }}>
                                        {nodes.length} 个重复
                                    </span>
                                </div>
                                {/* Items */}
                                {nodes.map((n) => {
                                    const isMarkedForDelete = dupSelectedToDelete.has(n.id);
                                    const src = n.sourceProfile || n.tags?.[0] || '';
                                    return (
                                        <div
                                            key={n.id}
                                            onClick={() => {
                                                setDupSelectedToDelete(prev => {
                                                    const next = new Set(prev);
                                                    if (next.has(n.id)) next.delete(n.id); else next.add(n.id);
                                                    return next;
                                                });
                                            }}
                                            style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: 8,
                                                padding: '6px 12px',
                                                cursor: 'pointer',
                                                background: isMarkedForDelete ? '#FEF2F2' : 'transparent',
                                                borderBottom: '1px solid var(--color-border-weak, #EFF0F3)',
                                                transition: 'background 0.15s',
                                            }}
                                        >
                                            <Checkbox checked={isMarkedForDelete} />
                                            {n.sourceAvatar ? (
                                                <img
                                                    src={n.sourceAvatar}
                                                    alt=""
                                                    style={{ width: 18, height: 18, borderRadius: '50%', flexShrink: 0 }}
                                                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                                />
                                            ) : (
                                                <img
                                                    src={n.favicon || `https://www.google.com/s2/favicons?domain=${n.domain}&sz=16`}
                                                    alt=""
                                                    style={{ width: 16, height: 16, borderRadius: 3, flexShrink: 0 }}
                                                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                                                />
                                            )}
                                            <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                                                <div style={{
                                                    fontSize: 12,
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                    textDecoration: isMarkedForDelete ? 'line-through' : 'none',
                                                    opacity: isMarkedForDelete ? 0.55 : 1,
                                                    color: 'var(--text-strong, #1F2329)',
                                                }}>
                                                    {n.name}
                                                </div>
                                            </div>
                                            {src && (
                                                <span style={{
                                                    fontSize: 11,
                                                    color: 'var(--text-muted, #646A73)',
                                                    flexShrink: 0,
                                                    maxWidth: 140,
                                                    overflow: 'hidden',
                                                    textOverflow: 'ellipsis',
                                                    whiteSpace: 'nowrap',
                                                }}>
                                                    {src}
                                                </span>
                                            )}
                                            <span style={{ fontSize: 11, color: 'var(--text-subtle, #8F959E)', flexShrink: 0, width: 80, textAlign: 'right' }}>
                                                {n.dateAdded ? dayjs(n.dateAdded).format('MM-DD HH:mm') : ''}
                                            </span>
                                            {isMarkedForDelete && (
                                                <Tag color="red" style={{ fontSize: 10, margin: 0, lineHeight: '16px' }}>删除</Tag>
                                            )}
                                            {!isMarkedForDelete && (
                                                <Tag color="green" style={{ fontSize: 10, margin: 0, lineHeight: '16px' }}>保留</Tag>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        );
                    })}
                </div>
            </Modal>
        </Layout>
    );
}
