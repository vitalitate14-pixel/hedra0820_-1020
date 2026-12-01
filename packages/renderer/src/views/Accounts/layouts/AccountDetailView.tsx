import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { Checkbox, Tooltip, Tag, Button, Space, Input, Switch, Dropdown, Select as AntSelect } from 'antd';
import { Icon } from '@iconify/react';
import { SearchOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import AccountSidebar from './AccountSidebar';
import AccountDetailPanel from './AccountDetailPanel';
import { useVirtualScroll } from './useVirtualScroll';
import { duplicateKey, findDuplicateGroups } from '../utils/duplicates';
import { stripOrdTags } from '@renderer/utils/tags';
import { BadgeStrip, useBadgePresets } from '../components/AccountBadges';
import type { FirefoxAccountBinding } from '@mainTypes';
import type { MuseWorkerCard } from '@main/musePool/types';
import { formatQuotaDisplay } from '@renderer/utils/museQuota';

const LIST_ROW_HEIGHT = 80;

const statusColors: Record<string, string> = {
    waiting: '#f59e0b', running: '#3b82f6', waiting_for_action: '#f97316', error: '#ef4444', success: '#22c55e',
};

interface AccountDetailViewProps {
    allData: any[];
    sortedData: any[];
    metaMap: Record<string, any>;
    setMetaMap: (fn: (prev: any) => any) => void;
    openMap: Record<string, boolean>;
    engineOpenMap?: Record<string, { chrome: boolean; firefox: boolean }>;
    selectedRowKeys: React.Key[];
    setSelectedRowKeys: (fn: React.Key[] | ((prev: React.Key[]) => React.Key[])) => void;
    groupList: string[];
    bookmarkTags: string[];
    tagFilter: string[];
    setTagFilter: (tags: string[]) => void;
    onCopy: (text: string, label: string) => void;
    onOpenBrowser: (ids: React.Key[], forceEngine?: 'chrome' | 'firefox') => void;
    onCloseBrowser: (ids: React.Key[]) => void;
    onRun: (type: string, ids?: number[]) => void;
    onDelete: () => void;
    onBatchTag: () => void;
    onBatchPassword?: () => void;
    onOpenPasswordBackups?: () => void;
    onSaveNote: (id: React.Key, note: string) => void;
    onEditTags: (id: React.Key) => void;
    runConfig: Record<string, { shortLabel: string; tooltip: string; icon: any; label?: string }>;
    runOrder: string[];
    runFlag: boolean;
    onRunFlagChange: (checked: boolean) => void;
    searchText: string;
    onSearchTextChange: (text: string) => void;
    onSearch: (text: string) => void;
    layoutMode: string;
    onLayoutModeChange: (mode: string) => void;
    accountType: 'auto' | 'system';
    onAccountTypeChange: (type: 'auto' | 'system') => void;
    addAccountModal: React.ReactNode;
    onManageGroups: () => void;
    onReorderGroups?: (groups: string[]) => void;
    onUpdateGroup?: (oldName: string, newName?: string) => Promise<void>;
    quickGroupTarget: string;
    onQuickGroupTargetChange: (group: string) => void;
    onQuickAssignGroup: (ids?: React.Key[]) => void;
    onRemoveFromCurrentGroup: (ids?: React.Key[]) => void;
    historyMap?: Record<string, { count: number; lastVisit?: number }>;
    tagColors: Record<string, string>;
    onSetColorTag?: (tagName: string) => void;
    IPC: any;
    msg: any;
    onCopyExtensions?: () => void;
    onBatchInstallExt?: () => void;
    onEnableDevMode?: () => void;
    enablingDevMode?: boolean;
    onUsageHistory?: () => void;
    onCopySelectedTSV?: () => void;
    onClearAllNotes?: () => void;
    onExportConfig?: () => void;
    onImportConfig?: () => void;
    onCheckLoginStatus?: () => void;
    onCheckFbBan?: () => void;
    loginStatusMap?: Record<number, { status: string; label: string }>;
    onSaveBadges?: (id: any, badges: string[]) => void;
    onSaveThumbnails?: (id: any, thumbnails: Array<{ id: string; data: string; label?: string }>) => void;
    activePresetId: string;
    onActivePresetIdChange: (val: string) => void;
    presetLinks: any[];
    setPresetModalOpen: (open: boolean) => void;
    extensionMap?: Record<string, any[]>;
    extensionsCollapsed?: boolean;
    extensionLoading?: Record<string, boolean>;
    historyLoading?: Record<string, boolean>;
    onShowHistory?: (email: string) => void;
    onVisibleAccountsChange?: (rows: any[]) => void;
    onOpenMuseInvites?: () => void;
    museAutoCloseControl?: React.ReactNode;
    onOpenFirefoxPool?: () => void;
    onOpenOutlookSignup?: () => void;
    onCheckMuseQuota?: () => void;
    checkingMuseQuota?: boolean;
    firefoxBindings?: Record<string, FirefoxAccountBinding>;
    museWorkerByAccount?: Record<string, MuseWorkerCard>;
}

const ListRow = React.memo(({
    rec, isSelected, isFocused, isOpen, status, meta, presetsMap, historyLastVisit,
    onFocus, onToggle, onOpenBrowser, onCloseBrowser, loginStatus, onToggleNoteWidget, firefoxBinding, museQuota,
}: {
    rec: any; isSelected: boolean; isFocused: boolean; isOpen: boolean; status: string;
    meta: any;
    presetsMap: Record<string, any>;
    historyLastVisit?: number;
    onFocus: (id: React.Key) => void; onToggle: (id: React.Key, checked: boolean) => void;
    onOpenBrowser: (ids: React.Key[], forceEngine?: 'chrome' | 'firefox') => void;
    onCloseBrowser: (ids: React.Key[]) => void;
    loginStatus?: { status: string; label: string };
    onToggleNoteWidget: (rec: any) => void;
    firefoxBinding?: FirefoxAccountBinding;
    museQuota?: MuseWorkerCard['quota'];
}) => {
    const latestTime = Math.max(historyLastVisit || 0, rec.lastOpenedTimestamp || 0);
    return (
        <div className={`nv-list-row ${isSelected ? 'nv-list-row--sel' : ''} ${isFocused ? 'nv-list-row--focus' : ''} ${isOpen ? 'nv-list-row--open' : ''}`}
            style={{ height: LIST_ROW_HEIGHT }}
            onClick={() => onFocus(rec.id)}>
            <div className="nv-list-row-check" onClick={e => e.stopPropagation()}>
                <Checkbox checked={isSelected} onChange={e => onToggle(rec.id, e.target.checked)} />
            </div>
            <div className="nv-list-row-content">
                <span className="nv-list-row-email">
                    {loginStatus?.status === 'checking' && (
                        <Tooltip title="正在检查登录状态...">
                            <Icon icon="mdi:loading" className="spin" style={{ color: '#94a3b8', marginRight: 4 }} />
                        </Tooltip>
                    )}
                    {loginStatus?.status === 'logged_in' && (
                        <Tooltip title={loginStatus.label}>
                            <Icon icon="mdi:lock" style={{ color: '#22c55e', marginRight: 4 }} />
                        </Tooltip>
                    )}
                    {(loginStatus?.status === 'expired' || loginStatus?.status === 'no_cookie') && (
                        <Tooltip title={loginStatus.label}>
                            <Icon icon="mdi:lock-open-alert" style={{ color: '#ef4444', marginRight: 4 }} />
                        </Tooltip>
                    )}
                    {loginStatus?.status === 'no_profile' && (
                        <Tooltip title="从未加载过环境">
                            <Icon icon="mdi:help-circle-outline" style={{ color: '#94a3b8', marginRight: 4 }} />
                        </Tooltip>
                    )}
                    {rec.email}
                    {firefoxBinding && (
                        <Tooltip title={`Firefox 多容器：${firefoxBinding.ffInstanceId} / ${firefoxBinding.containerName}`}>
                            <Tag color="orange" style={{ marginLeft: 6, marginRight: 0, fontSize: 10, lineHeight: '15px', padding: '0 4px' }}>
                                🦊 {firefoxBinding.ffInstanceId}
                            </Tag>
                        </Tooltip>
                    )}
                    {(() => {
                        const qd = formatQuotaDisplay(museQuota);
                        if (!qd) return null;
                        return (
                            <Tooltip title={qd.tip}>
                                <Tag color={qd.color} style={{ marginLeft: 6, marginRight: 0, fontSize: 10, lineHeight: '15px', padding: '0 4px' }}>
                                    📊 {qd.shortText}
                                </Tag>
                            </Tooltip>
                        );
                    })()}
                </span>
                <div style={{ marginTop: 2, marginBottom: 2 }}>
                    <BadgeStrip
                        badges={meta?.badges}
                        thumbnails={meta?.thumbnails}
                        presetsMap={presetsMap}
                        onEdit={() => onFocus(rec.id)}
                    />
                </div>
                <span className="nv-list-row-time">{latestTime ? dayjs(latestTime).format('YYYY-MM-DD HH:mm:ss') : ''}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0, marginLeft: 4 }} onClick={e => e.stopPropagation()}>
                <Tooltip title="打开谷歌浏览器">
                    <Button type="text" size="small" style={{ width: 22, height: 22, padding: 0, minWidth: 22 }}
                        icon={<Icon icon="mdi:open-in-new" width={14} />} onClick={() => onOpenBrowser([rec.id])} />
                </Tooltip>
                <Tooltip title="打开/关闭置顶备注">
                    <Button type="text" size="small" style={{ width: 22, height: 22, padding: 0, minWidth: 22 }}
                        icon={<Icon icon="mdi:note-text-outline" width={14} />} onClick={() => onToggleNoteWidget(rec)} />
                </Tooltip>
                <Tooltip title="关闭浏览器">
                    <Button type="text" size="small" danger style={{ width: 22, height: 22, padding: 0, minWidth: 22 }}
                        icon={<Icon icon="mdi:close-circle-outline" width={14} />} onClick={() => onCloseBrowser([rec.id])} />
                </Tooltip>
            </div>
            <span className="nv-list-row-dot" style={{ backgroundColor: statusColors[status] || '#94a3b8' }} />
            {isOpen && <Icon icon="mdi:open-in-new" width={12} style={{ color: '#3b82f6', flexShrink: 0, marginLeft: 4 }} />}
        </div>
    );
});

