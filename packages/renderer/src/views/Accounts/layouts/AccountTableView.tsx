import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { DragDropContext, Droppable, Draggable } from '@hello-pangea/dnd';
import { Checkbox, Tooltip, Tag, Button, Dropdown, Popover, Space, Input, Switch, Pagination, Select as AntSelect, InputNumber, Slider } from 'antd';
import { Icon } from '@iconify/react';
import { SearchOutlined } from '@ant-design/icons';
import totp from 'totp-generator';
import dayjs from 'dayjs';
import AccountSidebar from './AccountSidebar';
import { AccountExtensionIcons, AccountHistoryBadge, HIDDEN_EXTENSIONS } from '../components/AccountExtensionIcons';
import { ColorableTag } from '../components/ColorableTag';
import { stripOrdTags } from '@renderer/utils/tags';
import { getAccountStatusLabel, getAccountStatusTooltip } from '../utils/statusDisplay';
import { BadgeStrip, BadgeSelector, BadgePresetManager, useBadgePresets, type ThumbnailItem } from '../components/AccountBadges';
import { useVirtualScroll } from './useVirtualScroll';
import { duplicateKey, findDuplicateGroups } from '../utils/duplicates';

const MIN_TABLE_PAGE_SIZE = 1;
// 表格使用虚拟滚动，只渲染可见行，每页条数不再实际限制
const MAX_TABLE_PAGE_SIZE = 1_000_000;

const statusPillColors: Record<string, { bg: string; text: string; border: string }> = {
    waiting: { bg: '#fef3c7', text: '#92400e', border: '#fcd34d' },
    running: { bg: '#dbeafe', text: '#1e40af', border: '#93c5fd' },
    waiting_for_action: { bg: '#ffedd5', text: '#9a3412', border: '#fdba74' },
    error: { bg: '#fee2e2', text: '#991b1b', border: '#fca5a5' },
    success: { bg: '#dcfce7', text: '#166534', border: '#86efac' },
};

type ColumnVisibility = {
    email: boolean; password: boolean; twoFactor: boolean;
    groupTags: boolean; bookmarkTags: boolean; note: boolean;
    runStatus: boolean; openStatus: boolean; lastRunTime: boolean;
    openButton: boolean; closeButton: boolean; menu: boolean;
    badges: boolean; actions: boolean; ext: boolean;
};

const COL_LABELS: Record<string, string> = {
    actions: '操作',
    lastRunTime: '最新打开时间',
    email: '邮箱',
    ext: '插件',
    password: '密码',
    twoFactor: '2FA',
    runStatus: '登录状态',
    note: '备注',
    badges: '用途标识',
    groupTags: '标签',
};

/* ---------------- 列筛选 ---------------- */
type FilterColKey = 'runStatus' | 'groupTags' | 'ext';
type ColFilterState = Record<FilterColKey, { values: string[]; mode: 'any' | 'all' }>;
const COL_FILTERS_STORAGE_KEY = '__NV_COL_FILTERS__';
const EMPTY_COL_FILTERS: ColFilterState = {
    runStatus: { values: [], mode: 'any' },
    groupTags: { values: [], mode: 'any' },
    ext: { values: [], mode: 'any' },
};
const NO_TAG = '(无标签)';
const NO_EXT = '(无插件)';

/** 登录状态筛选值：“可用-日期”归并为“可用”，避免每天一个选项 */
function getStatusFilterKey(rec: any): string {
    const label = getAccountStatusLabel(rec.status || 'waiting', rec.lastVerifiedTimestamp, rec.logs);
    return label.startsWith('可用-') ? '可用' : label;
}

type FilterOption = { value: string; count: number };

const ColumnFilterButton = ({
    title, options, selected, mode, showMode, onChange, onModeChange, onOpen, hint,
}: {
    title: string;
    options: FilterOption[];
    selected: string[];
    mode: 'any' | 'all';
    showMode?: boolean;
    onChange: (vals: string[]) => void;
    onModeChange?: (mode: 'any' | 'all') => void;
    onOpen?: () => void;
    hint?: React.ReactNode;
}) => {
    const [kw, setKw] = useState('');
    const active = selected.length > 0;
    const shown = kw ? options.filter(o => o.value.toLowerCase().includes(kw.toLowerCase())) : options;
    return (
        <Popover
            trigger="click"
            placement="bottom"
            destroyTooltipOnHide
            onOpenChange={(open) => { if (open) onOpen?.(); else setKw(''); }}
            content={
                <div style={{ width: 230 }} onClick={e => e.stopPropagation()}>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>筛选「{title}」</span>
                        {showMode && (
                            <AntSelect
                                size="small"
                                value={mode}
                                onChange={(v) => onModeChange?.(v)}
                                style={{ width: 92 }}
                                options={[{ label: '包含任一', value: 'any' }, { label: '包含全部', value: 'all' }]}
                            />
                        )}
                    </div>
                    {options.length > 8 && (
                        <Input size="small" allowClear placeholder="搜索…" value={kw}
                            onChange={e => setKw(e.target.value)} style={{ marginBottom: 6 }}
                            prefix={<SearchOutlined style={{ color: '#94a3b8' }} />} />
                    )}
                    {hint && <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 6 }}>{hint}</div>}
                    <div style={{ maxHeight: 280, overflow: 'auto' }}>
                        {shown.length === 0 ? (
                            <div style={{ color: '#94a3b8', fontSize: 12, padding: '8px 0', textAlign: 'center' }}>无可选项</div>
                        ) : (
                            <Checkbox.Group value={selected} onChange={(v) => onChange(v as string[])}
                                style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                {shown.map(o => (
                                    <Checkbox key={o.value} value={o.value} style={{ marginInlineStart: 0 }}>
                                        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', maxWidth: 170 }}>
                                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={o.value}>{o.value}</span>
                                            <span style={{ color: '#94a3b8', fontSize: 11 }}>{o.count}</span>
                                        </span>
                                    </Checkbox>
                                ))}
                            </Checkbox.Group>
                        )}
                    </div>
                    <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 8, paddingTop: 8, display: 'flex', gap: 6 }}>
                        <Button size="small" onClick={() => onChange([])} disabled={!active}>清空</Button>
                        <Button size="small" onClick={() => onChange(Array.from(new Set([...selected, ...shown.map(o => o.value)])))}>
                            {kw ? '选中搜索结果' : '全选'}
                        </Button>
                    </div>
                </div>
            }
        >
            <Tooltip title={active ? `已筛选 ${selected.length} 项` : `筛选「${title}」`}>
                <button
                    className={`nv-col-filter-btn ${active ? 'nv-col-filter-btn--active' : ''}`}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                        border: 'none', background: active ? 'rgba(22,119,255,0.1)' : 'transparent', cursor: 'pointer',
                        padding: '0 3px', borderRadius: 4, display: 'inline-flex', alignItems: 'center', gap: 1,
                        color: active ? '#1677ff' : '#94a3b8', fontSize: 11, lineHeight: '18px', flexShrink: 0,
                    }}
                >
                    <Icon icon={active ? 'mdi:filter' : 'mdi:filter-outline'} width={13} />
                    {active && <span>{selected.length}</span>}
                </button>
            </Tooltip>
        </Popover>
    );
};