export default function AccountDetailView({
    allData, sortedData, metaMap, setMetaMap, openMap,
    selectedRowKeys, setSelectedRowKeys, groupList, bookmarkTags,
    tagFilter, setTagFilter, onCopy, onOpenBrowser, onCloseBrowser,
    onRun, onDelete, onBatchTag, onBatchPassword, onOpenPasswordBackups, onSaveNote, onEditTags,
    runConfig, runOrder, runFlag, onRunFlagChange,
    searchText, onSearchTextChange, onSearch,
    layoutMode, onLayoutModeChange, accountType, onAccountTypeChange, addAccountModal, onManageGroups, onReorderGroups, onUpdateGroup,
    quickGroupTarget, onQuickGroupTargetChange, onQuickAssignGroup, onRemoveFromCurrentGroup, historyMap, tagColors, onSetColorTag, IPC, msg,
    onCopyExtensions, onBatchInstallExt, onEnableDevMode, enablingDevMode, onUsageHistory, onCopySelectedTSV, onClearAllNotes, onExportConfig, onImportConfig,
    onCheckLoginStatus, onCheckFbBan, loginStatusMap,
    onSaveBadges, onSaveThumbnails,
    activePresetId, onActivePresetIdChange, presetLinks, setPresetModalOpen,
    extensionMap, extensionsCollapsed, extensionLoading, historyLoading, onShowHistory,
    onVisibleAccountsChange,
    onOpenMuseInvites,
    museAutoCloseControl,
    onOpenFirefoxPool,
    onOpenOutlookSignup,
    onCheckMuseQuota,
    checkingMuseQuota,
    firefoxBindings,
    museWorkerByAccount,
}: AccountDetailViewProps) {
    const [sidebarGroup, setSidebarGroup] = useState(() => {
        try { return localStorage.getItem('__NV_SIDEBAR_GROUP__') || '全部'; } catch { return '全部'; }
    });
    const handleSetSidebarGroup = useCallback((g: string) => {
        setSidebarGroup(g);
        try { localStorage.setItem('__NV_SIDEBAR_GROUP__', g); } catch { }
    }, []);
    const [focusedId, setFocusedId] = useState<React.Key | null>(null);
    const { presetsMap: badgePresetsMap } = useBadgePresets();

    const filteredData = useMemo(() => {
        let d = sortedData;
        if (sidebarGroup && sidebarGroup !== '全部' && !sidebarGroup.startsWith('group:')) {
            if (sidebarGroup === 'ungrouped') {
                const groups = new Set(groupList);
                d = d.filter((r: any) => !stripOrdTags(metaMap[r.id]?.tags).some(tag => groups.has(tag)));
            } else if (sidebarGroup === 'recent') {
                const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
                d = d.filter((r: any) => {
                    const lastOpen = r.lastOpenedTimestamp || 0;
                    const lastVisit = historyMap?.[r.email]?.lastVisit || 0;
                    return Math.max(lastOpen, lastVisit) > sevenDaysAgo;
                }).sort((a: any, b: any) => {
                    const aTime = Math.max(a.lastOpenedTimestamp || 0, historyMap?.[a.email]?.lastVisit || 0);
                    const bTime = Math.max(b.lastOpenedTimestamp || 0, historyMap?.[b.email]?.lastVisit || 0);
                    return bTime - aTime; // newest first
                });
            } else if (sidebarGroup === 'running') {
                d = d.filter((r: any) => !!openMap[r.id]);
            } else if (sidebarGroup === 'session_expired') {
                d = d.filter((r: any) => {
                    const s = loginStatusMap?.[r.id];
                    return s && (s.status === 'expired' || s.status === 'no_cookie');
                });
            } else if (sidebarGroup === 'waiting') {
                d = d.filter((r: any) => r.status === 'waiting' || r.status === 'waiting_for_action' || r.status === 'running');
            } else if (sidebarGroup === 'duplicates') {
                const dupKeys = new Set(findDuplicateGroups(d).keys());
                d = d.filter((r: any) => r.email && dupKeys.has(duplicateKey(r.email)))
                    .sort((a: any, b: any) => duplicateKey(a.email).localeCompare(duplicateKey(b.email)) || Number(a.id) - Number(b.id));
            } else {
                d = d.filter((r: any) => r.status === sidebarGroup);
            }
        }
        if (sidebarGroup.startsWith('group:')) {
            const g = sidebarGroup.replace('group:', '');
            d = d.filter((r: any) => metaMap[r.id]?.tags?.includes(g));
        }
        // Search filter
        if (searchText.trim()) {
            const kw = searchText.trim().toLowerCase();
            d = d.filter((r: any) => {
                const meta = metaMap[r.id];
                const cleanNote = meta?.note ? meta.note.replace(/<[^>]*>/g, '') : '';
                return (r.email || '').toLowerCase().includes(kw)
                    || cleanNote.toLowerCase().includes(kw)
                    || (meta?.tags || []).some((t: string) => t.toLowerCase().includes(kw));
            });
        }
        return d;
    }, [sortedData, sidebarGroup, metaMap, openMap, loginStatusMap, historyMap, searchText, groupList]);

    /* 虚拟滚动 */
    const { containerRef, onScroll, startIndex, endIndex, totalHeight, offsetY } =
        useVirtualScroll(filteredData.length, LIST_ROW_HEIGHT);

    const visibleSlice = useMemo(
        () => filteredData.slice(startIndex, endIndex + 1),
        [filteredData, startIndex, endIndex],
    );

    useEffect(() => {
        onVisibleAccountsChange?.(visibleSlice);
    }, [visibleSlice, onVisibleAccountsChange]);

    const focusedAccount = useMemo(() => {
        if (focusedId == null) return null;
        return sortedData.find((d: any) => String(d.id) === String(focusedId)) || null;
    }, [focusedId, sortedData]);

    const focusedMeta = useMemo(() => {
        if (focusedId == null) return null;
        return metaMap[String(focusedId)] || { tags: [], note: '' };
    }, [focusedId, metaMap]);

    const handleToggleRow = useCallback((id: React.Key, checked: boolean) => {
        setSelectedRowKeys((prev: React.Key[]) =>
            checked ? [...prev, id] : prev.filter(k => k !== id));
    }, [setSelectedRowKeys]);

    const handleFocus = useCallback((id: React.Key) => {
        setFocusedId(id);
        const focused = sortedData.find((d: any) => String(d.id) === String(id));
        if (focused) {
            IPC?.send('toggleNoteWidget', { email: focused.email, systemDir: focused.directory, onlySwitchIfOpen: true });
        }
    }, [sortedData, IPC]);

    const hasSelection = selectedRowKeys.length > 0;

    return (
        <div className="nv-scope">
            <div className="new-ui-layout">
                {/* 工具栏 */}
                <div className="new-toolbar">
                    <div className="new-toolbar-row">
                        <div className="new-toolbar-left">
                            {addAccountModal}
                            <Space.Compact className="new-toolbar-search">
                                <Input placeholder="搜索邮箱/标签/备注..." allowClear
                                    prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
                                    value={searchText} onChange={e => onSearchTextChange(e.target.value)}
                                    onPressEnter={e => onSearch(e.currentTarget.value)} />
                            </Space.Compact>
                            {onOpenMuseInvites && (
                                <Tooltip title="随时查看、复制、导出已收集的 Muse 邀约码及管理待兑现邀请码池">
                                    <Button
                                        size="small"
                                        icon={<Icon icon="mdi:ticket-percent-outline" width={14} />}
                                        onClick={onOpenMuseInvites}
                                    >
                                        邀约码库
                                    </Button>
                                </Tooltip>
                            )}
                            {onOpenFirefoxPool && (
                                <Tooltip title="管理 Muse 的 Firefox 多容器；账号列表普通打开使用 Chrome">
                                    <Button
                                        size="small"
                                        onClick={onOpenFirefoxPool}
                                        style={{ borderColor: '#fa8c16', color: '#d46b08' }}
                                    >
                                        🦊 火狐容器{firefoxBindings && Object.keys(firefoxBindings).length > 0 ? ` (${Object.keys(firefoxBindings).length})` : ''}
                                    </Button>
                                </Tooltip>
                            )}
                            {onOpenOutlookSignup && (
                                <Tooltip title="火狐多容器 Outlook 账密+2FA 批量注册 Muse（先登 Outlook 再注 Muse 并自动收码入库）">
                                    <Button
                                        size="small"
                                        onClick={onOpenOutlookSignup}
                                        style={{ borderColor: '#0284c7', color: '#0369a1' }}
                                    >
                                        📧 Outlook 注册
                                    </Button>
                                </Tooltip>
                            )}
                            {onCheckMuseQuota && (
                                <Tooltip title="批量查询 Muse 使用额度并显示在列表中：勾选账号会自动分批打开未开窗口、查完自动关闭（已开着的保留）；未勾选则查全部在线账号（单次最多 30 个）">
                                    <Button
                                        size="small"
                                        loading={checkingMuseQuota}
                                        onClick={onCheckMuseQuota}
                                    >
                                        📊 查Muse额度
                                    </Button>
                                </Tooltip>
                            )}
                            {museAutoCloseControl}
                            <div className="nv-account-switch-wrap">
                                <span className="nv-account-switch-label">账号源</span>
                                <div className="nv-account-switch">
                                    <button
                                        className={`nv-account-btn ${accountType === 'auto' ? 'nv-account-btn--active' : ''}`}
                                        onClick={() => onAccountTypeChange('auto')}
                                    >
                                        <Icon icon="mdi:account-outline" width={14} />
                                        <span>自动账号</span>
                                    </button>
                                    <button
                                        className={`nv-account-btn ${accountType === 'system' ? 'nv-account-btn--active' : ''}`}
                                        onClick={() => onAccountTypeChange('system')}
                                    >
                                        <Icon icon="mdi:laptop-account" width={14} />
                                        <span>系统账号</span>
                                    </button>
                                </div>
                            </div>
                        </div>
                        <div className="new-toolbar-right">
                            <div className="nv-layout-switch">
                                <Tooltip title="全宽表格">
                                    <button className={`nv-layout-btn ${layoutMode === 'table' ? 'nv-layout-btn--active' : ''}`} onClick={() => onLayoutModeChange('table')}>
                                        <Icon icon="mdi:table" width={15} />
                                        <span>表格</span>
                                    </button>
                                </Tooltip>
                                <Tooltip title="三栏详情">
                                    <button className={`nv-layout-btn ${layoutMode === 'detail' ? 'nv-layout-btn--active' : ''}`} onClick={() => onLayoutModeChange('detail')}>
                                        <Icon icon="mdi:view-column" width={15} />
                                        <span>详情</span>
                                    </button>
                                </Tooltip>
                            </div>


                            <div className="nv-quick-group-wrap">
                                <AntSelect
                                    size="small"
                                    value={quickGroupTarget || undefined}
                                    placeholder="快捷分组"
                                    style={{ width: 120 }}
                                    options={groupList.map((group) => ({ label: group, value: group }))}
                                    onChange={onQuickGroupTargetChange}
                                    variant="borderless"
                                    popupMatchSelectWidth={false}
                                />
                                <Tooltip title={hasSelection ? `将 ${selectedRowKeys.length} 个账号放入「${quickGroupTarget || '...'}」` : '先勾选账号'}>
                                    <button
                                        className="nv-btn-text"
                                        disabled={!hasSelection || !quickGroupTarget}
                                        onClick={() => onQuickAssignGroup()}
                                    >
                                        <Icon icon="mdi:folder-plus" width={14} />
                                        放入
                                    </button>
                                </Tooltip>
                                <Tooltip title="从当前分组移除">
                                    <button
                                        className="nv-btn-icon"
                                        disabled={!hasSelection}
                                        onClick={() => onRemoveFromCurrentGroup()}
                                        style={{ color: hasSelection ? '#ef4444' : '#cbd5e1' }}
                                    >
                                        <Icon icon="mdi:folder-minus" width={15} />
                                    </button>
                                </Tooltip>
                                <Tooltip title="管理分组">
                                    <button
                                        onClick={onManageGroups}
                                    >
                                        <Icon icon="mdi:cog-outline" width={14} />
                                    </button>
                                </Tooltip>
                            </div>
                            <div className="new-toolbar-run-switch">
                                <span className="nv-run-label">运行</span>
                                <Switch size="small" checked={runFlag} onChange={onRunFlagChange} />
                            </div>
                        </div>
                    </div>
                </div>

                {/* 三栏内容 */}
                <div className="new-ui-content">
                    <AccountSidebar allData={allData} groupList={groupList} selectedGroup={sidebarGroup}
                        onSelectGroup={handleSetSidebarGroup} bookmarkTags={bookmarkTags}
                        tagFilter={tagFilter} onTagFilterChange={setTagFilter} metaMap={metaMap}
                        openMap={openMap}
                        onManageGroups={onManageGroups}
                        onReorderGroups={onReorderGroups}
                        onUpdateGroup={onUpdateGroup}
                        loginStatusMap={loginStatusMap}
                        historyMap={historyMap}
                        activePresetId={activePresetId}
                        onActivePresetIdChange={onActivePresetIdChange}
                        presetLinks={presetLinks}
                        setPresetModalOpen={setPresetModalOpen} />

                    {/* 中间列表 - 虚拟滚动 */}
                    <div className="nv-detail-list">
                        <div className="nv-detail-list-header">
                            <Checkbox
                                indeterminate={hasSelection && selectedRowKeys.length < filteredData.length}
                                checked={hasSelection && selectedRowKeys.length === filteredData.length}
                                onChange={e => {
                                    if (e.target.checked) setSelectedRowKeys(filteredData.map((d: any) => d.id));
                                    else setSelectedRowKeys([]);
                                }} />
                            <span className="nv-detail-list-count">{filteredData.length} 个账号</span>
                        </div>
                        <div className="nv-detail-list-body" ref={containerRef} onScroll={onScroll}>
                            {filteredData.length === 0 ? (
                                <div className="nv-detail-list-empty">
                                    <Icon icon="mdi:inbox-outline" width={32} />
                                    <p>暂无数据</p>
                                </div>
                            ) : (
                                <div style={{ height: totalHeight, position: 'relative' }}>
                                    <div style={{ position: 'absolute', top: offsetY, left: 0, right: 0 }}>
                                        {visibleSlice.map((rec: any) => (
                                            <ListRow
                                                key={rec.id}
                                                rec={rec}
                                                isSelected={selectedRowKeys.includes(rec.id)}
                                                isFocused={focusedId === rec.id}
                                                isOpen={!!openMap[rec.id]}
                                                status={rec.status || 'waiting'}
                                                meta={metaMap[rec.id] || {}}
                                                presetsMap={badgePresetsMap}
                                                historyLastVisit={historyMap?.[rec.email]?.lastVisit}
                                                onOpenBrowser={onOpenBrowser}
                                                onCloseBrowser={onCloseBrowser}
                                                onFocus={handleFocus}
                                                onToggle={handleToggleRow}
                                                loginStatus={loginStatusMap?.[rec.id]}
                                                onToggleNoteWidget={(r) => IPC.send('toggleNoteWidget', { email: r.email, systemDir: r.directory })}
                                                firefoxBinding={firefoxBindings?.[String(rec.id)]}
                                                museQuota={museWorkerByAccount?.[String(rec.id)]?.quota}
                                            />
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>
                        {hasSelection && (
                            <div className="nv-detail-batch-bar">
                                <span>{selectedRowKeys.length} 个已选</span>
                                <Space size={4}>
                                    <Tooltip title="打开"><Button size="small" type="text" icon={<Icon icon="mdi:window-open" width={14} />} onClick={() => onOpenBrowser(selectedRowKeys)} /></Tooltip>

                                    <Tooltip title="关闭"><Button size="small" type="text" icon={<Icon icon="mdi:close-circle-outline" width={14} />} onClick={() => onCloseBrowser(selectedRowKeys)} /></Tooltip>
                                    <Tooltip title="标签"><Button size="small" type="text" icon={<Icon icon="mdi:tag" width={14} />} onClick={onBatchTag} /></Tooltip>
                                    {onBatchPassword && <Tooltip title="批量改密码（自动备份老密码）"><Button size="small" type="text" icon={<Icon icon="mdi:key-change" width={14} />} onClick={onBatchPassword} /></Tooltip>}
                                    {onOpenPasswordBackups && <Tooltip title="老密码备份与回滚"><Button size="small" type="text" icon={<Icon icon="mdi:history" width={14} />} onClick={onOpenPasswordBackups} /></Tooltip>}
                                    <Tooltip title="从当前分组移除">
                                        <Button
                                            size="small"
                                            type="text"
                                            danger
                                            icon={<Icon icon="mdi:folder-remove-outline" width={14} />}
                                            onClick={() => onRemoveFromCurrentGroup()}
                                        />
                                    </Tooltip>
                                    <Tooltip title="放入快捷分组">
                                        <Button
                                            size="small"
                                            type="text"
                                            disabled={!quickGroupTarget}
                                            icon={<Icon icon="mdi:folder-plus-outline" width={14} />}
                                            onClick={() => onQuickAssignGroup()}
                                        />
                                    </Tooltip>
                                    {onBatchInstallExt && (
                                        <Tooltip title="批量永久安装 Chrome 插件">
                                            <Button
                                                size="small"
                                                type="text"
                                                icon={<Icon icon="mdi:puzzle-plus-outline" width={14} style={{ color: '#7c3aed' }} />}
                                                onClick={onBatchInstallExt}
                                            />
                                        </Tooltip>
                                    )}
                                    <Tooltip title="删除"><Button size="small" type="text" danger icon={<Icon icon="mdi:delete" width={14} />} onClick={onDelete} /></Tooltip>
                                    <Dropdown menu={{
                                        items: [
                                            { key: 'checkFbBan', label: '检测账号情况', icon: <Icon icon="mdi:email-alert-outline" width={14} />, onClick: onCheckFbBan },
                                            ...(onCheckMuseQuota ? [{ key: 'checkMuseQuota', label: checkingMuseQuota ? '正在查 Muse 额度…' : '📊 查Muse额度', onClick: onCheckMuseQuota }] : []),
                                            { key: 'checkLogin', label: '检测会话有效性(离线)', icon: <Icon icon="mdi:login" width={14} />, onClick: onCheckLoginStatus },
                                            ...(onEnableDevMode ? [{ key: 'enableDevMode', label: enablingDevMode ? '正在开启开发者模式…' : '开启扩展开发者模式', icon: <Icon icon="mdi:developer-board" width={14} />, onClick: onEnableDevMode }] : []),
                                            { type: 'divider' as const },
                                            { key: 'copyExt', label: '批量复制插件', icon: <Icon icon="mdi:puzzle-outline" width={14} />, onClick: onCopyExtensions },
                                            { key: 'copyTSV', label: '复制选中邮箱数据', icon: <Icon icon="mdi:content-copy" width={14} />, onClick: onCopySelectedTSV },
                                            { key: 'usageHistory', label: '📊 使用历史与统计', onClick: onUsageHistory },
                                            { type: 'divider' as const },
                                            { key: 'export', label: '导出配置', icon: <Icon icon="mdi:export" width={14} />, onClick: onExportConfig },
                                            { key: 'import', label: '导入配置', icon: <Icon icon="mdi:import" width={14} />, onClick: onImportConfig },
                                            { type: 'divider' as const },
                                            { key: 'clearNotes', label: '🗑️ 清空所有备注', danger: true, onClick: onClearAllNotes },
                                        ]
                                    }} trigger={['click']}>
                                        <Tooltip title="更多操作"><Button size="small" type="text" icon={<Icon icon="mdi:dots-horizontal" width={14} />} /></Tooltip>
                                    </Dropdown>
                                </Space>
                            </div>
                        )}
                    </div>

                    {/* 右侧详情 */}
                    <AccountDetailPanel
                        account={focusedAccount} meta={focusedMeta}
                        isOpen={focusedId != null ? !!openMap[String(focusedId)] : false}
                        onCopy={onCopy} onSaveNote={onSaveNote}
                        onEditTags={onEditTags}
                        onOpenBrowser={id => onOpenBrowser([id])} onCloseBrowser={id => onCloseBrowser([id])}
                        onRun={(id, type) => onRun(type, [Number(id)])}
                        runConfig={runConfig} runOrder={runOrder} runFlag={runFlag}
                        onSaveBadges={onSaveBadges}
                        onSaveThumbnails={onSaveThumbnails}
                        tagColors={tagColors}
                        onSetColorTag={onSetColorTag}
                        extensions={focusedAccount ? (extensionMap?.[String(focusedAccount.id)] || extensionMap?.[String(focusedAccount.email)] || []) : []}
                        extensionsCollapsed={extensionsCollapsed}
                        extensionLoading={focusedAccount ? (!!extensionLoading?.[String(focusedAccount.id)] || !!extensionLoading?.[String(focusedAccount.email)]) : false}
                        historyCount={focusedAccount ? (historyMap?.[focusedAccount.email]?.count || 0) : 0}
                        historyLastVisit={focusedAccount ? historyMap?.[focusedAccount.email]?.lastVisit : undefined}
                        historyLoading={focusedAccount ? !!historyLoading?.[focusedAccount.email] : false}
                        onShowHistory={onShowHistory} />
                </div>
            </div>
        </div>
    );
}