/* 列标题内联折叠按钮与排序 */
const ColHeaderToggle = ({
    label,
    colKey,
    onToggle,
    sortField,
    sortOrder,
    onSortChange,
    filter,
}: {
    label: string;
    colKey: string;
    onToggle: (key: string) => void;
    sortField?: string | null;
    sortOrder?: 'asc' | 'desc' | null;
    onSortChange?: (field: string) => void;
    filter?: React.ReactNode;
}) => {
    const isSortable = onSortChange && ['lastRunTime', 'email', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'].includes(colKey);
    const isActive = sortField === colKey;

    const handleHeaderClick = () => {
        if (isSortable && onSortChange) {
            onSortChange(colKey);
        }
    };

    return (
        <div
            className={`nv-col-header-toggle ${isSortable ? 'nv-col-header-sortable' : ''}`}
            onClick={handleHeaderClick}
            style={{
                display: 'flex',
                alignItems: 'center',
                gap: 2,
                width: '100%',
                userSelect: 'none',
            }}
        >
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
            {isSortable && (
                <span style={{ display: 'inline-flex', alignItems: 'center', color: isActive ? '#1677ff' : '#94a3b8', opacity: isActive ? 1 : 0.4, transition: 'all 0.2s', marginRight: 4 }}>
                    {isActive ? (
                        sortOrder === 'asc' ? (
                            <Icon icon="mdi:arrow-up" width={14} />
                        ) : (
                            <Icon icon="mdi:arrow-down" width={14} />
                        )
                    ) : (
                        <Icon icon="mdi:unfold-more-horizontal" width={14} className="sort-icon-hover-only" />
                    )}
                </span>
            )}
            {filter}
            <Tooltip title={`隐藏「${label}」列`}>
                <button
                    className="nv-col-toggle-btn"
                    onClick={(e) => { e.stopPropagation(); onToggle(colKey); }}
                    style={{
                        border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 2px',
                        color: '#94a3b8', display: 'inline-flex', alignItems: 'center', opacity: 0,
                        transition: 'opacity 0.15s',
                    }}
                >
                    <Icon icon="mdi:eye-off-outline" width={13} />
                </button>
            </Tooltip>
        </div>
    );
};

interface AccountTableViewProps {
    allData: any[];
    sortedData: any[];
    metaMap: Record<string, any>;
    setMetaMap: (fn: (prev: any) => any) => void;
    openMap: Record<string, boolean>;
    selectedRowKeys: React.Key[];
    setSelectedRowKeys: (fn: React.Key[] | ((prev: React.Key[]) => React.Key[])) => void;
    groupList: string[];
    bookmarkTags: string[];
    tagFilter: string[];
    setTagFilter: (tags: string[]) => void;
    onCopy: (text: string, label: string) => void;
    onOpenBrowser: (ids: React.Key[]) => void;
    onCloseBrowser: (ids: React.Key[]) => void;
    onRun: (type: string, ids?: number[]) => void;
    onDelete: () => void;
    onBatchTag: () => void;
    onSaveNote: (id: React.Key, note: string) => void;
    onEditTags: (id: React.Key) => void;
    onSelectAll: () => void;
    onInvert: () => void;
    onClear: () => void;
    handleNoteEditingChange: (editing: boolean) => void;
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
    onRemoveFromCurrentGroup: (ids?: React.Key[], keepOnlyCurrent?: boolean) => void;
    columnVisibility: ColumnVisibility;
    toggleColumnVisibility: (key: keyof ColumnVisibility) => void;
    tagColors: Record<string, string>;
    onSetColorTag?: (tagName: string) => void;
    extensionMap: Record<string, any[]>;
    extensionsCollapsed: boolean;
    extensionLoading: Record<string, boolean>;
    historyMap: Record<string, { count: number; lastVisit?: number }>;
    historyLoading: Record<string, boolean>;
    onShowHistory: (email: string) => void;
    IPC: any;
    msg: any;
    onCopyExtensions?: () => void;
    onUsageHistory?: () => void;
    onCopySelectedTSV?: () => void;
    onClearAllNotes?: () => void;
    onExportConfig?: () => void;
    onImportConfig?: () => void;
    onCheckLoginStatus?: () => void;
    loginStatusMap?: Record<number, { status: string; label: string }>;
    onStopTasks?: () => void;
    onResetStatus?: () => void;
    onSaveBadges?: (id: any, badges: string[]) => void;
    onSaveThumbnails?: (id: any, thumbnails: ThumbnailItem[]) => void;
    activePresetId: string;
    onActivePresetIdChange: (val: string) => void;
    presetLinks: any[];
    setPresetModalOpen: (open: boolean) => void;
    sortField?: string | null;
    sortOrder?: 'asc' | 'desc' | null;
    onSortChange?: (field: string) => void;
    rowHeight: number;
    onRowHeightChange: (height: number) => void;
    onVisibleAccountsChange?: (rows: any[]) => void;
    /** 插件筛选需要全部账号的插件数据（默认只加载可见行） */
    onLoadExtensionsFor?: (rows: any[]) => void;
    onOpenMuseInvites?: () => void;
    museAutoCloseControl?: React.ReactNode;
}

/* 单独的 TOTP 小组件，5 秒刷新一次，避免全表重渲染 */
const TotpBrief = React.memo(({ secret }: { secret: string }) => {
    const [code, setCode] = useState('');
    useEffect(() => {
        if (!secret) return;
        const update = () => { try { setCode(totp(secret.replaceAll(' ', ''))); } catch { setCode('---'); } };
        update();
        const iv = setInterval(update, 5000);
        return () => clearInterval(iv);
    }, [secret]);
    if (!secret) return null;
    return <span className="nv-2fa">{code}</span>;
});

/* 单行组件 */
const TableRow = ({
    rec, meta, isSelected, isOpen, onToggle, onCopy, onOpenBrowser, onCloseBrowser, onRun, runConfig, runOrder, runFlag,
    colVis, tagColors, onSetColorTag, tagColWidth, tableMinWidth, onSaveNote, onEditTags, onNoteEditingChange,
    extensions, extensionsCollapsed, extensionLoading, historyCount, historyLastVisit, historyLoading, onShowHistory, loginStatus,
    presetsMap, onEditBadges,
    badgeEditId, setBadgeEditId, badgePresets, handleToggleBadge, handleAddThumbnails, handleRemoveThumbnail, addBadgePreset, setBadgeManagerOpen,
    columnOrder, IPC,
}: {
    rec: any; meta: any; isSelected: boolean; isOpen: boolean;
    onToggle: (id: number, checked: boolean) => void;
    onCopy: (t: string, l: string) => void;
    onOpenBrowser: (ids: React.Key[]) => void;
    onCloseBrowser: (ids: React.Key[]) => void;
    onRun: (type: string, ids?: number[]) => void;
    runConfig: any; runOrder: string[]; runFlag: boolean;
    colVis: ColumnVisibility; tagColors: Record<string, string>;
    onSetColorTag?: (tagName: string) => void;
    tagColWidth: number;
    tableMinWidth: number;
    onSaveNote: (id: React.Key, note: string) => void;
    onEditTags: (id: React.Key) => void;
    onNoteEditingChange: (editing: boolean) => void;
    extensions: any[];
    extensionsCollapsed: boolean;
    extensionLoading: boolean;
    historyCount: number;
    historyLastVisit?: number;
    historyLoading: boolean;
    onShowHistory: (email: string) => void;
    loginStatus?: { status: string; label: string };
    presetsMap: Record<string, any>;
    onEditBadges: (id: React.Key) => void;
    badgeEditId: React.Key | null;
    setBadgeEditId: (id: React.Key | null) => void;
    badgePresets: any[];
    handleToggleBadge: (badgeId: string) => void;
    handleAddThumbnails: (items: any[]) => void;
    handleRemoveThumbnail: (thumbId: string) => void;
    addBadgePreset: (label: string) => string;
    setBadgeManagerOpen: (open: boolean) => void;
    columnOrder: string[];
    IPC?: any;
}) => {
    const tags = stripOrdTags(meta.tags || []).reverse();
    const latestTime = Math.max(historyLastVisit || 0, rec.lastOpenedTimestamp || 0);
    const status = rec.status || 'waiting';
    const pill = statusPillColors[status] || statusPillColors.waiting;
    const statusLabel = getAccountStatusLabel(status, rec.lastVerifiedTimestamp, rec.logs);
    const statusTooltip = getAccountStatusTooltip(status, rec.lastVerifiedTimestamp, rec.logs);
    const [editingNote, setEditingNote] = useState(false);
    const [noteDraft, setNoteDraft] = useState(meta?.note || '');

    useEffect(() => {
        if (!editingNote) setNoteDraft(meta?.note || '');
    }, [meta?.note, editingNote]);

    useEffect(() => {
        return () => {
            if (editingNote) onNoteEditingChange(false);
        };
    }, [editingNote, onNoteEditingChange]);

    const openNoteEditor = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        setEditingNote(true);
        onNoteEditingChange(true);
    }, [onNoteEditingChange]);

    const commitNote = useCallback(() => {
        if (!editingNote) return;
        const next = (noteDraft || '').trim();
        const prev = (meta?.note || '').trim();
        if (next !== prev) onSaveNote(rec.id, next);
        setEditingNote(false);
        onNoteEditingChange(false);
    }, [editingNote, noteDraft, meta?.note, onSaveNote, rec.id, onNoteEditingChange]);

    const cancelNote = useCallback(() => {
        setEditingNote(false);
        setNoteDraft(meta?.note || '');
        onNoteEditingChange(false);
    }, [meta?.note, onNoteEditingChange]);

    return (
        <div className={`nv-row ${isSelected ? 'nv-row--sel' : ''} ${isOpen ? 'nv-row--open' : ''}`}
            style={{ minWidth: tableMinWidth, height: 'var(--row-height-compact)' }}
            onClick={() => {
                onToggle(rec.id, !isSelected);
                IPC?.send('toggleNoteWidget', { email: rec.email, systemDir: rec.directory, onlySwitchIfOpen: true });
            }}>
            <div className="nv-col nv-col--check" onClick={e => e.stopPropagation()}>
                <Checkbox checked={isSelected} onChange={e => onToggle(rec.id, e.target.checked)} />
            </div>
            {columnOrder.map(colKey => {
                if (!colVis[colKey as keyof ColumnVisibility]) return null;

                switch (colKey) {
                    case 'actions':
                        return (
                            <div key="actions" className="nv-col nv-col--actions" onClick={e => e.stopPropagation()}>
                                <Tooltip title={isOpen ? '浏览器已打开' : '浏览器未打开'}>
                                    <span className={`nv-open-dot ${isOpen ? 'nv-open-dot--on' : ''}`} />
                                </Tooltip>
                                <Tooltip title="打开浏览器">
                                    <Button type="text" size="small" className="nv-action-btn"
                                        icon={<Icon icon="mdi:open-in-new" width={16} />} onClick={() => onOpenBrowser([rec.id])} />
                                </Tooltip>
                                <Tooltip title="打开/关闭置顶备注">
                                    <Button type="text" size="small" className="nv-action-btn"
                                        icon={<Icon icon="mdi:note-text-outline" width={16} />}
                                        onClick={() => IPC?.send('toggleNoteWidget', { email: rec.email, systemDir: rec.directory })} />
                                </Tooltip>
                                <Tooltip title="关闭浏览器">
                                    <Button type="text" size="small" danger className="nv-action-btn"
                                        icon={<Icon icon="mdi:close-circle-outline" width={16} />} onClick={() => onCloseBrowser([rec.id])} />
                                </Tooltip>
                                <Dropdown menu={{ items: runOrder.map(type => ({ key: type, label: runConfig[type]?.tooltip || type, onClick: () => onRun(type, [Number(rec.id)]), disabled: !runFlag })) }} trigger={['click']}>
                                    <Tooltip title="运行任务">
                                        <Button type="text" size="small" className="nv-action-btn nv-action-btn--run"
                                            icon={<Icon icon="mdi:play-circle-outline" width={16} />} />
                                    </Tooltip>
                                </Dropdown>
                            </div>
                        );
                    case 'lastRunTime':
                        return (
                            <div key="lastRunTime" className="nv-col nv-col--time">
                                <span className="nv-time">{latestTime ? dayjs(latestTime).format('YYYY-MM-DD HH:mm:ss') : '—'}</span>
                            </div>
                        );
                    case 'email':
                        return (
                            <div key="email" className="nv-col nv-col--email">
                                <Tooltip title="点击复制">
                                    <span className="nv-email" onClick={e => { e.stopPropagation(); onCopy(rec.email || '', '邮箱'); }}>
                                        {rec.email}
                                    </span>
                                </Tooltip>
                            </div>
                        );
                    case 'ext':
                        return (
                            <div key="ext" className="nv-col nv-col--ext" onClick={e => e.stopPropagation()}>
                                <AccountExtensionIcons
                                    extensions={extensions}
                                    collapsed={extensionsCollapsed}
                                    loading={extensionLoading}
                                />
                                <AccountHistoryBadge
                                    email={rec.email}
                                    historyCount={historyCount}
                                    lastVisitTime={historyLastVisit}
                                    loading={historyLoading}
                                    onShowHistory={onShowHistory}
                                />
                            </div>
                        );
                    case 'password':
                        return (
                            <div key="password" className="nv-col nv-col--pwd">
                                <Tooltip title="点击复制密码">
                                    <span className="nv-pwd" onClick={e => { e.stopPropagation(); onCopy(rec.password || '', '密码'); }}>••••••</span>
                                </Tooltip>
                            </div>
                        );
                    case 'twoFactor':
                        return (
                            <div key="twoFactor" className="nv-col nv-col--2fa" onClick={e => e.stopPropagation()}>
                                {rec.twoFactorCode ? (
                                    <span onClick={() => { try { onCopy(totp((rec.twoFactorCode || '').replaceAll(' ', '')), '验证码'); } catch { } }}>
                                        <TotpBrief secret={rec.twoFactorCode} />
                                    </span>
                                ) : <span className="nv-empty-field">—</span>}
                            </div>
                        );
                    case 'runStatus':
                        return (
                            <div key="runStatus" className="nv-col nv-col--status">
                                <Tooltip title={statusTooltip}>
                                    <span className="nv-pill" style={{ backgroundColor: pill.bg, color: pill.text, borderColor: pill.border }}>
                                        {status === 'running' && <Icon icon="mdi:loading" width={12} className="nv-spin" style={{ marginRight: 3 }} />}
                                        {statusLabel}
                                    </span>
                                </Tooltip>
                            </div>
                        );
                    case 'note':
                        return (
                            <div key="note" className="nv-col nv-col--note" onClick={e => e.stopPropagation()}>
                                {editingNote ? (
                                    <Input
                                        size="small"
                                        autoFocus
                                        value={noteDraft}
                                        placeholder="输入备注后回车/失焦保存"
                                        onChange={(e) => setNoteDraft(e.target.value)}
                                        onBlur={commitNote}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' && !e.shiftKey) {
                                                e.preventDefault();
                                                commitNote();
                                            }
                                            if (e.key === 'Escape') {
                                                e.preventDefault();
                                                cancelNote();
                                            }
                                        }}
                                    />
                                ) : (
                                    <>
                                        <Tooltip 
                                            title={
                                                meta.note ? (
                                                    <div 
                                                        className="nv-note-tooltip-content"
                                                        style={{ maxHeight: 200, overflowY: 'auto', fontSize: 12, lineHeight: '1.5' }} 
                                                        dangerouslySetInnerHTML={{ __html: meta.note }} 
                                                    />
                                                ) : '无备注'
                                            }
                                            placement="top"
                                        >
                                            <span className="nv-note-text">
                                                {meta.note ? (() => {
                                                    const clean = meta.note.replace(/<[^>]*>/g, '');
                                                    return clean.length > 12 ? clean.slice(0, 12) + '…' : clean;
                                                })() : '—'}
                                            </span>
                                        </Tooltip>
                                        <Tooltip title="编辑备注">
                                            <Button
                                                type="text"
                                                size="small"
                                                className="nv-action-btn"
                                                icon={<Icon icon="mdi:pencil-outline" width={14} />}
                                                onClick={openNoteEditor}
                                            />
                                        </Tooltip>
                                    </>
                                )}
                            </div>
                        );
                    case 'badges':
                        return (
                            <div key="badges" className="nv-col nv-col--badges" onClick={e => e.stopPropagation()}>
                                <Popover
                                    open={badgeEditId === rec.id}
                                    trigger="click"
                                    placement="bottomLeft"
                                    onOpenChange={(open) => { if (!open) setBadgeEditId(null); }}
                                    content={
                                        badgeEditId === rec.id ? (
                                            <BadgeSelector
                                                selectedBadges={meta.badges || []}
                                                thumbnails={meta.thumbnails || []}
                                                presets={badgePresets}
                                                presetsMap={presetsMap}
                                                onToggleBadge={handleToggleBadge}
                                                onAddThumbnails={handleAddThumbnails}
                                                onRemoveThumbnail={handleRemoveThumbnail}
                                                onManagePresets={() => { setBadgeEditId(null); setBadgeManagerOpen(true); }}
                                                onClose={() => setBadgeEditId(null)}
                                                onQuickAddPreset={addBadgePreset}
                                            />
                                        ) : null
                                    }
                                >
                                    <div>
                                        <BadgeStrip
                                            badges={meta.badges}
                                            thumbnails={meta.thumbnails}
                                            presetsMap={presetsMap}
                                            onEdit={() => onEditBadges(rec.id)}
                                        />
                                    </div>
                                </Popover>
                            </div>
                        );
                    case 'groupTags':
                        return (
                            <div key="groupTags" className="nv-col nv-col--tags" style={{ width: tagColWidth }} onClick={e => e.stopPropagation()}>
                                {tags.map(t => {
                                    const c = tagColors[t];
                                    return <ColorableTag key={t} tagName={t}
                                        className="nv-tag"
                                        color={c}
                                        onOpenColorModal={onSetColorTag}
                                    />;
                                })}
                                <Tooltip title="编辑标签">
                                    <Button
                                        type="text"
                                        size="small"
                                        className="nv-action-btn"
                                        icon={<Icon icon="mdi:tag-edit-outline" width={14} />}
                                        onClick={(e) => { e.stopPropagation(); onEditTags(rec.id); }}
                                    />
                                </Tooltip>
                            </div>
                        );
                    default:
                        return null;
                }
            })}
        </div>
    );
};

export default function AccountTableView({
    allData, sortedData, metaMap, setMetaMap, openMap,
    selectedRowKeys, setSelectedRowKeys, groupList, bookmarkTags,
    tagFilter, setTagFilter, onCopy, onOpenBrowser, onCloseBrowser,
    onRun, onDelete, onBatchTag, onSaveNote, onEditTags, onSelectAll, onInvert, onClear,
    handleNoteEditingChange, runConfig, runOrder, runFlag, onRunFlagChange,
    searchText, onSearchTextChange, onSearch,
    layoutMode, onLayoutModeChange, accountType, onAccountTypeChange, addAccountModal, onManageGroups,
    onReorderGroups, onUpdateGroup, quickGroupTarget, onQuickGroupTargetChange, onQuickAssignGroup, onRemoveFromCurrentGroup,
    columnVisibility, toggleColumnVisibility, tagColors, onSetColorTag,
    extensionMap, extensionsCollapsed, extensionLoading,
    historyMap, historyLoading, onShowHistory,
    IPC, msg,
    onCopyExtensions, onUsageHistory, onCopySelectedTSV, onClearAllNotes, onExportConfig, onImportConfig,
    onCheckLoginStatus, loginStatusMap, onStopTasks, onResetStatus,
    onSaveBadges, onSaveThumbnails,
    activePresetId, onActivePresetIdChange, presetLinks, setPresetModalOpen,
    sortField, sortOrder, onSortChange,
    rowHeight, onRowHeightChange,
    onVisibleAccountsChange,
    onLoadExtensionsFor,
    onOpenMuseInvites,
    museAutoCloseControl,
}: AccountTableViewProps) {
    const [columnOrder, setColumnOrder] = useState<string[]>(() => {
        try {
            const saved = localStorage.getItem('__COLUMN_ORDER__');
            if (saved) {
                const parsed = JSON.parse(saved);
                const defaultCols = ['actions', 'lastRunTime', 'email', 'ext', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'];
                const merged = parsed.filter((c: string) => defaultCols.includes(c));
                defaultCols.forEach(c => {
                    if (!merged.includes(c)) merged.push(c);
                });
                return merged;
            }
        } catch (e) {}
        return ['actions', 'lastRunTime', 'email', 'ext', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'];
    });

    const [sidebarGroup, setSidebarGroup] = useState(() => {
        try { return localStorage.getItem('__NV_SIDEBAR_GROUP__') || '全部'; } catch { return '全部'; }
    });
    // 持久化侧边栏分组选择
    const handleSetSidebarGroup = useCallback((g: string) => {
        setSidebarGroup(g);
        try { localStorage.setItem('__NV_SIDEBAR_GROUP__', g); } catch { }
    }, []);
    const hasSelection = selectedRowKeys.length > 0;

    /* 用途标识 */
    const { presets: badgePresets, setPresets: setBadgePresets, resetPresets: resetBadgePresets, presetsMap: badgePresetsMap, addPreset: addBadgePreset } = useBadgePresets();
    const [badgeEditId, setBadgeEditId] = useState<React.Key | null>(null);
    const [badgeManagerOpen, setBadgeManagerOpen] = useState(false);

    const handleToggleBadge = useCallback((badgeId: string) => {
        if (badgeEditId == null || !onSaveBadges) return;
        const meta = metaMap[badgeEditId as any] || {};
        const current = meta.badges || [];
        const next = current.includes(badgeId)
            ? current.filter((b: string) => b !== badgeId)
            : [...current, badgeId];
        onSaveBadges(badgeEditId, next);
    }, [badgeEditId, metaMap, onSaveBadges]);

    const handleAddThumbnails = useCallback((items: ThumbnailItem[]) => {
        if (badgeEditId == null || !onSaveThumbnails) return;
        const meta = metaMap[badgeEditId as any] || {};
        const current = meta.thumbnails || [];
        onSaveThumbnails(badgeEditId, [...current, ...items]);
    }, [badgeEditId, metaMap, onSaveThumbnails]);

    const handleRemoveThumbnail = useCallback((thumbId: string) => {
        if (badgeEditId == null || !onSaveThumbnails) return;
        const meta = metaMap[badgeEditId as any] || {};
        const current = meta.thumbnails || [];
        onSaveThumbnails(badgeEditId, current.filter((t: any) => t.id !== thumbId));
    }, [badgeEditId, metaMap, onSaveThumbnails]);

    const groupFilteredData = useMemo(() => {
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
                    return bTime - aTime;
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
                // 重复账号按组相邻排列，组内按 id（创建顺序），便于对比后删除多余的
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
        return d;
    }, [sortedData, sidebarGroup, metaMap, openMap, loginStatusMap, historyMap, groupList]);

    /* 列筛选：同列内按模式匹配，不同列之间为“且” */
    const [colFilters, setColFilters] = useState<ColFilterState>(() => {
        try {
            const saved = JSON.parse(localStorage.getItem(COL_FILTERS_STORAGE_KEY) || 'null');
            if (saved) return { ...EMPTY_COL_FILTERS, ...saved };
        } catch { }
        return EMPTY_COL_FILTERS;
    });
    const updateColFilter = useCallback((key: FilterColKey, patch: Partial<ColFilterState[FilterColKey]>) => {
        setColFilters(prev => {
            const next = { ...prev, [key]: { ...prev[key], ...patch } };
            try { localStorage.setItem(COL_FILTERS_STORAGE_KEY, JSON.stringify(next)); } catch { }
            return next;
        });
    }, []);
    const clearColFilters = useCallback(() => {
        setColFilters(EMPTY_COL_FILTERS);
        try { localStorage.removeItem(COL_FILTERS_STORAGE_KEY); } catch { }
    }, []);
    const activeColFilterCount = colFilters.runStatus.values.length + colFilters.groupTags.values.length + colFilters.ext.values.length;

    const getRowTags = useCallback((rec: any): string[] => {
        const tags = stripOrdTags(metaMap[rec.id]?.tags || []);
        return tags.length ? tags : [NO_TAG];
    }, [metaMap]);

    /** 返回 null 表示该账号插件尚未加载 */
    const getRowExts = useCallback((rec: any): string[] | null => {
        const list = extensionMap[String(rec?.id ?? '')] || extensionMap[String(rec?.email ?? '')];
        if (!list) return null;
        const names = list
            .filter((ext: any) => !HIDDEN_EXTENSIONS.some(h => ext?.name?.includes(h) || ext?.id?.includes(h)))
            .map((ext: any) => String(ext?.name || ext?.id || '').trim())
            .filter(Boolean);
        return names.length ? Array.from(new Set(names)) : [NO_EXT];
    }, [extensionMap]);

    const extLoadedCount = useMemo(
        () => groupFilteredData.reduce((n: number, r: any) => n + (getRowExts(r) ? 1 : 0), 0),
        [groupFilteredData, getRowExts],
    );

    const loadAllExtensions = useCallback(() => {
        onLoadExtensionsFor?.(groupFilteredData);
    }, [onLoadExtensionsFor, groupFilteredData]);

    // 启用插件筛选时确保当前范围内的账号都已加载插件数据
    useEffect(() => {
        if (colFilters.ext.values.length > 0) loadAllExtensions();
    }, [colFilters.ext.values.length, loadAllExtensions]);

    const filterOptions = useMemo(() => {
        const count = (map: Map<string, number>, k: string) => map.set(k, (map.get(k) || 0) + 1);
        const status = new Map<string, number>();
        const tags = new Map<string, number>();
        const exts = new Map<string, number>();
        for (const r of groupFilteredData) {
            count(status, getStatusFilterKey(r));
            getRowTags(r).forEach(t => count(tags, t));
            getRowExts(r)?.forEach(e => count(exts, e));
        }
        const toList = (m: Map<string, number>, selected: string[]) => {
            selected.forEach(v => { if (!m.has(v)) m.set(v, 0); }); // 保留已选但当前无数据的项，便于取消
            return Array.from(m, ([value, c]) => ({ value, count: c })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
        };
        return {
            runStatus: toList(status, colFilters.runStatus.values),
            groupTags: toList(tags, colFilters.groupTags.values),
            ext: toList(exts, colFilters.ext.values),
        };
    }, [groupFilteredData, getRowTags, getRowExts, colFilters]);

    const filteredData = useMemo(() => {
        if (!activeColFilterCount) return groupFilteredData;
        const match = (rowVals: string[], f: { values: string[]; mode: 'any' | 'all' }) =>
            f.mode === 'all' ? f.values.every(v => rowVals.includes(v)) : f.values.some(v => rowVals.includes(v));
        return groupFilteredData.filter((r: any) => {
            if (colFilters.runStatus.values.length && !colFilters.runStatus.values.includes(getStatusFilterKey(r))) return false;
            if (colFilters.groupTags.values.length && !match(getRowTags(r), colFilters.groupTags)) return false;
            if (colFilters.ext.values.length) {
                const exts = getRowExts(r);
                if (!exts || !match(exts, colFilters.ext)) return false;
            }
            return true;
        });
    }, [groupFilteredData, colFilters, activeColFilterCount, getRowTags, getRowExts]);

    const renderColFilter = (key: FilterColKey) => {
        if (key === 'runStatus') {
            return (
                <ColumnFilterButton title="登录状态" options={filterOptions.runStatus}
                    selected={colFilters.runStatus.values} mode="any"
                    onChange={(values) => updateColFilter('runStatus', { values })} />
            );
        }
        if (key === 'groupTags') {
            return (
                <ColumnFilterButton title="标签" options={filterOptions.groupTags} showMode
                    selected={colFilters.groupTags.values} mode={colFilters.groupTags.mode}
                    onChange={(values) => updateColFilter('groupTags', { values })}
                    onModeChange={(mode) => updateColFilter('groupTags', { mode })} />
            );
        }
        const total = groupFilteredData.length;
        return (
            <ColumnFilterButton title="插件" options={filterOptions.ext} showMode
                selected={colFilters.ext.values} mode={colFilters.ext.mode}
                onChange={(values) => updateColFilter('ext', { values })}
                onModeChange={(mode) => updateColFilter('ext', { mode })}
                onOpen={loadAllExtensions}
                hint={extLoadedCount < total ? `插件数据加载中 ${extLoadedCount}/${total}，选项会陆续出现` : undefined} />
        );
    };

    /* 分页 */
    const [currentPage, setCurrentPage] = useState(1);
    const [pageSize, setPageSize] = useState(() => {
        try {
            const stored = Number(localStorage.getItem('__NV_PAGE_SIZE__')) || 50;
            return Math.min(MAX_TABLE_PAGE_SIZE, Math.max(MIN_TABLE_PAGE_SIZE, Math.floor(stored)));
        } catch { return 50; }
    });
    const [customPageSize, setCustomPageSize] = useState<number | null>(pageSize);
    useEffect(() => { setCustomPageSize(pageSize); }, [pageSize]);
    const applyCustomPageSize = () => {
        if (customPageSize == null || !Number.isFinite(customPageSize)) return;
        const safeSize = Math.min(MAX_TABLE_PAGE_SIZE, Math.max(MIN_TABLE_PAGE_SIZE, Math.floor(customPageSize)));
        setPageSize(safeSize);
        setCustomPageSize(safeSize);
        setCurrentPage(1);
        try { localStorage.setItem('__NV_PAGE_SIZE__', String(safeSize)); } catch {}
    };
    // 数据变化时重置到第一页
    useEffect(() => { setCurrentPage(1); }, [sidebarGroup, searchText, colFilters]);
    const totalCount = filteredData.length;
    const pagedData = useMemo(() => {
        const start = (currentPage - 1) * pageSize;
        return filteredData.slice(start, start + pageSize);
    }, [filteredData, currentPage, pageSize]);

    const {
        containerRef: tableScrollRef,
        onScroll: onTableScroll,
        startIndex: visibleStartIndex,
        endIndex: visibleEndIndex,
        totalHeight: virtualTableHeight,
        offsetY: virtualTableOffsetY,
    } = useVirtualScroll(pagedData.length, rowHeight, 8);
    const visiblePagedData = useMemo(
        () => pagedData.slice(visibleStartIndex, visibleEndIndex + 1),
        [pagedData, visibleStartIndex, visibleEndIndex],
    );

    useEffect(() => {
        onVisibleAccountsChange?.(visiblePagedData);
    }, [visiblePagedData, onVisibleAccountsChange]);

    /* 动态计算标签列宽度 - 根据所有行中最多的标签数 */
    const tagColWidth = useMemo(() => {
        if (!columnVisibility.groupTags) return 0;
        let maxLen = 0;
        for (const rec of filteredData) {
            const meta = metaMap[rec.id];
            const tags = stripOrdTags(meta?.tags || []);
            // 每个标签: 字符数 * 8px + 16px padding, 标签间 gap 4px
            const totalW = tags.reduce((sum: number, t: string) => sum + t.length * 8 + 16, 0) + Math.max(0, tags.length - 1) * 4;
            if (totalW > maxLen) maxLen = totalW;
        }
        return Math.min(Math.max(maxLen, 100), 600); // 最小100, 最大600
    }, [filteredData, metaMap, columnVisibility.groupTags]);

    /* 计算表格总宽度 - 所有列固定宽度之和 */
    const tableMinWidth = useMemo(() => {
        let w = 36; // check is always visible
        if (columnVisibility.actions) w += 120;
        if (columnVisibility.lastRunTime) w += 152;
        if (columnVisibility.email) w += 180;
        if (columnVisibility.ext) w += 132;
        if (columnVisibility.password) w += 66;
        if (columnVisibility.twoFactor) w += 72;
        if (columnVisibility.runStatus) w += 104;
        if (columnVisibility.note) w += 140;
        if (columnVisibility.badges) w += 180;
        if (columnVisibility.groupTags) w += tagColWidth;
        return w;
    }, [columnVisibility, tagColWidth]);

    // 全选：只选当前分页
    const handleSelectAllFiltered = useCallback(() => {
        setSelectedRowKeys(pagedData.map((d: any) => d.id));
    }, [pagedData, setSelectedRowKeys]);

    // 反选：当前分页内反转
    const handleInvertPage = useCallback(() => {
        const pageIds = new Set(pagedData.map((d: any) => d.id));
        const currentSelected = new Set(selectedRowKeys.map(Number));
        const next: React.Key[] = [];
        // 保留不在当前页的选中项
        for (const k of selectedRowKeys) {
            if (!pageIds.has(Number(k))) next.push(k);
        }
        // 反转当前页
        for (const id of pageIds) {
            if (!currentSelected.has(id)) next.push(id);
        }
        setSelectedRowKeys(next);
    }, [pagedData, selectedRowKeys, setSelectedRowKeys]);

    const handleToggleRow = useCallback((id: number, checked: boolean) => {
        setSelectedRowKeys((prev: React.Key[]) =>
            checked ? [...prev, id] : prev.filter(k => k !== id));
    }, [setSelectedRowKeys]);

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
                            <Popover
                                trigger="click"
                                placement="bottomLeft"
                                content={
                                    <div style={{ maxHeight: 320, overflow: 'auto', padding: 6, minWidth: 160 }}>
                                        <Checkbox.Group
                                            value={tagFilter}
                                            onChange={(vals) => setTagFilter(vals as string[])}
                                            style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                                        >
                                            {[...new Set([...groupList, ...bookmarkTags])].map(t => <Checkbox key={t} value={t}>{t}</Checkbox>)}
                                        </Checkbox.Group>
                                        <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 8, paddingTop: 8, display: 'flex', gap: 6, alignItems: 'center' }}>
                                            <Button size="small" onClick={() => setTagFilter([])}>清空</Button>
                                            <Button size="small" onClick={() => setTagFilter([...new Set([...groupList, ...bookmarkTags])])}>全选</Button>
                                        </div>
                                    </div>
                                }
                            >
                                <Button size="small" icon={<Icon icon="mdi:filter-outline" width={14} />}>
                                    筛选{tagFilter.length ? `（${tagFilter.length}）` : ''}
                                </Button>
                            </Popover>
                            {tagFilter.length > 0 && (
                                <Button type="text" size="small" icon={<Icon icon="mdi:filter-off" width={14} />}
                                    onClick={() => setTagFilter([])} style={{ color: '#94a3b8' }}>
                                    清空
                                </Button>
                            )}
                            {activeColFilterCount > 0 && (
                                <Tooltip title={[
                                    colFilters.runStatus.values.length ? `登录状态：${colFilters.runStatus.values.join('、')}` : '',
                                    colFilters.groupTags.values.length ? `标签：${colFilters.groupTags.values.join('、')}` : '',
                                    colFilters.ext.values.length ? `插件：${colFilters.ext.values.join('、')}` : '',
                                ].filter(Boolean).join('\n')} overlayStyle={{ whiteSpace: 'pre-line' }}>
                                    <Button size="small" type="primary" ghost icon={<Icon icon="mdi:filter-remove-outline" width={14} />}
                                        onClick={clearColFilters}>
                                        列筛选 {activeColFilterCount} · 清除
                                    </Button>
                                </Tooltip>
                            )}
                            <Popover
                                trigger="click"
                                placement="bottomLeft"
                                content={
                                    <div style={{ width: 240, padding: '8px 4px' }}>
                                        <div style={{ fontWeight: 600, marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                            <span>行高调整</span>
                                            <span style={{ fontSize: 12, color: 'var(--text-subtle)', fontWeight: 'normal' }}>{rowHeight}px</span>
                                        </div>
                                        
                                        <div style={{ marginBottom: 12 }}>
                                            <div style={{ fontSize: 12, color: 'var(--text-subtle)', marginBottom: 6 }}>预设档位</div>
                                            <div style={{ display: 'flex', gap: 4 }}>
                                                {[
                                                    { label: '紧凑', value: 34 },
                                                    { label: '标准', value: 44 },
                                                    { label: '宽松', value: 60 },
                                                    { label: '超宽', value: 80 }
                                                ].map(preset => (
                                                    <Button
                                                        key={preset.value}
                                                        size="small"
                                                        type={rowHeight === preset.value ? 'primary' : 'default'}
                                                        onClick={() => onRowHeightChange(preset.value)}
                                                        style={{ flex: 1, padding: 0 }}
                                                    >
                                                        {preset.label}
                                                    </Button>
                                                ))}
                                            </div>
                                        </div>

                                        <div>
                                            <div style={{ fontSize: 12, color: 'var(--text-subtle)', marginBottom: 4 }}>自定义滑杆</div>
                                            <Slider
                                                min={30}
                                                max={230}
                                                value={rowHeight}
                                                onChange={onRowHeightChange}
                                                tooltip={{ formatter: (val) => `${val}px` }}
                                            />
                                        </div>
                                    </div>
                                }
                            >
                                <Button
                                    size="small"
                                    icon={<Icon icon="mdi:format-line-spacing" />}
                                >
                                    行高 ({rowHeight}px)
                                </Button>
                            </Popover>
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
                                <Tooltip title="经典视图"><button className={`nv-layout-btn ${layoutMode === 'classic' ? 'nv-layout-btn--active' : ''}`} onClick={() => onLayoutModeChange('classic')}><Icon icon="mdi:view-list" width={16} /></button></Tooltip>
                                <Tooltip title="全宽表格"><button className={`nv-layout-btn ${layoutMode === 'table' ? 'nv-layout-btn--active' : ''}`} onClick={() => onLayoutModeChange('table')}><Icon icon="mdi:table" width={16} /></button></Tooltip>
                                <Tooltip title="三栏详情"><button className={`nv-layout-btn ${layoutMode === 'detail' ? 'nv-layout-btn--active' : ''}`} onClick={() => onLayoutModeChange('detail')}><Icon icon="mdi:view-column" width={16} /></button></Tooltip>
                            </div>



                            <div className="nv-quick-group-wrap">
                                <AntSelect
                                    size="small"
                                    value={quickGroupTarget || undefined}
                                    placeholder="选择分组"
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

                            <Popover
                                trigger="click"
                                placement="bottomRight"
                                content={
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 180, padding: '4px 0' }}>
                                        <div style={{ fontWeight: 500, borderBottom: '1px solid rgba(0,0,0,0.06)', paddingBottom: 6, marginBottom: 4, fontSize: 13, color: '#334155', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                            <span>调整列显示和顺序</span>
                                            <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 12 }} onClick={() => {
                                                const defaultOrder = ['actions', 'lastRunTime', 'email', 'ext', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'];
                                                setColumnOrder(defaultOrder);
                                                localStorage.setItem('__COLUMN_ORDER__', JSON.stringify(defaultOrder));
                                            }}>
                                                恢复默认顺序
                                            </Button>
                                        </div>
                                        <DragDropContext onDragEnd={(result) => {
                                            const { destination, source } = result;
                                            if (!destination || destination.index === source.index) return;
                                            const newOrder = Array.from(columnOrder);
                                            const [removed] = newOrder.splice(source.index, 1);
                                            newOrder.splice(destination.index, 0, removed);
                                            setColumnOrder(newOrder);
                                            try {
                                                localStorage.setItem('__COLUMN_ORDER__', JSON.stringify(newOrder));
                                            } catch (e) {}
                                        }}>
                                            <Droppable droppableId="column-settings-list">
                                                {(provided) => (
                                                    <div
                                                        ref={provided.innerRef}
                                                        {...provided.droppableProps}
                                                        style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                                                    >
                                                        {columnOrder.map((key, idx) => {
                                                            const label = COL_LABELS[key];
                                                            if (!label) return null;
                                                            return (
                                                                <Draggable key={key} draggableId={key} index={idx}>
                                                                    {(p) => (
                                                                        <div
                                                                            ref={p.innerRef}
                                                                            {...p.draggableProps}
                                                                            style={{
                                                                                ...p.draggableProps.style,
                                                                                display: 'flex',
                                                                                alignItems: 'center',
                                                                                justifyContent: 'space-between',
                                                                                padding: '4px 6px',
                                                                                borderRadius: 4,
                                                                                background: 'var(--color-bg-container, #fff)',
                                                                                border: '1px solid rgba(0,0,0,0.04)',
                                                                                boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
                                                                            }}
                                                                        >
                                                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                                                                                <Checkbox
                                                                                    checked={!!columnVisibility[key as keyof ColumnVisibility]}
                                                                                    onChange={() => toggleColumnVisibility(key as keyof ColumnVisibility)}
                                                                                />
                                                                                <span style={{ fontSize: 13, userSelect: 'none' }}>{label}</span>
                                                                            </div>
                                                                            <span {...p.dragHandleProps} style={{ cursor: 'grab', display: 'flex', alignItems: 'center', color: '#94a3b8' }}>
                                                                                <Icon icon="mdi:menu" width={16} />
                                                                            </span>
                                                                        </div>
                                                                    )}
                                                                </Draggable>
                                                            );
                                                        })}
                                                        {provided.placeholder}
                                                    </div>
                                                )}
                                            </Droppable>
                                        </DragDropContext>
                                    </div>
                                }
                            >
                                <Tooltip title="列显示设置">
                                    <button className="nv-layout-btn" style={{ marginLeft: 2 }}>
                                        <Icon icon="mdi:table-cog" width={16} />
                                    </button>
                                </Tooltip>
                            </Popover>
                            <div className="new-toolbar-run-switch">
                                <span className="nv-run-label">运行</span>
                                <Switch size="small" checked={runFlag} onChange={onRunFlagChange} />
                            </div>
                        </div>
                    </div>
                </div>

                {/* 主内容 */}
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

                    <div className="nv-content-area">
                        <div ref={tableScrollRef} onScroll={onTableScroll} className="nv-table-main" style={{ overflow: 'auto' }}>
                            <div className="nv-table-header" style={{ minWidth: tableMinWidth }}>
                                <div className="nv-col nv-col--check">
                                    <Checkbox
                                        indeterminate={pagedData.some((d: any) => selectedRowKeys.includes(d.id)) && !pagedData.every((d: any) => selectedRowKeys.includes(d.id))}
                                        checked={pagedData.length > 0 && pagedData.every((d: any) => selectedRowKeys.includes(d.id))}
                                        onChange={e => e.target.checked ? handleSelectAllFiltered() : setSelectedRowKeys(prev => prev.filter(k => !pagedData.some((d: any) => d.id === k)))} />
                                </div>
                                {columnOrder.map(colKey => {
                                    if (!columnVisibility[colKey as keyof ColumnVisibility]) return null;

                                    const headerProps = {
                                        label: COL_LABELS[colKey] || colKey,
                                        colKey,
                                        onToggle: (k: string) => toggleColumnVisibility(k as any),
                                        sortField,
                                        sortOrder,
                                        onSortChange,
                                    };

                                    switch (colKey) {
                                        case 'actions':
                                            return <div key="actions" className="nv-col nv-col--actions"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'lastRunTime':
                                            return <div key="lastRunTime" className="nv-col nv-col--time"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'email':
                                            return <div key="email" className="nv-col nv-col--email"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'ext':
                                            return <div key="ext" className="nv-col nv-col--ext"><ColHeaderToggle {...headerProps} filter={renderColFilter('ext')} /></div>;
                                        case 'password':
                                            return <div key="password" className="nv-col nv-col--pwd"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'twoFactor':
                                            return <div key="twoFactor" className="nv-col nv-col--2fa"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'runStatus':
                                            return <div key="runStatus" className="nv-col nv-col--status"><ColHeaderToggle {...headerProps} filter={renderColFilter('runStatus')} /></div>;
                                        case 'note':
                                            return <div key="note" className="nv-col nv-col--note"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'badges':
                                            return <div key="badges" className="nv-col nv-col--badges"><ColHeaderToggle {...headerProps} /></div>;
                                        case 'groupTags':
                                            return <div key="groupTags" className="nv-col nv-col--tags" style={{ width: tagColWidth }}><ColHeaderToggle {...headerProps} filter={renderColFilter('groupTags')} /></div>;
                                        default:
                                            return null;
                                    }
                                })}
                            </div>

                            {/* 已隐藏列恢复按钮 */}
                            {columnOrder.some((k) => !columnVisibility[k as keyof ColumnVisibility]) && (
                                <div className="nv-hidden-cols-bar" style={{
                                    display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px',
                                    background: 'rgba(59,130,246,0.04)', borderBottom: '1px solid rgba(0,0,0,0.04)',
                                    fontSize: 11, color: '#94a3b8', position: 'sticky', top: 38, zIndex: 1,
                                }}>
                                    <Icon icon="mdi:eye-off" width={13} style={{ opacity: 0.5 }} />
                                    <span>已隐藏:</span>
                                    {columnOrder.filter((k) => !columnVisibility[k as keyof ColumnVisibility]).map((k) => {
                                        const label = COL_LABELS[k];
                                        return (
                                            <Tooltip key={k} title={`显示「${label}」列`}>
                                                <button
                                                    onClick={() => toggleColumnVisibility(k as keyof ColumnVisibility)}
                                                    style={{
                                                        border: '1px solid rgba(59,130,246,0.2)', background: 'rgba(59,130,246,0.06)',
                                                        borderRadius: 4, padding: '1px 8px', cursor: 'pointer', fontSize: 11,
                                                        color: '#3b82f6', display: 'inline-flex', alignItems: 'center', gap: 3,
                                                        transition: 'all 0.15s',
                                                    }}
                                                    onMouseEnter={e => { e.currentTarget.style.background = 'rgba(59,130,246,0.15)'; }}
                                                    onMouseLeave={e => { e.currentTarget.style.background = 'rgba(59,130,246,0.06)'; }}
                                                >
                                                    <Icon icon="mdi:eye-outline" width={12} />
                                                    {label}
                                                </button>
                                            </Tooltip>
                                        );
                                    })}
                                </div>
                            )}
                            {/* 分页内容 */}
                            {filteredData.length === 0 ? (
                                <div className="nv-table-empty">
                                    <Icon icon="mdi:inbox-outline" width={48} />
                                    <p>暂无数据</p>
                                </div>
                            ) : (
                                <div style={{ height: virtualTableHeight, position: 'relative', minWidth: tableMinWidth }}>
                                    <div style={{ position: 'absolute', top: virtualTableOffsetY, left: 0, right: 0 }}>
                                    {visiblePagedData.map((rec: any) => {
                                        const extKey = String(rec?.id ?? rec?.email ?? '');
                                        const emailKey = String(rec?.email ?? '');
                                        const extensions = extensionMap[extKey] || extensionMap[emailKey] || [];
                                        const extLoading = !!extensionLoading[extKey] || !!extensionLoading[emailKey];
                                        return (
                                            <TableRow
                                                key={rec.id}
                                                rec={rec}
                                                meta={metaMap[rec.id] || { tags: [], note: '' }}
                                                isSelected={selectedRowKeys.includes(rec.id)}
                                                isOpen={!!openMap[rec.id]}
                                                onToggle={handleToggleRow}
                                                onCopy={onCopy}
                                                onOpenBrowser={onOpenBrowser}
                                                onCloseBrowser={onCloseBrowser}
                                                onRun={onRun}
                                                runConfig={runConfig}
                                                runOrder={runOrder}
                                                runFlag={runFlag}
                                                colVis={columnVisibility}
                                                tagColors={tagColors}
                                                onSetColorTag={onSetColorTag}
                                                tagColWidth={tagColWidth}
                                                tableMinWidth={tableMinWidth}
                                                onSaveNote={onSaveNote}
                                                onEditTags={onEditTags}
                                                onNoteEditingChange={handleNoteEditingChange}
                                                extensions={extensions}
                                                extensionsCollapsed={extensionsCollapsed}
                                                extensionLoading={extLoading}
                                                historyCount={historyMap[rec.email]?.count || 0}
                                                historyLastVisit={historyMap[rec.email]?.lastVisit}
                                                historyLoading={!!historyLoading[rec.email]}
                                                onShowHistory={onShowHistory}
                                                loginStatus={loginStatusMap?.[rec.id]}
                                                presetsMap={badgePresetsMap}
                                                onEditBadges={(id) => setBadgeEditId(id)}
                                                badgeEditId={badgeEditId}
                                                setBadgeEditId={setBadgeEditId}
                                                badgePresets={badgePresets}
                                                handleToggleBadge={handleToggleBadge}
                                                handleAddThumbnails={handleAddThumbnails}
                                                handleRemoveThumbnail={handleRemoveThumbnail}
                                                addBadgePreset={addBadgePreset}
                                                setBadgeManagerOpen={setBadgeManagerOpen}
                                                columnOrder={columnOrder}
                                                IPC={IPC}
                                            />
                                        );
                                    })}
                                    </div>
                                </div>
                            )}

                        </div>

                        {/* 分页控件 */}
                        {totalCount > 0 && (
                            <div className="nv-pagination-bar" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                                <span className="nv-pagination-info">共 {totalCount} 条</span>
                                <Pagination
                                    current={currentPage}
                                    pageSize={pageSize}
                                    total={totalCount}
                                    showSizeChanger
                                    pageSizeOptions={Array.from(new Set(['4', '10', '20', '30', '50', '80', '100', '200', '500', '1000', '2000', '5000', String(pageSize)])).sort((a, b) => Number(a) - Number(b))}
                                    size="small"
                                    onChange={(page, size) => {
                                        const safeSize = Math.min(MAX_TABLE_PAGE_SIZE, Math.max(MIN_TABLE_PAGE_SIZE, Math.floor(size)));
                                        if (size !== pageSize) {
                                            setPageSize(safeSize);
                                            setCurrentPage(1);
                                            try { localStorage.setItem('__NV_PAGE_SIZE__', String(safeSize)); } catch { }
                                        } else {
                                            setCurrentPage(page);
                                        }
                                    }}
                                />
                                <Popover
                                    content={
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                            <span style={{ fontSize: 13 }}>每页条数:</span>
                                            <InputNumber
                                                size="small"
                                                min={MIN_TABLE_PAGE_SIZE}
                                                precision={0}
                                                value={customPageSize}
                                                onChange={val => setCustomPageSize(val == null ? null : Number(val))}
                                                onPressEnter={applyCustomPageSize}
                                                style={{ width: 90 }}
                                            />
                                            <Button size="small" type="primary" onClick={applyCustomPageSize}>应用</Button>
                                            <Button size="small" onClick={() => {
                                                const all = Math.max(MIN_TABLE_PAGE_SIZE, totalCount);
                                                setPageSize(all);
                                                setCustomPageSize(all);
                                                setCurrentPage(1);
                                                try { localStorage.setItem('__NV_PAGE_SIZE__', String(all)); } catch { }
                                            }}>显示全部</Button>
                                        </div>
                                    }
                                    title="自定义分页"
                                    trigger="click"
                                >
                                    <Button size="small" type="text" icon={<Icon icon="mdi:pencil-outline" width={14} />} style={{ color: '#94a3b8' }} title="自定义每页条数">自定义</Button>
                                </Popover>
                            </div>
                        )}

                        {hasSelection && (
                            <div className="nv-batch-bar">
                                <Space.Compact size="small" style={{ marginRight: 8, flexShrink: 0 }}>
                                    <Button type="primary" style={{ backgroundColor: '#e2e8f0', color: '#334155', borderColor: '#cbd5e1', cursor: 'default' }}>已选择 {selectedRowKeys.length} 个</Button>
                                    <Tooltip title="反选当前页"><Button icon={<Icon icon="mdi:select-inverse" width={14} />} onClick={handleInvertPage} /></Tooltip>
                                    <Tooltip title="取消全选"><Button icon={<Icon icon="mdi:close" width={14} />} onClick={() => setSelectedRowKeys([])} /></Tooltip>
                                </Space.Compact>
                                
                                <div className="nv-batch-actions">
                                    <Space.Compact size="small">
                                        <Button icon={<Icon icon="mdi:window-open" width={14} />} onClick={() => onOpenBrowser(selectedRowKeys)}>批量打开</Button>
                                        <Button icon={<Icon icon="mdi:close-circle-outline" width={14} />} onClick={() => onCloseBrowser(selectedRowKeys)}>批量关闭</Button>
                                    </Space.Compact>

                                    <Space.Compact size="small">
                                        <Button danger icon={<Icon icon="mdi:stop-circle-outline" width={14} />} onClick={onStopTasks}>停止任务</Button>
                                        <Button icon={<Icon icon="mdi:refresh" width={14} />} onClick={onResetStatus}>重置状态</Button>
                                    </Space.Compact>

                                    <Space.Compact size="small">
                                        <Button icon={<Icon icon="mdi:tag-multiple-outline" width={14} />} onClick={onBatchTag}>批量标签</Button>
                                        <Button danger icon={<Icon icon="mdi:folder-remove-outline" width={14} />} onClick={() => onRemoveFromCurrentGroup()}>从当前移除</Button>
                                        <Button onClick={() => onRemoveFromCurrentGroup(undefined, true)}>保留当前分组，移除其他分组</Button>
                                        <Button type="primary" ghost disabled={!quickGroupTarget} icon={<Icon icon="mdi:folder-plus-outline" width={14} />} onClick={() => onQuickAssignGroup()}>
                                            {quickGroupTarget ? `放入 ${quickGroupTarget}` : '放入快捷分组'}
                                        </Button>
                                    </Space.Compact>

                                    <Space.Compact size="small">
                                        <Dropdown menu={{
                                            items: [
                                                { key: 'checkLogin', label: '检测会话有效性(离线)', icon: <Icon icon="mdi:login" width={14} />, onClick: onCheckLoginStatus },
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
                                            <Button icon={<Icon icon="mdi:dots-horizontal" width={14} />}>更多操作</Button>
                                        </Dropdown>
                                        <Button danger icon={<Icon icon="mdi:delete-outline" width={14} />} onClick={onDelete}>删除</Button>
                                    </Space.Compact>
                                </div>
                                <div className="nv-batch-actions">
                                    <span className="nv-batch-label">批量登录注册:</span>
                                    {runOrder.map(type => {
                                        const cfg = runConfig[type];
                                        const icon = cfg?.icon;
                                        const iconEl = icon ? (
                                            icon.type === 'iconify'
                                                ? <Icon icon={icon.name} width={18} height={18} />
                                                : <img src={icon.src} alt={icon.alt} style={{ width: 18, height: 18, objectFit: 'contain', borderRadius: 3 }} />
                                        ) : null;
                                        return (
                                            <Tooltip key={type} title={cfg?.tooltip}>
                                                <Button size="small" type="primary" ghost disabled={!runFlag}
                                                    icon={iconEl}
                                                    onClick={() => onRun(type)}>{cfg?.shortLabel}</Button>
                                            </Tooltip>
                                        );
                                    })}
                                    {museAutoCloseControl}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            </div>
            <BadgePresetManager
                open={badgeManagerOpen}
                presets={badgePresets}
                onSave={setBadgePresets}
                onReset={resetBadgePresets}
                onClose={() => setBadgeManagerOpen(false)}
            />
        </div>
    );
}
