import React, { useState, useMemo, useCallback, useEffect } from 'react';
import { Checkbox, Tooltip, Tag, Button, Dropdown, Popover, Space, Input, Switch, Pagination, Select as AntSelect, InputNumber, Slider, Modal } from 'antd';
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
import type { FirefoxAccountBinding } from '@mainTypes';
import type { FbBanCheckRecord } from '@main/modules/FbBanEmailChecker';
import type { MuseWorkerCard } from '@main/musePool/types';
import type { MuseCloudLinkRecord } from '@main/modules/MuseCloudLinkStore';
import type { FlowPoolAccountSnapshot, FlowPoolState } from '@main/flowPool/types';
import { formatQuotaDisplay } from '@renderer/utils/museQuota';
import { buildFlowAccountDisplayMap, extractFlowAccountSnapshot, type FlowAccountDisplayInfo } from '@renderer/utils/flowPoolAccountDisplay';
import { AiPlatformRunBar, buildGroupedRunMenuItems } from '../components/AiPlatformRunBar';

const MIN_TABLE_PAGE_SIZE = 1;
// 表格使用虚拟滚动，只渲染可见行，每页条数不再实际限制
const MAX_TABLE_PAGE_SIZE = 1_000_000;

const OUTLOOK_EMAIL_RE = /@(outlook|hotmail|live|msn)\.[a-z0-9.-]+$/i;
const GMAIL_EMAIL_RE = /@(gmail|googlemail)\.[a-z0-9.-]+$/i;
function isOutlookEmailAddress(email?: string): boolean {
    return OUTLOOK_EMAIL_RE.test(String(email || '').trim());
}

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
    badges: boolean; actions: boolean; ext: boolean; fbBanStatus: boolean; gmailLoginStatus: boolean; employeeNumber: boolean; firefoxInstance: boolean; firefoxGoogleLogin: boolean; museSync: boolean; museQuota: boolean; museCloudLink: boolean; googleMuseLink: boolean;
    flowPoints: boolean; flowResetTime: boolean; flowLastUsed: boolean;
};

const COL_LABELS: Record<string, string> = {
    actions: '操作',
    lastRunTime: '最新打开时间',
    email: '邮箱',
    flowPoints: 'Flow 积分',
    flowResetTime: 'Flow 每日更新点数时间',
    flowLastUsed: 'Flow 最近使用(轮换池)',
    firefoxInstance: '火狐实例',
    firefoxGoogleLogin: '火狐邮箱登录',
    museSync: 'Muse 同步登录',
    museQuota: 'Muse 额度',
    museCloudLink: 'Muse 云端',
    googleMuseLink: 'Google 关联',
    ext: '插件',
    password: '密码',
    twoFactor: '2FA',
    runStatus: '登录状态',
    note: '备注',
    badges: '用途标识',
    groupTags: '标签',
    fbBanStatus: 'FB封号',
    gmailLoginStatus: '邮箱登录',
    employeeNumber: '员工编号',
};

const COL_WIDTHS = {
    actions: 192,
    lastRunTime: 168,
    email: 210,
    flowPoints: 140,
    flowResetTime: 196,
    flowLastUsed: 206,
    firefoxInstance: 190,
    firefoxGoogleLogin: 146,
    museSync: 158,
    museQuota: 162,
    museCloudLink: 136,
    googleMuseLink: 142,
    employeeNumber: 132,
    fbBanStatus: 136,
    gmailLoginStatus: 112,
    ext: 148,
    password: 118,
    twoFactor: 118,
    runStatus: 156,
    note: 156,
    badges: 180,
} as const;

const isColumnVisible = (vis: ColumnVisibility, key: string): boolean =>
    (key === 'flowPoints' || key === 'flowResetTime' || key === 'flowLastUsed' || key === 'firefoxGoogleLogin' || key === 'museQuota' || key === 'museCloudLink' || key === 'googleMuseLink' || key === 'fbBanStatus' || key === 'gmailLoginStatus')
        ? vis[key] !== false
        : !!vis[key as keyof ColumnVisibility];

/* ---------------- 列筛选 ---------------- */
type FilterColKey =
    | 'actions'
    | 'lastRunTime'
    | 'email'
    | 'flowPoints'
    | 'flowResetTime'
    | 'flowLastUsed'
    | 'firefoxInstance'
    | 'firefoxGoogleLogin'
    | 'museSync'
    | 'museQuota'
    | 'museCloudLink'
    | 'googleMuseLink'
    | 'employeeNumber'
    | 'fbBanStatus'
    | 'gmailLoginStatus'
    | 'ext'
    | 'password'
    | 'twoFactor'
    | 'runStatus'
    | 'note'
    | 'badges'
    | 'groupTags';

const ALL_FILTER_COL_KEYS: FilterColKey[] = [
    'actions', 'lastRunTime', 'email', 'flowPoints', 'flowResetTime', 'flowLastUsed',
    'firefoxInstance', 'firefoxGoogleLogin', 'museSync', 'museQuota',
    'museCloudLink', 'googleMuseLink', 'employeeNumber', 'fbBanStatus', 'gmailLoginStatus', 'ext',
    'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags',
];

type FilterMode = 'all' | 'any' | 'exclude' | 'exclude_any';
const VALID_FILTER_MODES: FilterMode[] = ['all', 'any', 'exclude', 'exclude_any'];
const FILTER_MODE_LABELS: Record<FilterMode, string> = {
    all: '包含全部',
    any: '包含之一',
    exclude: '不包含任一',
    exclude_any: '非全部包含',
};
const FILTER_MODE_HINTS: Record<FilterMode, string> = {
    all: '规则：须同时包含全部勾选项 / 关键词',
    any: '规则：包含任意一个勾选项 / 关键词即保留',
    exclude: '规则：含任意一个勾选项 / 关键词即排除',
    exclude_any: '规则：仅排除同时包含全部勾选项 / 关键词的行',
};
const FILTER_MODE_OPTIONS: { label: string; value: FilterMode }[] = [
    { label: '包含全部', value: 'all' },
    { label: '包含之一', value: 'any' },
    { label: '不包含任一', value: 'exclude' },
    { label: '非全部包含', value: 'exclude_any' },
];

type ColFilterEntry = { values: string[]; mode: FilterMode; keyword: string };
type ColFilterState = Partial<Record<FilterColKey, ColFilterEntry>>;
const COL_FILTERS_STORAGE_KEY = '__NV_COL_FILTERS__';
const EMPTY_FILTER_ENTRY: ColFilterEntry = { values: [], mode: 'any', keyword: '' };

function normalizeFilterEntry(raw: any): ColFilterEntry {
    if (!raw || typeof raw !== 'object') return EMPTY_FILTER_ENTRY;
    const values = Array.isArray(raw.values) ? raw.values.filter((v: unknown) => typeof v === 'string') : [];
    const mode: FilterMode = VALID_FILTER_MODES.includes(raw.mode) ? raw.mode : 'any';
    const keyword = typeof raw.keyword === 'string' ? raw.keyword : '';
    return { values, mode, keyword };
}

function getColFilter(state: ColFilterState, key: FilterColKey): ColFilterEntry {
    return state[key] ? normalizeFilterEntry(state[key]) : EMPTY_FILTER_ENTRY;
}

function isColFilterActive(entry: ColFilterEntry): boolean {
    return entry.values.length > 0 || entry.keyword.trim().length > 0;
}

function parseFilterKeywords(raw: string): string[] {
    return raw
        .trim()
        .split(/[\s,，、;；]+/)
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}

function matchValuesByMode(rowVals: string[], selected: string[], mode: FilterMode): boolean {
    if (!selected.length) return true;
    switch (mode) {
        case 'all':
            return selected.every(v => rowVals.includes(v));
        case 'any':
            return selected.some(v => rowVals.includes(v));
        case 'exclude':
            return selected.every(v => !rowVals.includes(v));
        case 'exclude_any':
            return selected.some(v => !rowVals.includes(v));
    }
}

function matchKeywordsByMode(text: string, keywordRaw: string, mode: FilterMode): boolean {
    const kws = parseFilterKeywords(keywordRaw);
    if (!kws.length) return true;
    const lower = text.toLowerCase();
    switch (mode) {
        case 'all':
            return kws.every(k => lower.includes(k));
        case 'any':
            return kws.some(k => lower.includes(k));
        case 'exclude':
            return kws.every(k => !lower.includes(k));
        case 'exclude_any':
            return kws.some(k => !lower.includes(k));
    }
}

function parseQuotaNumber(q?: MuseWorkerCard['quota']): number {
    if (!q) return -1;
    const raw = (q.extraRemainingText || '').replace(/,/g, '');
    const m = raw.match(/(\d+(?:\.\d+)?)\s*(亿|億|万|萬|千|k|m|b)?/i);
    if (m) {
        const base = parseFloat(m[1]);
        const unit = (m[2] || '').toLowerCase();
        if (unit === '亿' || unit === '億') return base * 1e8;
        if (unit === '万' || unit === '萬') return base * 1e4;
        if (unit === '千' || unit === 'k') return base * 1e3;
        if (unit === 'm') return base * 1e6;
        if (unit === 'b') return base * 1e9;
        return base;
    }
    if (q.extraUsedPct != null) return Math.max(0, 100 - q.extraUsedPct);
    if (q.freeUsedPct != null) return Math.max(0, 100 - q.freeUsedPct) * 0.001;
    return 0;
}

function getRecordSubResults(record?: FbBanCheckRecord): {
    fbBanResult?: FbBanCheckRecord['fbBanResult'];
    gmailLoginResult?: FbBanCheckRecord['gmailLoginResult'];
} {
    if (!record) return {};
    if (record.checks) {
        return {
            fbBanResult: record.fbBanResult,
            gmailLoginResult: record.gmailLoginResult,
        };
    }
    // 兼容旧历史记录（无 checks 字段）
    const st = record.status;
    return {
        fbBanResult: st === 'banned' ? 'banned' : st === 'clean' ? 'clean' : st === 'not_logged_in' ? 'not_logged_in' : st ? 'error' : undefined,
        gmailLoginResult: st === 'banned' || st === 'clean' ? 'logged_in' : st === 'not_logged_in' ? 'not_logged_in' : st ? 'error' : undefined,
    };
}

function formatFbCheckSummary(record?: FbBanCheckRecord): {
    fbBanResult?: FbBanCheckRecord['fbBanResult'];
    gmailLoginResult?: FbBanCheckRecord['gmailLoginResult'];
    fbResult: string;
    mailResult: string;
} {
    const { fbBanResult, gmailLoginResult } = getRecordSubResults(record);
    const fbResult =
        fbBanResult === 'banned' ? '发现封号邮件' :
        fbBanResult === 'clean' ? '未发现封号邮件' :
        fbBanResult ? '未完成' : '未检测';
    const mailResult =
        gmailLoginResult === 'logged_in' ? '已登录' :
        gmailLoginResult === 'not_logged_in' ? '需验证' :
        gmailLoginResult ? '未确认' : '未检测';
    return { fbBanResult, gmailLoginResult, fbResult, mailResult };
}

const NO_TAG = '(无标签)';
const NO_EXT = '(无插件)';
type TagOrderMode = 'original' | 'name_asc' | 'name_desc' | 'custom';
const TAG_ORDER_KEY = '__NV_TAG_DISPLAY_ORDER__';
const tagNameCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/** 登录状态筛选值：保留「可用-YYYY-MM-DD」精确日期，方便按天筛选或一键排除今日可用 */
function getStatusFilterKey(rec: any): string {
    return getAccountStatusLabel(rec.status || 'waiting', rec.lastVerifiedTimestamp, rec.logs);
}

type FilterOption = { value: string; count: number };
const MAX_VISIBLE_FILTER_OPTIONS = 200;

const ColumnFilterButton = ({
    title, options, selected, mode, keyword, onChange, onModeChange, onKeywordChange, onClear, onOpenChange, hint, extra,
}: {
    title: string;
    options: FilterOption[];
    selected: string[];
    mode: FilterMode;
    keyword: string;
    onChange: (vals: string[]) => void;
    onModeChange: (mode: FilterMode) => void;
    onKeywordChange: (kw: string) => void;
    onClear: () => void;
    onOpenChange?: (open: boolean) => void;
    hint?: React.ReactNode;
    extra?: React.ReactNode;
}) => {
    const [optKw, setOptKw] = useState('');
    const trimmedKw = keyword.trim();
    const active = selected.length > 0 || trimmedKw.length > 0;
    const filteredOptions = optKw
        ? options.filter(o => o.value.toLowerCase().includes(optKw.toLowerCase()))
        : options;
    const shown = filteredOptions.slice(0, MAX_VISIBLE_FILTER_OPTIONS);
    const badgeText = selected.length > 0 && trimmedKw
        ? `${selected.length}+词`
        : selected.length > 0
            ? String(selected.length)
            : trimmedKw
                ? '词'
                : '';
    const tooltipText = active
        ? `筛选「${title}」· ${FILTER_MODE_LABELS[mode]}${selected.length ? ` · 已选 ${selected.length} 项` : ''}${trimmedKw ? ` · 关键词「${trimmedKw}」` : ''}`
        : `筛选「${title}」`;
    return (
        <Popover
            trigger="click"
            placement="bottom"
            destroyTooltipOnHide
            onOpenChange={(open) => { onOpenChange?.(open); if (!open) setOptKw(''); }}
            content={
                <div style={{ width: 300 }} onClick={e => e.stopPropagation()}>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>筛选「{title}」</span>
                        <AntSelect
                            size="small"
                            value={mode}
                            onChange={(v) => onModeChange(v)}
                            style={{ width: 126, flexShrink: 0 }}
                            options={FILTER_MODE_OPTIONS}
                        />
                    </div>
                    <div style={{ fontSize: 11, color: '#64748b', marginBottom: 8 }}>
                        {FILTER_MODE_HINTS[mode]}
                    </div>
                    <div style={{ marginBottom: 8 }}>
                        <Input
                            size="small"
                            allowClear
                            placeholder="关键词筛选（空格分隔多个）"
                            value={keyword}
                            onChange={e => onKeywordChange(e.target.value)}
                            prefix={<SearchOutlined style={{ color: trimmedKw ? '#1677ff' : '#94a3b8' }} />}
                        />
                        {trimmedKw && (
                            <div style={{ fontSize: 11, color: '#1677ff', marginTop: 3 }}>
                                按「{FILTER_MODE_LABELS[mode]}」匹配关键词：{parseFilterKeywords(trimmedKw).join(' / ')}
                            </div>
                        )}
                    </div>
                    {hint && <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 6 }}>{hint}</div>}
                    {extra}
                    {options.length > 8 && (
                        <Input
                            size="small"
                            allowClear
                            placeholder={`搜索下方选项 (${options.length})…`}
                            value={optKw}
                            onChange={e => setOptKw(e.target.value)}
                            style={{ marginBottom: 6 }}
                        />
                    )}
                    <div style={{ maxHeight: 220, overflow: 'auto', borderTop: '1px solid #f1f5f9', paddingTop: 6 }}>
                        {shown.length === 0 ? (
                            <div style={{ color: '#94a3b8', fontSize: 12, padding: '8px 0', textAlign: 'center' }}>无可选项</div>
                        ) : (
                            <>
                                <Checkbox.Group value={selected} onChange={(v) => onChange(v as string[])}
                                    style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                    {shown.map(o => (
                                        <Checkbox key={o.value} value={o.value} style={{ marginInlineStart: 0 }}>
                                            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', maxWidth: 215 }}>
                                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={o.value}>{o.value}</span>
                                                <span style={{ color: '#94a3b8', fontSize: 11, flexShrink: 0 }}>{o.count}</span>
                                            </span>
                                        </Checkbox>
                                    ))}
                                </Checkbox.Group>
                                {filteredOptions.length > MAX_VISIBLE_FILTER_OPTIONS && (
                                    <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6, textAlign: 'center' }}>
                                        仅展示前 {MAX_VISIBLE_FILTER_OPTIONS}/{filteredOptions.length} 项，可搜索选项或直接用关键词筛选
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                    <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 8, paddingTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <Button size="small" onClick={onClear} disabled={!active}>清空</Button>
                        <Button size="small" disabled={shown.length === 0} onClick={() => onChange(Array.from(new Set([...selected, ...shown.map(o => o.value)])))}>
                            {optKw ? '勾选搜索项' : '全选'}
                        </Button>
                        <Button size="small" disabled={shown.length === 0} onClick={() => {
                            const selSet = new Set(selected);
                            const next = [...selected.filter(v => !shown.some(o => o.value === v))];
                            shown.forEach(o => { if (!selSet.has(o.value)) next.push(o.value); });
                            onChange(next);
                        }}>
                            反选
                        </Button>
                    </div>
                </div>
            }
        >
            <Tooltip title={tooltipText}>
                <button
                    className={`nv-col-filter-btn ${active ? 'nv-col-filter-btn--active' : ''}`}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                        border: 'none', background: active ? 'rgba(22,119,255,0.12)' : 'transparent', cursor: 'pointer',
                        padding: '0 3px', borderRadius: 4, display: 'inline-flex', alignItems: 'center', gap: 1,
                        color: active ? '#1677ff' : '#94a3b8', fontSize: 11, lineHeight: '18px', flexShrink: 0,
                    }}
                >
                    <Icon icon={active ? 'mdi:filter' : 'mdi:filter-outline'} width={13} />
                    {badgeText && <span>{badgeText}</span>}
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
    const isSortable = !!onSortChange;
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
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={label}>{label}</span>
            {isSortable && (
                <span style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, color: isActive ? '#1677ff' : '#94a3b8', opacity: isActive ? 1 : 0.45, transition: 'all 0.2s' }}>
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
                        color: '#94a3b8', display: 'inline-flex', alignItems: 'center', flexShrink: 0,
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
    onSavePassword?: (id: number, newPassword: string) => Promise<void>;
    onSave2FA?: (id: number, newSecret: string) => Promise<void>;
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
    onRefreshExtensions?: () => void;
    onOpenMuseInvites?: () => void;
    museAutoCloseControl?: React.ReactNode;
    onOpenFirefoxPool?: () => void;
    onOpenOutlookSignup?: () => void;
    onCheckMuseQuota?: () => void;
    checkingMuseQuota?: boolean;
    firefoxBindings?: Record<string, FirefoxAccountBinding>;
    firefoxStatusBindings?: Record<string, FirefoxAccountBinding>;
    firefoxInstanceNames?: Record<string, string>;
}

/* 彩色 Google Chrome / Firefox 图标（仅在对应浏览器已打开时高亮彩色，关闭时保持单色灰） */
const ChromeColorIcon = ({ size = 16 }: { size?: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ display: 'block', flexShrink: 0 }}>
        <circle cx="12" cy="12" r="10" fill="#FBBC05" />
        <path d="M12 2C8.08 2 4.71 4.25 3.06 7.53L7.56 15.32A5 5 0 0 1 12 7h9.54A10 10 0 0 0 12 2z" fill="#EA4335" />
        <path d="M3.06 7.53A10 10 0 0 0 12 22c.46 0 .91-.03 1.35-.09L17.46 14.8A5 5 0 0 1 7.56 15.32L3.06 7.53z" fill="#34A853" />
        <circle cx="12" cy="12" r="5" fill="#FFFFFF" />
        <circle cx="12" cy="12" r="3.9" fill="#4285F4" />
    </svg>
);

const FirefoxColorIcon = ({ size = 16 }: { size?: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" style={{ display: 'block', flexShrink: 0 }}>
        <defs>
            <linearGradient id="nv-ff-flame" x1="18%" y1="12%" x2="86%" y2="88%">
                <stop offset="0%" stopColor="#FFD55A" />
                <stop offset="45%" stopColor="#FF9100" />
                <stop offset="100%" stopColor="#E63946" />
            </linearGradient>
            <linearGradient id="nv-ff-globe" x1="20%" y1="15%" x2="80%" y2="85%">
                <stop offset="0%" stopColor="#9059FF" />
                <stop offset="100%" stopColor="#3B1D8F" />
            </linearGradient>
        </defs>
        <circle cx="12" cy="12.5" r="9.5" fill="url(#nv-ff-flame)" />
        <circle cx="12.2" cy="13.2" r="5.3" fill="url(#nv-ff-globe)" />
        <path
            d="M17.8 5.4c1.9 1.6 3.2 4 3.2 6.8 0 5-4 9-9 9-4.7 0-8.6-3.6-9-8.2-.2-2.8.8-5.5 2.7-7.4-.5 2.2.2 4.1 1.6 5.2-.1-1.6.7-3.4 2.4-4.5-.8 1.5-.6 3 .5 4 1.3-1 3.3-1 4.6.2-1.7.1-2.8.9-3.1 2.1.7 1.3 2.5 1.8 4 1.1 2-.9 2.9-3.4 2.1-5.8-.3-.9-.7-1.7 0-2.5z"
            fill="url(#nv-ff-flame)"
        />
    </svg>
);

/* 单独的 TOTP 小组件，5 秒刷新一次，避免全表重渲染 */
const TotpBrief = React.memo(({ secret }: { secret: string }) => {
    const [code, setCode] = useState('');
    useEffect(() => {
        if (!secret) return;
        const update = () => {
            try {
                setCode(String(totp(secret.replace(/[\s\u00A0-]+/g, '').toUpperCase())).padStart(6, '0'));
            } catch {
                setCode('---');
            }
        };
        update();
        const iv = setInterval(update, 5000);
        return () => clearInterval(iv);
    }, [secret]);
    if (!secret) return null;
    return <span className="nv-2fa">{code}</span>;
});

/* 行内手动修改密码弹窗：支持查看/复制旧密码，保存前自动永久备份旧密码 */
const PasswordEditPopover = ({
    rec,
    onCopy,
    onSavePassword,
}: {
    rec: any;
    onCopy: (t: string, l: string) => void;
    onSavePassword: (id: number, newPassword: string) => Promise<void>;
}) => {
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState('');
    const [showOld, setShowOld] = useState(false);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        setDraft('');
        setShowOld(false);
    }, [open]);

    const trimmed = draft.trim();
    const oldRaw = String(rec.password || '');
    const oldDisplay = !oldRaw ? '（无）' : showOld ? oldRaw : '••••••';

    const handleSave = async () => {
        if (!trimmed) return;
        setSaving(true);
        try {
            await onSavePassword(Number(rec.id), trimmed);
            setOpen(false);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Popover
            open={open}
            trigger="click"
            placement="bottomLeft"
            destroyTooltipOnHide
            onOpenChange={(v) => setOpen(v)}
            content={
                <div style={{ width: 300 }} onClick={(e) => e.stopPropagation()}>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>手动修改密码</span>
                        <span style={{ fontSize: 11, color: '#64748b', fontWeight: 400, maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={rec.email}>
                            {rec.email}
                        </span>
                    </div>
                    <div style={{ fontSize: 11, color: '#64748b', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>当前旧密码：</span>
                        <code
                            style={{ cursor: oldRaw ? 'pointer' : 'default', color: '#334155', wordBreak: 'break-all' }}
                            onClick={() => { if (oldRaw) onCopy(oldRaw, '旧密码'); }}
                            title={oldRaw ? '点击复制旧密码' : ''}
                        >
                            {oldDisplay}
                        </code>
                        {oldRaw && (
                            <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 11 }} onClick={() => setShowOld((v) => !v)}>
                                {showOld ? '隐藏' : '查看'}
                            </Button>
                        )}
                    </div>
                    <Input
                        size="small"
                        autoFocus
                        allowClear
                        placeholder="输入新密码"
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onPressEnter={() => { if (trimmed) void handleSave(); }}
                    />
                    <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                        保存前会自动把旧密码备份至 <code>password-change-backups.json</code>，随时可一键恢复。
                    </div>
                    <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <Button size="small" onClick={() => setOpen(false)}>取消</Button>
                        <Button size="small" type="primary" loading={saving} disabled={!trimmed} onClick={() => void handleSave()}>
                            保存新密码
                        </Button>
                    </div>
                </div>
            }
        >
            <Tooltip title="手动修改保存的密码（自动备份旧密码）">
                <Button
                    type="text"
                    size="small"
                    className="nv-action-btn"
                    icon={<Icon icon="mdi:pencil-outline" width={13} />}
                    onClick={(e) => { e.stopPropagation(); setOpen(true); }}
                />
            </Tooltip>
        </Popover>
    );
};

/* 行内手动修改 2FA 密钥弹窗：支持粘贴新密钥时实时预览 6 位验证码（方便直接填到 Google 核对），保存前自动备份旧密钥 */
const TwoFactorEditPopover = ({
    rec,
    onCopy,
    onSave2FA,
}: {
    rec: any;
    onCopy: (t: string, l: string) => void;
    onSave2FA: (id: number, newSecret: string) => Promise<void>;
}) => {
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState('');
    const [showOld, setShowOld] = useState(false);
    const [saving, setSaving] = useState(false);
    const [tick, setTick] = useState(0);

    useEffect(() => {
        if (!open) return;
        setDraft('');
        setShowOld(false);
        const iv = setInterval(() => setTick((t) => t + 1), 1000);
        return () => clearInterval(iv);
    }, [open]);

    const cleaned = draft.replace(/[\s\u00A0-]+/g, '').toUpperCase();
    const preview = useMemo(() => {
        void tick;
        if (!cleaned) return null;
        if (!/^[A-Z2-7]{8,128}$/.test(cleaned)) return { valid: false as const, code: '', rem: 0 };
        try {
            const code = String(totp(cleaned)).padStart(6, '0');
            const rem = 30 - (Math.floor(Date.now() / 1000) % 30);
            return { valid: true as const, code, rem };
        } catch {
            return { valid: false as const, code: '', rem: 0 };
        }
    }, [cleaned, tick]);

    const oldRaw = String(rec.twoFactorCode || '').trim();
    const oldDisplay = !oldRaw
        ? '（无）'
        : showOld
            ? oldRaw
            : oldRaw.length > 8
                ? `${oldRaw.slice(0, 4)}••••${oldRaw.slice(-4)}`
                : '••••••';

    const handleSave = async () => {
        if (!cleaned || !preview?.valid) return;
        setSaving(true);
        try {
            await onSave2FA(Number(rec.id), cleaned);
            setOpen(false);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Popover
            open={open}
            trigger="click"
            placement="bottomLeft"
            destroyTooltipOnHide
            onOpenChange={(v) => setOpen(v)}
            content={
                <div style={{ width: 310 }} onClick={(e) => e.stopPropagation()}>
                    <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>手动修改 2FA 密钥</span>
                        <span style={{ fontSize: 11, color: '#64748b', fontWeight: 400, maxWidth: 170, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={rec.email}>
                            {rec.email}
                        </span>
                    </div>
                    <div style={{ fontSize: 11, color: '#64748b', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span>当前旧密钥：</span>
                        <code
                            style={{ cursor: oldRaw ? 'pointer' : 'default', color: '#334155' }}
                            onClick={() => { if (oldRaw) onCopy(oldRaw, '旧 2FA 密钥'); }}
                            title={oldRaw ? '点击复制旧密钥' : ''}
                        >
                            {oldDisplay}
                        </code>
                        {oldRaw && (
                            <Button size="small" type="link" style={{ padding: 0, height: 'auto', fontSize: 11 }} onClick={() => setShowOld((v) => !v)}>
                                {showOld ? '隐藏' : '查看'}
                            </Button>
                        )}
                    </div>
                    <Input
                        size="small"
                        autoFocus
                        allowClear
                        placeholder="粘贴 Google 给的新 2FA 密钥（支持带空格）"
                        value={draft}
                        onChange={(e) => setDraft(e.target.value)}
                        onPressEnter={() => { if (preview?.valid) void handleSave(); }}
                    />
                    {preview && (
                        <div style={{
                            marginTop: 8,
                            padding: '6px 8px',
                            borderRadius: 6,
                            background: preview.valid ? '#f0fdf4' : '#fef2f2',
                            border: `1px solid ${preview.valid ? '#86efac' : '#fecaca'}`,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            fontSize: 12,
                        }}>
                            {preview.valid ? (
                                <>
                                    <span style={{ color: '#166534' }}>
                                        实时 6 位码：<strong style={{ fontFamily: 'monospace', fontSize: 14, letterSpacing: 1 }}>{preview.code}</strong>
                                        <span style={{ fontSize: 11, color: '#64748b', marginLeft: 6 }}>({preview.rem}s)</span>
                                    </span>
                                    <Button size="small" type="link" style={{ padding: 0, height: 'auto' }} onClick={() => onCopy(preview.code, '新 6 位验证码')}>
                                        复制验证码
                                    </Button>
                                </>
                            ) : (
                                <span style={{ color: '#b91c1c', fontSize: 11 }}>
                                    密钥格式无效（需为 Base32 字符 A-Z / 2-7，至少 8 位）
                                </span>
                            )}
                        </div>
                    )}
                    <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 6 }}>
                        保存前会自动把旧密钥备份至 <code>google-2fa-backup.jsonl</code>，随时可恢复。
                    </div>
                    <div style={{ marginTop: 8, display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <Button size="small" onClick={() => setOpen(false)}>取消</Button>
                        <Button size="small" type="primary" loading={saving} disabled={!preview?.valid} onClick={() => void handleSave()}>
                            保存新 2FA
                        </Button>
                    </div>
                </div>
            }
        >
            <Tooltip title="手动修改 2FA 密钥（支持实时算 6 位码，自动备份旧密钥）">
                <Button
                    type="text"
                    size="small"
                    className="nv-action-btn"
                    icon={<Icon icon="mdi:pencil-outline" width={13} />}
                    onClick={(e) => { e.stopPropagation(); setOpen(true); }}
                />
            </Tooltip>
        </Popover>
    );
};

/* 单行组件 */
const TableRow = ({
    rec, meta, isSelected, isOpen, isChromeOpen, isFirefoxOpen, onToggle, onCopy, onOpenBrowser, onCloseBrowser, onRun, runConfig, runOrder, runFlag,
    colVis, tagColors, onSetColorTag, tagColWidth, tableMinWidth, onSaveNote, onSavePassword, onSave2FA, onEditTags, onNoteEditingChange,
    extensions, extensionsCollapsed, extensionLoading, historyCount, historyLastVisit, historyLoading, onShowHistory, loginStatus,
    presetsMap, onEditBadges,
    badgeEditId, setBadgeEditId, badgePresets, handleToggleBadge, handleAddThumbnails, handleRemoveThumbnail, addBadgePreset, setBadgeManagerOpen,
    columnOrder, IPC, firefoxBinding, firefoxStatusBinding, firefoxInstanceNames, tagOrderMode, customTagOrder, fbCheckRecord, employeeNumber, museQuota, cloudLink, flowInfo, visibleTagFilter,
}: {
    rec: any; meta: any; isSelected: boolean; isOpen: boolean; isChromeOpen: boolean; isFirefoxOpen: boolean;
    fbCheckRecord?: FbBanCheckRecord;
    employeeNumber?: string;
    museQuota?: MuseWorkerCard['quota'];
    cloudLink?: MuseCloudLinkRecord;
    flowInfo?: FlowAccountDisplayInfo;
    visibleTagFilter?: Set<string>;
    tagOrderMode: TagOrderMode; customTagOrder: string[];
    onToggle: (id: number, checked: boolean) => void;
    onCopy: (t: string, l: string) => void;
    onOpenBrowser: (ids: React.Key[], forceEngine?: 'chrome' | 'firefox') => void;
    onCloseBrowser: (ids: React.Key[]) => void;
    onRun: (type: string, ids?: number[]) => void;
    runConfig: any; runOrder: string[]; runFlag: boolean;
    colVis: ColumnVisibility; tagColors: Record<string, string>;
    onSetColorTag?: (tagName: string) => void;
    tagColWidth: number;
    tableMinWidth: number;
    onSaveNote: (id: React.Key, note: string) => void;
    onSavePassword?: (id: number, newPassword: string) => Promise<void>;
    onSave2FA?: (id: number, newSecret: string) => Promise<void>;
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
    firefoxBinding?: FirefoxAccountBinding;
    firefoxStatusBinding?: FirefoxAccountBinding;
    firefoxInstanceNames?: Record<string, string>;
}) => {
    const tags = stripOrdTags(meta.tags || []).filter(tag => !visibleTagFilter || visibleTagFilter.has(tag)).reverse();
    if (tagOrderMode === 'name_asc' || tagOrderMode === 'name_desc') {
        tags.sort((a, b) => tagOrderMode === 'name_asc' ? tagNameCollator.compare(a, b) : tagNameCollator.compare(b, a));
    } else if (tagOrderMode === 'custom') {
        const positions = new Map(customTagOrder.map((tag, index) => [tag, index]));
        tags.sort((a, b) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity) || tagNameCollator.compare(a, b));
    }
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

    const actionsVisible = isColumnVisible(colVis, 'actions');

    return (
        <div className={`nv-row ${isSelected ? 'nv-row--sel' : ''} ${isOpen ? 'nv-row--open' : ''}`}
            style={{ minWidth: tableMinWidth, height: 'var(--row-height-compact)' }}
            onClick={() => {
                onToggle(rec.id, !isSelected);
                IPC?.send('toggleNoteWidget', { email: rec.email, systemDir: rec.directory, onlySwitchIfOpen: true });
            }}>
            <div className={`nv-col nv-col--check nv-col--sticky-left ${!actionsVisible ? 'nv-col--sticky-edge' : ''}`} onClick={e => e.stopPropagation()}>
                <Checkbox checked={isSelected} onChange={e => onToggle(rec.id, e.target.checked)} />
            </div>
            {actionsVisible && (
                <div key="actions" className="nv-col nv-col--actions nv-col--sticky-left nv-col--sticky-edge" onClick={e => e.stopPropagation()}>
                    <Tooltip title={isOpen ? '浏览器已打开' : '浏览器未打开'}>
                        <span className={`nv-open-dot ${isOpen ? 'nv-open-dot--on' : ''}`} />
                    </Tooltip>
                    <Tooltip title={isChromeOpen ? '谷歌浏览器已打开（点击置顶/打开）' : '打开谷歌浏览器'}>
                        <Button type="text" size="small" className="nv-action-btn"
                            icon={isChromeOpen ? <ChromeColorIcon size={16} /> : <Icon icon="mdi:google-chrome" width={16} />}
                            onClick={() => onOpenBrowser([rec.id])} />
                    </Tooltip>
                    <Tooltip
                        title={
                            firefoxStatusBinding
                                ? `${isFirefoxOpen ? '火狐容器已打开' : '打开火狐对应容器'}：${firefoxInstanceNames?.[firefoxStatusBinding.ffInstanceId] || firefoxStatusBinding.ffInstanceId} / ${firefoxStatusBinding.containerName}（无论火狐是否已开启均可直接启动）`
                                : '尚未绑定火狐容器（可先在「🦊 火狐容器」中分配）'
                        }
                    >
                        <Button
                            type="text"
                            size="small"
                            className="nv-action-btn"
                            disabled={!firefoxStatusBinding}
                            style={{ opacity: firefoxStatusBinding ? 1 : 0.35 }}
                            icon={isFirefoxOpen ? <FirefoxColorIcon size={16} /> : <Icon icon="mdi:firefox" width={16} />}
                            onClick={() => onOpenBrowser([rec.id], 'firefox')}
                        />
                    </Tooltip>
                    <Tooltip title="关闭浏览器">
                        <Button type="text" size="small" danger className="nv-action-btn"
                            icon={<Icon icon="mdi:close-circle-outline" width={16} />} onClick={() => onCloseBrowser([rec.id])} />
                    </Tooltip>
                    <Tooltip title="打开/关闭置顶备注">
                        <Button type="text" size="small" className="nv-action-btn"
                            icon={<Icon icon="mdi:note-text-outline" width={16} />}
                            onClick={() => IPC?.send('toggleNoteWidget', { email: rec.email, systemDir: rec.directory })} />
                    </Tooltip>
                    <Dropdown
                        menu={{
                            items: buildGroupedRunMenuItems({
                                email: rec.email,
                                runConfig,
                                runFlag,
                                onRun: (type) => onRun(type, [Number(rec.id)]),
                            }),
                        }}
                        trigger={['click']}
                    >
                        <Tooltip title="运行任务">
                            <Button type="text" size="small" className="nv-action-btn nv-action-btn--run"
                                icon={<Icon icon="mdi:play-circle-outline" width={16} />} />
                        </Tooltip>
                    </Dropdown>
                </div>
            )}
            {columnOrder.map(colKey => {
                if (colKey === 'actions' || !isColumnVisible(colVis, colKey)) return null;

                switch (colKey) {
                    case 'lastRunTime':
                        return (
                            <div key="lastRunTime" className="nv-col nv-col--time">
                                <span className="nv-time">{latestTime ? dayjs(latestTime).format('YYYY-MM-DD HH:mm:ss') : '—'}</span>
                            </div>
                        );
                    case 'fbBanStatus': {
                        const { fbBanResult, fbResult } = formatFbCheckSummary(fbCheckRecord);
                        const detail = fbCheckRecord ? `${dayjs(fbCheckRecord.checkedAt).format('YYYY-MM-DD HH:mm:ss')} · ${fbCheckRecord.message || ''}` : '暂无检测记录';
                        const content =
                            fbBanResult === 'banned' ? <Tag color="error" style={{ margin: 0 }}>发现封号邮件</Tag> :
                            fbBanResult === 'clean' ? <Tag color="success" style={{ margin: 0 }}>未发现封号</Tag> :
                            fbBanResult ? <Tag color="default" style={{ margin: 0 }}>{fbResult}</Tag> :
                            <span style={{ color: '#94a3b8', fontSize: 12 }}>未检测</span>;
                        return <div key="fbBanStatus" className="nv-col" style={{ width: COL_WIDTHS.fbBanStatus, flex: `0 0 ${COL_WIDTHS.fbBanStatus}px` }}><Tooltip title={detail}>{content}</Tooltip></div>;
                    }
                    case 'gmailLoginStatus': {
                        const { gmailLoginResult, mailResult } = formatFbCheckSummary(fbCheckRecord);
                        const detail = fbCheckRecord ? `${dayjs(fbCheckRecord.checkedAt).format('YYYY-MM-DD HH:mm:ss')} · ${fbCheckRecord.message || ''}` : '暂无检测记录';
                        const content =
                            gmailLoginResult === 'logged_in' ? <Tag color="green" style={{ margin: 0 }}>已登录</Tag> :
                            gmailLoginResult === 'not_logged_in' ? <Tag color="warning" style={{ margin: 0 }}>需验证</Tag> :
                            gmailLoginResult ? <Tag color="default" style={{ margin: 0 }}>{mailResult}</Tag> :
                            <span style={{ color: '#94a3b8', fontSize: 12 }}>未检测</span>;
                        return <div key="gmailLoginStatus" className="nv-col" style={{ width: COL_WIDTHS.gmailLoginStatus, flex: `0 0 ${COL_WIDTHS.gmailLoginStatus}px` }}><Tooltip title={detail}>{content}</Tooltip></div>;
                    }
                    case 'employeeNumber':
                        return (
                            <div key="employeeNumber" className="nv-col" style={{ width: COL_WIDTHS.employeeNumber, flex: `0 0 ${COL_WIDTHS.employeeNumber}px` }}>
                                {employeeNumber ? (
                                    <Tooltip title="点击复制员工编号">
                                        <span
                                            style={{ cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                            onClick={(e) => { e.stopPropagation(); onCopy(employeeNumber, '员工编号'); }}
                                        >
                                            {employeeNumber}
                                        </span>
                                    </Tooltip>
                                ) : <span>—</span>}
                            </div>
                        );
                    case 'email': {
                        const rawEmail = String(rec.email || '').trim();
                        const isOutlook = isOutlookEmailAddress(rawEmail);
                        return (
                            <div key="email" className="nv-col nv-col--email">
                                {isOutlook && (
                                    <Tooltip title="Outlook / 微软邮箱（支持 Chrome 自动登录与 Muse 注册）">
                                        <span className="nv-email-provider-tag nv-email-provider-tag--outlook">
                                            <Icon icon="mdi:microsoft-outlook" width={12} height={12} />
                                            <span>Outlook</span>
                                        </span>
                                    </Tooltip>
                                )}
                                <Tooltip title="点击复制">
                                    <span className="nv-email" onClick={e => { e.stopPropagation(); onCopy(rawEmail, '邮箱'); }}>
                                        {rawEmail}
                                    </span>
                                </Tooltip>
                            </div>
                        );
                    }
                    case 'flowPoints': {
                        const v = flowInfo?.points;
                        const content =
                            v == null ? (
                                <span style={{ color: '#94a3b8' }}>-</span>
                            ) : flowInfo?.refreshedSinceUse && v < 50 ? (
                                <Tooltip title={flowInfo.pointsTip}>
                                    <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 已刷新 (原{v})</Tag>
                                </Tooltip>
                            ) : v > 50 ? (
                                <Tooltip title={flowInfo?.pointsTip}>
                                    <Tag color="gold" style={{ margin: 0, fontWeight: 700 }}>💎 {v}</Tag>
                                </Tooltip>
                            ) : (
                                <span>{v}</span>
                            );
                        return <div key="flowPoints" className="nv-col" style={{ width: COL_WIDTHS.flowPoints, flex: `0 0 ${COL_WIDTHS.flowPoints}px` }}>{content}</div>;
                    }
                    case 'flowResetTime': {
                        const rt = flowInfo?.resetTime || '';
                        const content = !rt ? (
                            <Tooltip title="下次运行该账号读积分时会自动记录每日重置时间（24h制）">
                                <span style={{ color: '#94a3b8' }}>-</span>
                            </Tooltip>
                        ) : (
                            <Tooltip title={flowInfo?.resetTimeTip}>
                                {flowInfo?.refreshedSinceUse
                                    ? <Tag color="#722ed1" style={{ margin: 0, fontWeight: 600 }}>🔄 {rt} · 已刷新</Tag>
                                    : <Tag color="green" style={{ margin: 0 }}>{rt}</Tag>}
                            </Tooltip>
                        );
                        return <div key="flowResetTime" className="nv-col" style={{ width: COL_WIDTHS.flowResetTime, flex: `0 0 ${COL_WIDTHS.flowResetTime}px` }}>{content}</div>;
                    }
                    case 'flowLastUsed': {
                        const poolTs = flowInfo?.poolTs || 0;
                        const content = !poolTs ? (
                            <span style={{ color: '#94a3b8', fontSize: 12 }}>从未用过</span>
                        ) : (
                            <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{flowInfo?.lastUsedTip}</div>}>
                                {flowInfo?.isToday
                                    ? <Tag color="orange" style={{ margin: 0 }}>{flowInfo.relText} · 今天{flowInfo.hm}{flowInfo.dayGenerated ? ` (${flowInfo.dayGenerated}条)` : ''}</Tag>
                                    : <span style={{ color: '#64748b', fontSize: 12, whiteSpace: 'nowrap' }}>{flowInfo?.relText} · {flowInfo?.monthDay} {flowInfo?.hm}</span>}
                            </Tooltip>
                        );
                        return <div key="flowLastUsed" className="nv-col" style={{ width: COL_WIDTHS.flowLastUsed, flex: `0 0 ${COL_WIDTHS.flowLastUsed}px` }}>{content}</div>;
                    }
                    case 'firefoxInstance':
                        return <div key="firefoxInstance" className="nv-col" style={{ width: COL_WIDTHS.firefoxInstance, flex: `0 0 ${COL_WIDTHS.firefoxInstance}px` }}><Tooltip title={firefoxStatusBinding ? `${firefoxStatusBinding.ffInstanceId} / ${firefoxStatusBinding.containerName}` : '尚未分配到火狐实例'}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{firefoxStatusBinding ? `🦊 ${firefoxInstanceNames?.[firefoxStatusBinding.ffInstanceId] || firefoxStatusBinding.ffInstanceId} (${firefoxStatusBinding.ffInstanceId})` : '未分配'}</span></Tooltip></div>;
                    case 'firefoxGoogleLogin': {
                        if (!firefoxStatusBinding) {
                            return <div key="firefoxGoogleLogin" className="nv-col" style={{ width: COL_WIDTHS.firefoxGoogleLogin, flex: `0 0 ${COL_WIDTHS.firefoxGoogleLogin}px` }}><span>—</span></div>;
                        }
                        const gStatus = firefoxStatusBinding.googleLoginStatus;
                        const isGoogleLogged = gStatus === 'logged_in' || (!gStatus && Boolean(firefoxStatusBinding.googleLoggedInAt));
                        const isGoogleRequired = gStatus === 'login_required';
                        const ts = firefoxStatusBinding.googleLoginCheckedAt || firefoxStatusBinding.googleLoggedInAt;
                        const tip = isGoogleLogged
                            ? `火狐容器 ${firefoxStatusBinding.ffInstanceId} / ${firefoxStatusBinding.containerName} · Google 邮箱已登录${ts ? `（${dayjs(ts).format('MM-DD HH:mm')}）` : ''}（与 Muse 同步登录独立）`
                            : isGoogleRequired
                                ? `火狐容器 ${firefoxStatusBinding.ffInstanceId} / ${firefoxStatusBinding.containerName} · Google 邮箱未登录或需验证${ts ? `（${dayjs(ts).format('MM-DD HH:mm')}）` : ''}`
                                : `已分配火狐容器 ${firefoxStatusBinding.ffInstanceId} / ${firefoxStatusBinding.containerName}，尚未登录或核验 Google 邮箱（与 Muse 同步登录独立）`;
                        return (
                            <div key="firefoxGoogleLogin" className="nv-col" style={{ width: COL_WIDTHS.firefoxGoogleLogin, flex: `0 0 ${COL_WIDTHS.firefoxGoogleLogin}px` }}>
                                <Tooltip title={tip}>
                                    <Tag color={isGoogleLogged ? 'cyan' : isGoogleRequired ? 'red' : 'default'} style={{ margin: 0 }}>
                                        {isGoogleLogged ? '🦊 邮箱已登录' : isGoogleRequired ? '🦊 邮箱未登录' : '🦊 邮箱未确认'}
                                    </Tag>
                                </Tooltip>
                            </div>
                        );
                    }
                    case 'museSync':
                        return <div key="museSync" className="nv-col" style={{ width: COL_WIDTHS.museSync, flex: `0 0 ${COL_WIDTHS.museSync}px` }}>{firefoxStatusBinding ? <Tooltip title="记录是否已成功同步登录；不代表当前登录状态一定有效"><Tag color={firefoxStatusBinding.museSyncedAt ? 'green' : 'orange'} style={{ margin: 0 }}>{firefoxStatusBinding.museSyncedAt ? '🦊 Muse已同步' : '🦊 Muse未确认'}</Tag></Tooltip> : <span>—</span>}</div>;
                    case 'museQuota': {
                        const qd = formatQuotaDisplay(museQuota);
                        return <div key="museQuota" className="nv-col" style={{ width: COL_WIDTHS.museQuota, flex: `0 0 ${COL_WIDTHS.museQuota}px` }}>{qd ? <Tooltip title={qd.tip}><Tag color={qd.color} style={{ margin: 0 }}>📊 {qd.shortText}</Tag></Tooltip> : <span>—</span>}</div>;
                    }
                    case 'museCloudLink': {
                        const st = cloudLink?.museState;
                        const tip = cloudLink?.museUpdatedAt
                            ? `${cloudLink.museDetail || ''} · ${dayjs(cloudLink.museUpdatedAt).format('YYYY-MM-DD HH:mm:ss')}`
                            : '尚未执行 Muse 关联/断开';
                        const tag =
                            st === 'connected' ? <Tag color="green" style={{ margin: 0 }}>已连接</Tag> :
                            st === 'disconnected' || st === 'none' ? <Tag color="blue" style={{ margin: 0 }}>已断开</Tag> :
                            <span>—</span>;
                        return <div key="museCloudLink" className="nv-col" style={{ width: COL_WIDTHS.museCloudLink, flex: `0 0 ${COL_WIDTHS.museCloudLink}px` }}><Tooltip title={tip}>{tag}</Tooltip></div>;
                    }
                    case 'googleMuseLink': {
                        const st = cloudLink?.googleState;
                        const tip = cloudLink?.googleUpdatedAt
                            ? `${cloudLink.googleDetail || ''} · ${dayjs(cloudLink.googleUpdatedAt).format('YYYY-MM-DD HH:mm:ss')}`
                            : '尚未执行 Google 关联/删除';
                        const tag =
                            st === 'linked' ? <Tag color="green" style={{ margin: 0 }}>已关联</Tag> :
                            st === 'deleted' || st === 'none' ? <Tag color="blue" style={{ margin: 0 }}>已断开</Tag> :
                            <span>—</span>;
                        return <div key="googleMuseLink" className="nv-col" style={{ width: COL_WIDTHS.googleMuseLink, flex: `0 0 ${COL_WIDTHS.googleMuseLink}px` }}><Tooltip title={tip}>{tag}</Tooltip></div>;
                    }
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
                            <div key="password" className="nv-col nv-col--pwd" onClick={e => e.stopPropagation()}>
                                {rec.password ? (
                                    <Tooltip title="点击复制密码">
                                        <span className="nv-pwd" onClick={() => onCopy(rec.password || '', '密码')}>••••••</span>
                                    </Tooltip>
                                ) : <span className="nv-empty-field">—</span>}
                                {onSavePassword && (
                                    <PasswordEditPopover rec={rec} onCopy={onCopy} onSavePassword={onSavePassword} />
                                )}
                            </div>
                        );
                    case 'twoFactor':
                        return (
                            <div key="twoFactor" className="nv-col nv-col--2fa" onClick={e => e.stopPropagation()}>
                                {rec.twoFactorCode ? (
                                    <Tooltip title="点击复制当前 6 位验证码">
                                        <span onClick={() => { try { onCopy(String(totp((rec.twoFactorCode || '').replace(/[\s\u00A0-]+/g, '').toUpperCase())).padStart(6, '0'), '验证码'); } catch { } }}>
                                            <TotpBrief secret={rec.twoFactorCode} />
                                        </span>
                                    </Tooltip>
                                ) : <span className="nv-empty-field">—</span>}
                                {onSave2FA && (
                                    <TwoFactorEditPopover rec={rec} onCopy={onCopy} onSave2FA={onSave2FA} />
                                )}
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
    allData, sortedData, metaMap, setMetaMap, openMap, engineOpenMap,
    selectedRowKeys, setSelectedRowKeys, groupList, bookmarkTags,
    tagFilter, setTagFilter, onCopy, onOpenBrowser, onCloseBrowser,
    onRun, onDelete, onBatchTag, onBatchPassword, onOpenPasswordBackups, onSaveNote, onEditTags, onSelectAll, onInvert, onClear,
    handleNoteEditingChange, runConfig, runOrder, runFlag, onRunFlagChange,
    searchText, onSearchTextChange, onSearch,
    layoutMode, onLayoutModeChange, accountType, onAccountTypeChange, addAccountModal, onManageGroups,
    onReorderGroups, onUpdateGroup, quickGroupTarget, onQuickGroupTargetChange, onQuickAssignGroup, onRemoveFromCurrentGroup,
    columnVisibility, toggleColumnVisibility, tagColors, onSetColorTag,
    extensionMap, extensionsCollapsed, extensionLoading,
    historyMap, historyLoading, onShowHistory,
    IPC, msg,
    onCopyExtensions, onBatchInstallExt, onEnableDevMode, enablingDevMode, onUsageHistory, onCopySelectedTSV, onClearAllNotes, onExportConfig, onImportConfig,
    onCheckLoginStatus, onCheckFbBan, loginStatusMap, onStopTasks, onResetStatus,
    onSaveBadges, onSaveThumbnails,
    activePresetId, onActivePresetIdChange, presetLinks, setPresetModalOpen,
    sortField, sortOrder, onSortChange,
    rowHeight, onRowHeightChange,
    onVisibleAccountsChange,
    onLoadExtensionsFor,
    onRefreshExtensions,
    onOpenMuseInvites,
    museAutoCloseControl,
    onOpenFirefoxPool,
    onOpenOutlookSignup,
    onCheckMuseQuota,
    checkingMuseQuota,
    firefoxBindings, firefoxStatusBindings, firefoxInstanceNames,
}: AccountTableViewProps) {
    const [colsBarOpen, setColsBarOpen] = useState(false);
    const [employees, setEmployees] = useState<MuseWorkerCard[]>([]);
    const [employeesLoaded, setEmployeesLoaded] = useState(false);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = () => { void IPC.send('musePoolListRememberedWorkers').then((workers: MuseWorkerCard[]) => { if (active) { setEmployees(workers || []); setEmployeesLoaded(true); } }).catch(() => {}); };
        refresh();
        const unsubscribe = IPC.on('musePoolStateChange', () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(refresh, 1000);
        });
        return () => { active = false; if (timer) clearTimeout(timer); unsubscribe?.(); };
    }, [IPC]);
    const quotaByAccount = useMemo(() => {
        const result = new Map<number, MuseWorkerCard['quota']>();
        for (const worker of employees) {
            if (worker.accountId && worker.quota) result.set(Number(worker.accountId), worker.quota);
        }
        return result;
    }, [employees]);
    const employeeByAccount = useMemo(() => {
        const result = new Map<number, string>();
        for (const worker of employees) {
            if (worker.accountId && worker.employeeName) result.set(Number(worker.accountId), worker.employeeName);
        }
        return result;
    }, [employees]);
    const rememberedAccountIds = useMemo(() => new Set(employees.filter(w => w.accountId).map(w => Number(w.accountId))), [employees]);
    const [fbHistory, setFbHistory] = useState<FbBanCheckRecord[]>([]);
    const [cloudLinkMap, setCloudLinkMap] = useState<Record<string, MuseCloudLinkRecord>>({});
    const [flowSnapshot, setFlowSnapshot] = useState<FlowPoolAccountSnapshot | null>(null);
    const [flowNowTick, setFlowNowTick] = useState(0);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pendingState: FlowPoolState | null = null;
        const refresh = async () => {
            try {
                const snap = await IPC?.send('flowPoolGetAccountSnapshot');
                if (active && snap) {
                    setFlowSnapshot(extractFlowAccountSnapshot(snap));
                    return;
                }
            } catch {
                // 兼容尚未重启主进程的场景，回退到 flowPoolGetState
            }
            try {
                const full = await IPC?.send('flowPoolGetState');
                if (active && full) setFlowSnapshot(extractFlowAccountSnapshot(full));
            } catch { }
        };
        void refresh();
        const unsubscribe = IPC?.on('flowPoolStateChange', (st: FlowPoolState) => {
            pendingState = st;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                if (active && pendingState) {
                    setFlowSnapshot(extractFlowAccountSnapshot(pendingState));
                }
            }, 400);
        });
        const iv = setInterval(() => {
            if (active) setFlowNowTick((t) => t + 1);
        }, 60_000);
        return () => {
            active = false;
            if (timer) clearTimeout(timer);
            clearInterval(iv);
            unsubscribe?.();
        };
    }, [IPC]);
    const accountOpenedAtById = useMemo(() => {
        const map = new Map<number, number>();
        for (const r of allData) {
            const id = Number(r?.id);
            if (!Number.isFinite(id)) continue;
            const opened = Math.max(Number(r?.lastOpenedTimestamp || 0), Number(historyMap?.[r?.email]?.lastVisit || 0));
            if (opened > 0) map.set(id, opened);
        }
        return map;
    }, [allData, historyMap]);
    const flowDisplayByAccount = useMemo(() => {
        void flowNowTick;
        return buildFlowAccountDisplayMap(flowSnapshot, accountOpenedAtById, Date.now());
    }, [flowSnapshot, accountOpenedAtById, flowNowTick]);
    useEffect(() => {
        let active = true;
        const refresh = () => {
            void IPC?.send('getMuseCloudLinkStatusMap')
                .then((map: Record<string, MuseCloudLinkRecord>) => { if (active) setCloudLinkMap(map || {}); })
                .catch(() => {});
        };
        refresh();
        const unsubscribe = IPC?.on('museCloudLinkChange', () => { refresh(); });
        return () => { active = false; unsubscribe?.(); };
    }, [IPC]);
    useEffect(() => {
        let active = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = () => { void IPC?.send('getFbBanCheckHistory').then((records: FbBanCheckRecord[]) => { if (active) setFbHistory(records || []); }).catch(() => {}); };
        refresh();
        const unsubscribe = IPC?.on('fbBanCheckProgress', () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(refresh, 200);
        });
        return () => { active = false; if (timer) clearTimeout(timer); unsubscribe?.(); };
    }, [IPC]);
    const latestFbResults = useMemo(() => {
        const result = new Map<string, FbBanCheckRecord>();
        for (const record of fbHistory) {
            const key = `${record.id}:${record.email.toLowerCase()}`;
            const sub = getRecordSubResults(record);
            const prev = result.get(key);
            if (!prev) {
                result.set(key, {
                    ...record,
                    checks: record.checks || { fbBan: true, gmailLogin: true, museQuota: false },
                    fbBanResult: sub.fbBanResult,
                    gmailLoginResult: sub.gmailLoginResult,
                });
            } else {
                // 保留较早记录中已检出的子项（避免仅查 Muse 额度覆盖之前的 FB封号 / 邮箱登录 结果）
                if (!prev.fbBanResult && sub.fbBanResult) prev.fbBanResult = sub.fbBanResult;
                if (!prev.gmailLoginResult && sub.gmailLoginResult) prev.gmailLoginResult = sub.gmailLoginResult;
            }
        }
        return result;
    }, [fbHistory]);
    const [tagOrder, setTagOrder] = useState<{ mode: TagOrderMode; custom: string[] }>(() => {
        try {
            const saved = JSON.parse(localStorage.getItem(TAG_ORDER_KEY) || '{}');
            return {
                mode: ['original', 'name_asc', 'name_desc', 'custom'].includes(saved.mode) ? saved.mode : 'original',
                custom: Array.isArray(saved.custom) ? saved.custom.filter((tag: unknown) => typeof tag === 'string') : [],
            };
        } catch { return { mode: 'original', custom: [] }; }
    });
    const updateTagOrder = (next: { mode: TagOrderMode; custom: string[] }) => {
        setTagOrder(next);
        try { localStorage.setItem(TAG_ORDER_KEY, JSON.stringify(next)); } catch { }
    };
    const tagOrderOptions = useMemo(() => {
        const names = new Set<string>(tagOrder.custom);
        Object.values(metaMap).forEach((meta: any) => stripOrdTags(meta?.tags || []).forEach((tag: string) => names.add(tag)));
        return Array.from(names).sort(tagNameCollator.compare).map(value => ({ value, label: value }));
    }, [metaMap, tagOrder.custom]);
    const [columnOrder, setColumnOrder] = useState<string[]>(() => {
        const defaultCols = ['actions', 'lastRunTime', 'email', 'flowPoints', 'flowResetTime', 'flowLastUsed', 'firefoxInstance', 'firefoxGoogleLogin', 'museSync', 'museQuota', 'museCloudLink', 'googleMuseLink', 'employeeNumber', 'fbBanStatus', 'gmailLoginStatus', 'ext', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'];
        try {
            const saved = localStorage.getItem('__COLUMN_ORDER__');
            if (saved) {
                const parsed: string[] = JSON.parse(saved);
                // 原位拆分旧 fbCheckResult 为 fbBanStatus + gmailLoginStatus，保留用户原有列顺序
                const expanded: string[] = [];
                for (const c of parsed) {
                    if (c === 'fbCheckResult') {
                        expanded.push('fbBanStatus', 'gmailLoginStatus');
                    } else {
                        expanded.push(c);
                    }
                }
                const merged = Array.from(new Set(expanded)).filter((c: string) => defaultCols.includes(c));
                defaultCols.forEach(c => {
                    if (!merged.includes(c)) {
                        if (c === 'flowPoints') merged.splice(merged.indexOf('email') + 1, 0, c);
                        else if (c === 'flowResetTime') merged.splice(merged.indexOf('flowPoints') + 1, 0, c);
                        else if (c === 'flowLastUsed') merged.splice(merged.indexOf('flowResetTime') + 1, 0, c);
                        else if (c === 'firefoxInstance') merged.splice(merged.indexOf('flowLastUsed') + 1, 0, c);
                        else if (c === 'firefoxGoogleLogin') merged.splice(merged.indexOf('firefoxInstance') + 1, 0, c);
                        else if (c === 'museSync') merged.splice(merged.indexOf('firefoxGoogleLogin') + 1, 0, c);
                        else if (c === 'museQuota') merged.splice(merged.indexOf('museSync') + 1, 0, c);
                        else if (c === 'museCloudLink') merged.splice(merged.indexOf('museQuota') + 1, 0, c);
                        else if (c === 'googleMuseLink') merged.splice(merged.indexOf('museCloudLink') + 1, 0, c);
                        else if (c === 'fbBanStatus') merged.splice(merged.indexOf('employeeNumber') + 1, 0, c);
                        else if (c === 'gmailLoginStatus') merged.splice(merged.indexOf('fbBanStatus') + 1, 0, c);
                        else merged.push(c);
                    }
                });
                return ['actions', ...merged.filter((c: string) => c !== 'actions')];
            }
        } catch (e) {}
        return defaultCols;
    });
    useEffect(() => {
        const hasLegacy = columnOrder.includes('fbCheckResult');
        const missing = ['flowPoints', 'flowResetTime', 'flowLastUsed', 'firefoxGoogleLogin', 'museQuota', 'museCloudLink', 'googleMuseLink', 'fbBanStatus', 'gmailLoginStatus'].filter((c) => !columnOrder.includes(c));
        const actionsNotFirst = columnOrder[0] !== 'actions';
        if (hasLegacy || missing.length > 0 || actionsNotFirst) {
            setColumnOrder((prev) => {
                const expanded: string[] = [];
                for (const c of prev) {
                    if (c === 'fbCheckResult') expanded.push('fbBanStatus', 'gmailLoginStatus');
                    else expanded.push(c);
                }
                const next = Array.from(new Set(expanded));
                if (!next.includes('flowPoints')) {
                    const idx = next.indexOf('email');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'flowPoints');
                }
                if (!next.includes('flowResetTime')) {
                    const idx = next.indexOf('flowPoints');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'flowResetTime');
                }
                if (!next.includes('flowLastUsed')) {
                    const idx = next.indexOf('flowResetTime');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'flowLastUsed');
                }
                if (!next.includes('firefoxGoogleLogin')) {
                    const idx = next.indexOf('firefoxInstance');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'firefoxGoogleLogin');
                }
                if (!next.includes('museQuota')) {
                    const idx = next.indexOf('museSync');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'museQuota');
                }
                if (!next.includes('museCloudLink')) {
                    const idx = next.indexOf('museQuota');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'museCloudLink');
                }
                if (!next.includes('googleMuseLink')) {
                    const idx = next.indexOf('museCloudLink');
                    next.splice(idx >= 0 ? idx + 1 : 0, 0, 'googleMuseLink');
                }
                if (!next.includes('fbBanStatus')) {
                    const idx = next.indexOf('employeeNumber');
                    next.splice(idx >= 0 ? idx + 1 : next.length, 0, 'fbBanStatus');
                }
                if (!next.includes('gmailLoginStatus')) {
                    const idx = next.indexOf('fbBanStatus');
                    next.splice(idx >= 0 ? idx + 1 : next.length, 0, 'gmailLoginStatus');
                }
                const normalized = ['actions', ...next.filter((c) => c !== 'actions')];
                try { localStorage.setItem('__COLUMN_ORDER__', JSON.stringify(normalized)); } catch {}
                return normalized;
            });
        }
    }, [columnOrder]);

    const [draggingColKey, setDraggingColKey] = useState<string | null>(null);
    const [dragOverCol, setDragOverCol] = useState<{ key: string; side: 'before' | 'after' } | null>(null);
    const moveColumnByDrag = useCallback((sourceKey: string, targetKey: string, side: 'before' | 'after') => {
        if (!sourceKey || !targetKey || sourceKey === targetKey || sourceKey === 'actions') return;
        setColumnOrder((prev) => {
            const fromIdx = prev.indexOf(sourceKey);
            if (fromIdx < 0) return prev;
            const next = prev.filter((c) => c !== sourceKey);
            const actionsIdx = next.indexOf('actions');
            const minInsertIdx = actionsIdx >= 0 ? actionsIdx + 1 : 0;
            if (targetKey === 'actions') {
                next.splice(minInsertIdx, 0, sourceKey);
            } else {
                const targetIdx = next.indexOf(targetKey);
                if (targetIdx < 0) return prev;
                const insertIdx = Math.max(minInsertIdx, side === 'before' ? targetIdx : targetIdx + 1);
                next.splice(insertIdx, 0, sourceKey);
            }
            try { localStorage.setItem('__COLUMN_ORDER__', JSON.stringify(next)); } catch { }
            return next;
        });
    }, []);

    const [sidebarGroup, setSidebarGroup] = useState(() => {
        try { return localStorage.getItem('__NV_SIDEBAR_GROUP__') || '全部'; } catch { return '全部'; }
    });
    // 持久化侧边栏分组选择
    const handleSetSidebarGroup = useCallback((g: string) => {
        setSidebarGroup(g);
        try { localStorage.setItem('__NV_SIDEBAR_GROUP__', g); } catch { }
    }, []);
    const hasSelection = selectedRowKeys.length > 0;
    const handleForgetSelectedEmployees = async () => {
        if (accountType !== 'auto') { msg.warning('系统账号不支持此操作'); return; }
        const selectedIds = new Set(selectedRowKeys.map(Number));
        let remembered: MuseWorkerCard[];
        try { remembered = await IPC.send('musePoolListRememberedWorkers'); }
        catch { msg.error('无法读取 Muse 员工列表，请稍后重试'); return; }
        const targets = remembered.filter(w => w.accountId && selectedIds.has(Number(w.accountId)));
        if (!targets.length) { msg.info('所选账号中没有 Muse 已记住的员工'); return; }
        Modal.confirm({
            title: `忘记所选的 ${targets.length} 名 Muse 员工？`,
            content: `将移除 Muse 的记忆、员工编号绑定和排班分组；原账号保留，原工号封存不再分配。已打开的相关浏览器可能关闭。所选其他 ${selectedIds.size - new Set(targets.map(w => w.accountId)).size} 个账号不受影响。`,
            okText: '确认忘记', cancelText: '取消', okButtonProps: { danger: true },
            onOk: async () => {
                try {
                    await IPC.send('musePoolRemoveMembers', { keys: targets.map(w => w.key), mode: 'forget_member', releaseEmployeeId: false });
                    const latest: MuseWorkerCard[] = await IPC.send('musePoolListRememberedWorkers');
                    setEmployees(latest || []);
                    msg.success(`已忘记 ${targets.length} 名员工，原账号保留`);
                } catch (error: any) { msg.error(`忘记员工失败：${error?.message || String(error)}`); }
            },
        });
    };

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

    /* 列筛选：全列支持（包含 / 不包含 / 包含之一 / 不包含之一 + 关键词筛选），不同列之间为“且” */
    const [colFilters, setColFilters] = useState<ColFilterState>(() => {
        try {
            const saved = JSON.parse(localStorage.getItem(COL_FILTERS_STORAGE_KEY) || 'null');
            if (saved && typeof saved === 'object') {
                const next: ColFilterState = {};
                for (const k of ALL_FILTER_COL_KEYS) {
                    if (saved[k]) next[k] = normalizeFilterEntry(saved[k]);
                }
                return next;
            }
        } catch { }
        return {};
    });
    const [openFilterCol, setOpenFilterCol] = useState<FilterColKey | null>(null);
    const [onlySelectedTags, setOnlySelectedTags] = useState(() => {
        try { return localStorage.getItem('__NV_ONLY_SELECTED_TAGS__') === '1'; } catch { return false; }
    });
    const groupTagsFilterEntry = getColFilter(colFilters, 'groupTags');
    const groupTagsFilterVals = groupTagsFilterEntry.values;
    const isGroupTagsExcludeMode = groupTagsFilterEntry.mode === 'exclude' || groupTagsFilterEntry.mode === 'exclude_any';
    const visibleTagFilter = useMemo(
        () => (onlySelectedTags && !isGroupTagsExcludeMode && groupTagsFilterVals.length > 0
            ? new Set(groupTagsFilterVals)
            : undefined),
        [onlySelectedTags, isGroupTagsExcludeMode, groupTagsFilterVals],
    );
    const updateColFilter = useCallback((key: FilterColKey, patch: Partial<ColFilterEntry>) => {
        setColFilters(prev => {
            const cur = getColFilter(prev, key);
            const merged = normalizeFilterEntry({ ...cur, ...patch });
            const next: ColFilterState = { ...prev };
            if (isColFilterActive(merged) || merged.mode !== 'any') {
                next[key] = merged;
            } else {
                delete next[key];
            }
            try { localStorage.setItem(COL_FILTERS_STORAGE_KEY, JSON.stringify(next)); } catch { }
            return next;
        });
    }, []);
    const clearSingleColFilter = useCallback((key: FilterColKey) => {
        setColFilters(prev => {
            const next: ColFilterState = { ...prev };
            delete next[key];
            try { localStorage.setItem(COL_FILTERS_STORAGE_KEY, JSON.stringify(next)); } catch { }
            return next;
        });
    }, []);
    const clearColFilters = useCallback(() => {
        setColFilters({});
        try { localStorage.removeItem(COL_FILTERS_STORAGE_KEY); } catch { }
    }, []);

    const activeFilterEntries = useMemo(() => {
        const list: { key: FilterColKey; entry: ColFilterEntry }[] = [];
        for (const key of ALL_FILTER_COL_KEYS) {
            const entry = getColFilter(colFilters, key);
            if (isColFilterActive(entry)) list.push({ key, entry });
        }
        return list;
    }, [colFilters]);
    const activeColFilterCount = activeFilterEntries.length;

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

    const getColFilterData = useCallback((rec: any, key: FilterColKey): { values: string[] | null; searchText: string } => {
        switch (key) {
            case 'actions': {
                const isOpen = !!openMap[rec.id];
                const label = isOpen ? '已打开' : '未打开';
                return { values: [label], searchText: label };
            }
            case 'lastRunTime': {
                const latestTime = Math.max(historyMap?.[rec.email]?.lastVisit || 0, rec.lastOpenedTimestamp || 0);
                const dayLabel = latestTime ? dayjs(latestTime).format('YYYY-MM-DD') : '(无记录)';
                const fullText = latestTime ? dayjs(latestTime).format('YYYY-MM-DD HH:mm:ss') : '无记录';
                return { values: [dayLabel], searchText: fullText };
            }
            case 'email': {
                const email = String(rec.email || '').trim();
                const provider = isOutlookEmailAddress(email)
                    ? 'Outlook 邮箱'
                    : GMAIL_EMAIL_RE.test(email)
                        ? 'Gmail 邮箱'
                        : '其他邮箱';
                return { values: email ? [provider, email] : ['(空)'], searchText: `${provider} ${email}` };
            }
            case 'flowPoints': {
                const info = accountType === 'auto' ? flowDisplayByAccount.get(Number(rec.id)) : undefined;
                const v = info?.points;
                if (v == null) return { values: ['未记录'], searchText: '未记录 -' };
                if (info?.refreshedSinceUse && v < 50) {
                    return { values: ['已刷新', `原${v}分`], searchText: `已刷新 原${v} ${v} ${info.resetTime}` };
                }
                if (v > 50) {
                    return { values: ['>50分', `${v}分`], searchText: `>50 ${v} ${v}分 💎` };
                }
                if (v === 50) {
                    return { values: ['50分'], searchText: '50 50分' };
                }
                if (v > 0) {
                    return { values: ['1~49分', `${v}分`], searchText: `1~49分 ${v} ${v}分` };
                }
                return { values: ['0分'], searchText: '0 0分 用完' };
            }
            case 'flowResetTime': {
                const info = accountType === 'auto' ? flowDisplayByAccount.get(Number(rec.id)) : undefined;
                const rt = info?.resetTime || '';
                if (!rt) return { values: ['未记录'], searchText: '未记录 -' };
                const statusLabel = info?.refreshedSinceUse ? '已刷新' : '待刷新';
                return { values: [statusLabel, rt], searchText: `${rt} ${statusLabel}` };
            }
            case 'flowLastUsed': {
                const info = accountType === 'auto' ? flowDisplayByAccount.get(Number(rec.id)) : undefined;
                if (!info?.poolTs) return { values: ['从未用过'], searchText: '从未用过' };
                if (info.isToday) {
                    const vals = info.dayGenerated > 0 ? ['今天用过', `今日${info.dayGenerated}条`] : ['今天用过'];
                    return { values: vals, searchText: `今天用过 今天${info.hm} ${info.relText} ${info.dateYmd} ${info.dayGenerated ? `${info.dayGenerated}条` : ''}` };
                }
                return {
                    values: ['非今天用过', info.dateYmd],
                    searchText: `非今天用过 ${info.dateYmd} ${info.monthDay} ${info.hm} ${info.relText}`,
                };
            }
            case 'firefoxInstance': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                const label = b
                    ? `${firefoxInstanceNames?.[b.ffInstanceId] || b.ffInstanceId} (${b.ffInstanceId})`
                    : '未分配';
                const searchText = b ? `${label} ${b.containerName || ''}` : '未分配';
                return { values: [label], searchText };
            }
            case 'firefoxGoogleLogin': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                if (!b) return { values: ['未分配'], searchText: '未分配' };
                const isLogged = b.googleLoginStatus === 'logged_in' || (!b.googleLoginStatus && Boolean(b.googleLoggedInAt));
                const label = isLogged
                    ? '邮箱已登录'
                    : b.googleLoginStatus === 'login_required'
                        ? '邮箱未登录'
                        : '邮箱未确认';
                return { values: [label], searchText: `${label} ${b.ffInstanceId} ${b.containerName || ''}` };
            }
            case 'museSync': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                const label = !b ? '未分配' : b.museSyncedAt ? 'Muse已同步' : 'Muse未确认';
                return { values: [label], searchText: label };
            }
            case 'museQuota': {
                const q = accountType === 'auto' ? quotaByAccount.get(Number(rec.id)) : undefined;
                const qd = formatQuotaDisplay(q);
                const label = qd ? qd.shortText : '无额度数据';
                return { values: [label], searchText: qd ? `${qd.shortText} ${qd.tip}` : '无额度数据' };
            }
            case 'museCloudLink': {
                const cl = cloudLinkMap[String(rec?.email || '').trim().toLowerCase()];
                const st = cl?.museState;
                const label = st === 'connected' ? '已连接' : (st === 'disconnected' || st === 'none') ? '已断开' : '未检测';
                return { values: [label], searchText: `${label} ${cl?.museDetail || ''}` };
            }
            case 'googleMuseLink': {
                const cl = cloudLinkMap[String(rec?.email || '').trim().toLowerCase()];
                const st = cl?.googleState;
                const label = st === 'linked' ? '已关联' : (st === 'deleted' || st === 'none') ? '已断开' : '未检测';
                return { values: [label], searchText: `${label} ${cl?.googleDetail || ''}` };
            }
            case 'employeeNumber': {
                const empName = accountType === 'auto' ? employeeByAccount.get(Number(rec.id)) : undefined;
                const cat = !employeesLoaded
                    ? 'Muse 数据未加载'
                    : (accountType !== 'auto' || !rememberedAccountIds.has(Number(rec.id)))
                        ? '未在 Muse 记住'
                        : empName
                            ? '已记住，有员工编号'
                            : '已记住，无员工编号';
                return { values: empName ? [cat, empName] : [cat], searchText: `${empName || ''} ${cat}` };
            }
            case 'fbBanStatus': {
                const fb = latestFbResults.get(`${rec.id}:${String(rec.email || '').toLowerCase()}`);
                const { fbBanResult, fbResult } = formatFbCheckSummary(fb);
                const label = fbBanResult === 'clean' ? '未发现封号' : fbResult;
                return {
                    values: [label],
                    searchText: `${label} ${fb?.message || ''}`,
                };
            }
            case 'gmailLoginStatus': {
                const fb = latestFbResults.get(`${rec.id}:${String(rec.email || '').toLowerCase()}`);
                const { mailResult } = formatFbCheckSummary(fb);
                return {
                    values: [mailResult],
                    searchText: `${mailResult} ${fb?.message || ''}`,
                };
            }
            case 'ext': {
                const exts = getRowExts(rec);
                return { values: exts, searchText: (exts || []).join(' ') };
            }
            case 'password': {
                const hasPwd = Boolean(rec.password);
                const label = hasPwd ? '有密码' : '无密码';
                return { values: [label], searchText: `${rec.password || ''} ${label}` };
            }
            case 'twoFactor': {
                const has2fa = Boolean(rec.twoFactorCode);
                const label = has2fa ? '有2FA' : '无2FA';
                return { values: [label], searchText: `${rec.twoFactorCode || ''} ${label}` };
            }
            case 'runStatus': {
                const label = getStatusFilterKey(rec);
                const tip = getAccountStatusTooltip(rec.status || 'waiting', rec.lastVerifiedTimestamp, rec.logs) || '';
                return { values: [label], searchText: `${label} ${tip}` };
            }
            case 'note': {
                const clean = (metaMap[rec.id]?.note || '').replace(/<[^>]*>/g, '').trim();
                return { values: [clean || '(无备注)'], searchText: clean || '(无备注)' };
            }
            case 'badges': {
                const ids: string[] = metaMap[rec.id]?.badges || [];
                const labels = ids.map((id: string) => badgePresetsMap[id]?.label || id).filter(Boolean);
                const vals = labels.length ? labels : ['(无标识)'];
                return { values: vals, searchText: vals.join(' ') };
            }
            case 'groupTags': {
                const tags = getRowTags(rec);
                return { values: tags, searchText: tags.join(' ') };
            }
        }
    }, [
        openMap, historyMap, firefoxStatusBindings, firefoxInstanceNames, accountType,
        quotaByAccount, cloudLinkMap, flowDisplayByAccount, employeesLoaded, rememberedAccountIds, employeeByAccount,
        latestFbResults, getRowExts, metaMap, badgePresetsMap, getRowTags,
    ]);

    const getColSortValue = useCallback((rec: any, key: string): string | number => {
        switch (key) {
            case 'actions':
                return openMap[rec.id] ? 1 : 0;
            case 'lastRunTime':
                return Math.max(historyMap?.[rec.email]?.lastVisit || 0, rec.lastOpenedTimestamp || 0);
            case 'email':
                return String(rec.email || '').toLowerCase();
            case 'flowPoints':
                return accountType === 'auto' ? (flowDisplayByAccount.get(Number(rec.id))?.pointsSortValue ?? -1) : -1;
            case 'flowResetTime':
                return accountType === 'auto' ? (flowDisplayByAccount.get(Number(rec.id))?.resetTimeSortValue ?? '99:99') : '99:99';
            case 'flowLastUsed':
                return accountType === 'auto' ? (flowDisplayByAccount.get(Number(rec.id))?.lastUsedSortValue ?? 0) : 0;
            case 'firefoxInstance': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                return b ? `${firefoxInstanceNames?.[b.ffInstanceId] || b.ffInstanceId} (${b.ffInstanceId})` : '';
            }
            case 'firefoxGoogleLogin': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                if (!b) return 0;
                const isLogged = b.googleLoginStatus === 'logged_in' || (!b.googleLoginStatus && Boolean(b.googleLoggedInAt));
                return isLogged ? 3 : b.googleLoginStatus === 'login_required' ? 1 : 2;
            }
            case 'museSync': {
                const b = firefoxStatusBindings?.[String(rec.id)];
                return !b ? 0 : b.museSyncedAt ? 2 : 1;
            }
            case 'museQuota': {
                const q = accountType === 'auto' ? quotaByAccount.get(Number(rec.id)) : undefined;
                return parseQuotaNumber(q);
            }
            case 'museCloudLink': {
                const st = cloudLinkMap[String(rec?.email || '').trim().toLowerCase()]?.museState;
                return st === 'connected' ? 2 : (st === 'disconnected' || st === 'none') ? 1 : 0;
            }
            case 'googleMuseLink': {
                const st = cloudLinkMap[String(rec?.email || '').trim().toLowerCase()]?.googleState;
                return st === 'linked' ? 2 : (st === 'deleted' || st === 'none') ? 1 : 0;
            }
            case 'employeeNumber':
                return (accountType === 'auto' ? employeeByAccount.get(Number(rec.id)) : '') || '';
            case 'fbBanStatus': {
                const { fbBanResult } = formatFbCheckSummary(latestFbResults.get(`${rec.id}:${String(rec.email || '').toLowerCase()}`));
                return fbBanResult === 'banned' ? 3 : fbBanResult === 'clean' ? 1 : fbBanResult ? 2 : 0;
            }
            case 'gmailLoginStatus': {
                const { gmailLoginResult } = formatFbCheckSummary(latestFbResults.get(`${rec.id}:${String(rec.email || '').toLowerCase()}`));
                return gmailLoginResult === 'not_logged_in' ? 3 : gmailLoginResult === 'logged_in' ? 1 : gmailLoginResult ? 2 : 0;
            }
            case 'ext':
                return (getRowExts(rec) || []).join(',');
            case 'password':
                return String(rec.password || '');
            case 'twoFactor':
                return String(rec.twoFactorCode || '');
            case 'runStatus':
                return getStatusFilterKey(rec);
            case 'note':
                return (metaMap[rec.id]?.note || '').replace(/<[^>]*>/g, '').trim();
            case 'badges': {
                const ids: string[] = metaMap[rec.id]?.badges || [];
                return ids.map((id: string) => badgePresetsMap[id]?.label || id).join(',');
            }
            case 'groupTags':
                return stripOrdTags(metaMap[rec.id]?.tags || []).join(',');
            default:
                return String((rec as any)[key] ?? '');
        }
    }, [
        openMap, historyMap, firefoxStatusBindings, firefoxInstanceNames, accountType,
        quotaByAccount, cloudLinkMap, flowDisplayByAccount, employeeByAccount, latestFbResults, getRowExts,
        metaMap, badgePresetsMap,
    ]);

    const extLoadedCount = useMemo(
        () => groupFilteredData.reduce((n: number, r: any) => n + (getRowExts(r) ? 1 : 0), 0),
        [groupFilteredData, getRowExts],
    );

    const loadAllExtensions = useCallback(() => {
        onLoadExtensionsFor?.(groupFilteredData);
    }, [onLoadExtensionsFor, groupFilteredData]);

    // 启用插件筛选或排序时确保当前范围内的账号都已加载插件数据
    const isExtFilterActive = isColFilterActive(getColFilter(colFilters, 'ext'));
    useEffect(() => {
        if (isExtFilterActive || sortField === 'ext') loadAllExtensions();
    }, [isExtFilterActive, sortField, loadAllExtensions]);

    // 仅在某列筛选弹窗打开时按需统计该列选项，避免 17 列每次渲染全量遍历
    const openFilterOptions = useMemo((): FilterOption[] => {
        if (!openFilterCol) return [];
        const counts = new Map<string, number>();
        for (const r of groupFilteredData) {
            const vals = getColFilterData(r, openFilterCol).values;
            if (!vals) continue;
            for (const v of vals) {
                counts.set(v, (counts.get(v) || 0) + 1);
            }
        }
        const selected = getColFilter(colFilters, openFilterCol).values;
        selected.forEach(v => { if (!counts.has(v)) counts.set(v, 0); });
        return Array.from(counts, ([value, count]) => ({ value, count }))
            .sort((a, b) => b.count - a.count || tagNameCollator.compare(a.value, b.value));
    }, [openFilterCol, groupFilteredData, getColFilterData, colFilters]);

    const filteredData = useMemo(() => {
        let rows = groupFilteredData;
        if (activeFilterEntries.length > 0) {
            rows = groupFilteredData.filter((r: any) => {
                for (const { key, entry } of activeFilterEntries) {
                    const { values, searchText } = getColFilterData(r, key);
                    if (entry.values.length > 0) {
                        if (!values || !matchValuesByMode(values, entry.values, entry.mode)) return false;
                    }
                    if (entry.keyword.trim().length > 0) {
                        if (key === 'ext' && !values) return false;
                        if (!matchKeywordsByMode(searchText, entry.keyword, entry.mode)) return false;
                    }
                }
                return true;
            });
        }
        if (sortField && sortOrder) {
            const arr = rows.slice();
            arr.sort((a: any, b: any) => {
                const valA = getColSortValue(a, sortField);
                const valB = getColSortValue(b, sortField);
                if (valA === valB) {
                    const idA = Number(a.id);
                    const idB = Number(b.id);
                    if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) return idA - idB;
                    return String(a.id).localeCompare(String(b.id));
                }
                let cmp: number;
                if (typeof valA === 'number' && typeof valB === 'number') {
                    cmp = valA - valB;
                } else {
                    cmp = tagNameCollator.compare(String(valA), String(valB));
                }
                return sortOrder === 'asc' ? cmp : -cmp;
            });
            return arr;
        }
        return rows;
    }, [groupFilteredData, activeFilterEntries, getColFilterData, sortField, sortOrder, getColSortValue]);

    const renderColFilter = (key: FilterColKey) => {
        const entry = getColFilter(colFilters, key);
        const options = openFilterCol === key ? openFilterOptions : [];
        let extra: React.ReactNode = undefined;
        let hint: React.ReactNode = undefined;

        if (key === 'runStatus') {
            const todayKey = `可用-${dayjs().format('YYYY-MM-DD')}`;
            const isExcludingToday =
                entry.mode === 'exclude' &&
                !entry.keyword.trim() &&
                entry.values.length === 1 &&
                entry.values[0] === todayKey;
            const isOnlyToday =
                (entry.mode === 'all' || entry.mode === 'any') &&
                !entry.keyword.trim() &&
                entry.values.length === 1 &&
                entry.values[0] === todayKey;
            extra = (
                <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                    <Button
                        size="small"
                        type={isExcludingToday ? 'primary' : 'default'}
                        onClick={() =>
                            isExcludingToday
                                ? clearSingleColFilter('runStatus')
                                : updateColFilter('runStatus', { values: [todayKey], mode: 'exclude', keyword: '' })
                        }
                    >
                        🚫 排除今日可用
                    </Button>
                    <Button
                        size="small"
                        type={isOnlyToday ? 'primary' : 'default'}
                        onClick={() =>
                            isOnlyToday
                                ? clearSingleColFilter('runStatus')
                                : updateColFilter('runStatus', { values: [todayKey], mode: 'all', keyword: '' })
                        }
                    >
                        只看今日可用
                    </Button>
                </div>
            );
        } else if (key === 'groupTags') {
            extra = (
                <div style={{ marginBottom: 8 }}>
                    <Checkbox checked={onlySelectedTags} onChange={e => {
                        setOnlySelectedTags(e.target.checked);
                        try { localStorage.setItem('__NV_ONLY_SELECTED_TAGS__', e.target.checked ? '1' : '0'); } catch { }
                    }}>仅显示选中的标签</Checkbox>
                    <div style={{ color: '#94a3b8', fontSize: 11, marginTop: 3 }}>未选择标签时显示全部；仅影响显示。</div>
                </div>
            );
        } else if (key === 'ext') {
            const total = groupFilteredData.length;
            if (extLoadedCount < total) {
                hint = `插件数据加载中 ${extLoadedCount}/${total}，选项会陆续出现`;
            }
        }

        return (
            <ColumnFilterButton
                title={COL_LABELS[key] || key}
                options={options}
                selected={entry.values}
                mode={entry.mode}
                keyword={entry.keyword}
                onChange={(values) => updateColFilter(key, { values })}
                onModeChange={(mode) => updateColFilter(key, { mode })}
                onKeywordChange={(keyword) => updateColFilter(key, { keyword })}
                onClear={() => clearSingleColFilter(key)}
                onOpenChange={(open) => {
                    setOpenFilterCol(open ? key : (prev => (prev === key ? null : prev)));
                    if (open && key === 'ext') loadAllExtensions();
                }}
                hint={hint}
                extra={extra}
            />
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
    const handleTableScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
        onTableScroll();
        e.currentTarget.classList.toggle('nv-table-main--scrolled-x', e.currentTarget.scrollLeft > 0);
    }, [onTableScroll]);
    const actionsColumnVisible = isColumnVisible(columnVisibility, 'actions');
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
        const context = document.createElement('canvas').getContext('2d');
        if (context) context.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        for (const rec of filteredData) {
            const meta = metaMap[rec.id];
            const tags = stripOrdTags(meta?.tags || []).filter(tag => !visibleTagFilter || visibleTagFilter.has(tag));
            // 标签本身、间距、单元格内边距和末尾编辑按钮都需要预留宽度。
            const totalW = tags.reduce((sum: number, t: string) => sum + Math.ceil(context?.measureText(t).width ?? t.length * 12) + 20, 0) + 56;
            if (totalW > maxLen) maxLen = totalW;
        }
        return Math.max(maxLen, 144);
    }, [filteredData, metaMap, columnVisibility.groupTags, visibleTagFilter]);

    /* 计算表格总宽度 - 所有列固定宽度之和 */
    const tableMinWidth = useMemo(() => {
        let w = 36; // check is always visible
        if (isColumnVisible(columnVisibility, 'actions')) w += COL_WIDTHS.actions;
        if (isColumnVisible(columnVisibility, 'lastRunTime')) w += COL_WIDTHS.lastRunTime;
        if (isColumnVisible(columnVisibility, 'fbBanStatus')) w += COL_WIDTHS.fbBanStatus;
        if (isColumnVisible(columnVisibility, 'gmailLoginStatus')) w += COL_WIDTHS.gmailLoginStatus;
        if (isColumnVisible(columnVisibility, 'employeeNumber')) w += COL_WIDTHS.employeeNumber;
        if (isColumnVisible(columnVisibility, 'email')) w += COL_WIDTHS.email;
        if (isColumnVisible(columnVisibility, 'flowPoints')) w += COL_WIDTHS.flowPoints;
        if (isColumnVisible(columnVisibility, 'flowResetTime')) w += COL_WIDTHS.flowResetTime;
        if (isColumnVisible(columnVisibility, 'flowLastUsed')) w += COL_WIDTHS.flowLastUsed;
        if (isColumnVisible(columnVisibility, 'firefoxInstance')) w += COL_WIDTHS.firefoxInstance;
        if (isColumnVisible(columnVisibility, 'firefoxGoogleLogin')) w += COL_WIDTHS.firefoxGoogleLogin;
        if (isColumnVisible(columnVisibility, 'museSync')) w += COL_WIDTHS.museSync;
        if (isColumnVisible(columnVisibility, 'museQuota')) w += COL_WIDTHS.museQuota;
        if (isColumnVisible(columnVisibility, 'museCloudLink')) w += COL_WIDTHS.museCloudLink;
        if (isColumnVisible(columnVisibility, 'googleMuseLink')) w += COL_WIDTHS.googleMuseLink;
        if (isColumnVisible(columnVisibility, 'ext')) w += COL_WIDTHS.ext;
        if (isColumnVisible(columnVisibility, 'password')) w += COL_WIDTHS.password;
        if (isColumnVisible(columnVisibility, 'twoFactor')) w += COL_WIDTHS.twoFactor;
        if (isColumnVisible(columnVisibility, 'runStatus')) w += COL_WIDTHS.runStatus;
        if (isColumnVisible(columnVisibility, 'note')) w += COL_WIDTHS.note;
        if (isColumnVisible(columnVisibility, 'badges')) w += COL_WIDTHS.badges;
        if (isColumnVisible(columnVisibility, 'groupTags')) w += tagColWidth;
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

    const handleSaveRowPassword = useCallback(async (id: number, newPassword: string) => {
        try {
            await IPC.send('batchUpdateAccountPasswords', {
                updates: [{ id, password: newPassword }],
                note: '行内手动修改密码',
            });
            msg?.success?.('密码已保存，旧密码已自动备份');
        } catch (e: any) {
            msg?.error?.(`保存密码失败：${e?.message || String(e)}`);
            throw e;
        }
    }, [IPC, msg]);

    const handleSaveRow2FA = useCallback(async (id: number, newSecret: string) => {
        try {
            await IPC.send('batchUpdateAccount2FA', {
                updates: [{ id, twoFactorCode: newSecret }],
                note: '行内手动修改 2FA',
            });
            msg?.success?.('2FA 密钥已保存，旧密钥已自动备份');
        } catch (e: any) {
            msg?.error?.(`保存 2FA 失败：${e?.message || String(e)}`);
            throw e;
        }
    }, [IPC, msg]);

    const handleCopySelectedEmployeeNumbers = useCallback((separator: '\n' | ', ' = '\n') => {
        if (accountType !== 'auto') {
            msg?.warning?.('系统账号没有 Muse 员工编号');
            return;
        }
        const selectedSet = new Set(selectedRowKeys.map(Number).filter((id) => Number.isFinite(id)));
        if (!selectedSet.size) {
            msg?.warning?.('请先勾选账号');
            return;
        }
        // 优先按当前表格显示顺序收集，再补齐不在当前筛选结果里的已选账号
        const orderedIds: number[] = [];
        const seen = new Set<number>();
        for (const r of filteredData) {
            const id = Number(r?.id);
            if (selectedSet.has(id) && !seen.has(id)) {
                orderedIds.push(id);
                seen.add(id);
            }
        }
        for (const id of selectedSet) {
            if (!seen.has(id)) {
                orderedIds.push(id);
                seen.add(id);
            }
        }
        const numbers: string[] = [];
        let missing = 0;
        for (const id of orderedIds) {
            const emp = employeeByAccount.get(id);
            if (emp) numbers.push(emp);
            else missing++;
        }
        if (!numbers.length) {
            msg?.warning?.('所选账号均暂无员工编号');
            return;
        }
        const text = numbers.join(separator);
        if (IPC?.send) {
            void IPC.send('writeToClipboard', text);
        } else {
            void navigator.clipboard?.writeText?.(text).catch(() => {});
        }
        msg?.success?.(
            `已复制 ${numbers.length} 个员工编号${missing > 0 ? `（跳过 ${missing} 个无编号账号）` : ''}`,
        );
    }, [accountType, selectedRowKeys, filteredData, employeeByAccount, IPC, msg]);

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
                            {tagFilter.length > 0 && (
                                <Button size="small" className="nv-filter-chip" icon={<Icon icon="mdi:filter-off" width={14} />}
                                    onClick={() => setTagFilter([])}>
                                    标签筛选 {tagFilter.length} ×
                                </Button>
                            )}
                            {activeColFilterCount > 0 && (
                                <Tooltip title={activeFilterEntries.map(({ key, entry }) => {
                                    const parts: string[] = [];
                                    if (entry.values.length) parts.push(entry.values.join('、'));
                                    if (entry.keyword.trim()) parts.push(`关键词「${entry.keyword.trim()}」`);
                                    return `${COL_LABELS[key] || key}（${FILTER_MODE_LABELS[entry.mode]}）：${parts.join(' + ')}`;
                                }).join('\n')} overlayStyle={{ whiteSpace: 'pre-line' }}>
                                    <Button size="small" className="nv-filter-chip" icon={<Icon icon="mdi:filter-remove-outline" width={14} />}
                                        onClick={clearColFilters}>
                                        列筛选 {activeColFilterCount} ×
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
                                    行高 {rowHeight}px
                                </Button>
                            </Popover>
                            <Tooltip title="展开/收起列显示与拖拽排序控制栏">
                                <Button
                                    size="small"
                                    type={colsBarOpen ? 'primary' : 'default'}
                                    icon={<Icon icon="mdi:view-column-outline" width={14} />}
                                    onClick={() => setColsBarOpen((v) => !v)}
                                >
                                    列管理 ({columnOrder.filter(k => COL_LABELS[k] && isColumnVisible(columnVisibility, k)).length}/{columnOrder.filter(k => !!COL_LABELS[k]).length})
                                </Button>
                            </Tooltip>
                            {onOpenFirefoxPool && (
                                <Tooltip title="管理 Muse 的 Firefox 多容器实例与绑定关系">
                                    <Button
                                        size="small"
                                        onClick={onOpenFirefoxPool}
                                    >
                                        🦊 Firefox容器{firefoxBindings && Object.keys(firefoxBindings).length > 0 ? ` (${Object.keys(firefoxBindings).length})` : ''}
                                    </Button>
                                </Tooltip>
                            )}
                        </div>
                        <div className="new-toolbar-right">
                            <div className="nv-account-switch-wrap">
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

                            <div className="nv-top-quick-group">
                                <AntSelect
                                    size="small"
                                    value={quickGroupTarget || undefined}
                                    placeholder="选择分组"
                                    style={{ width: 126 }}
                                    options={groupList.map((group) => ({ label: group, value: group }))}
                                    onChange={onQuickGroupTargetChange}
                                    variant="borderless"
                                    popupMatchSelectWidth={false}
                                />
                                <Tooltip title={hasSelection ? `将 ${selectedRowKeys.length} 个账号放入「${quickGroupTarget || '...'}」` : '先勾选账号'}>
                                    <button
                                        type="button"
                                        className="nv-tqg-btn nv-tqg-btn--primary"
                                        disabled={!hasSelection || !quickGroupTarget}
                                        onClick={() => onQuickAssignGroup()}
                                    >
                                        放入
                                    </button>
                                </Tooltip>
                                <Tooltip title={hasSelection ? '将选中账号从当前分组移除' : '先勾选账号'}>
                                    <button
                                        type="button"
                                        className="nv-tqg-btn nv-tqg-btn--danger"
                                        disabled={!hasSelection}
                                        onClick={() => onRemoveFromCurrentGroup()}
                                    >
                                        移出
                                    </button>
                                </Tooltip>
                                <Tooltip title={hasSelection ? '保留当前分组，移除选中账号的其他全部分组' : '先勾选账号'}>
                                    <button
                                        type="button"
                                        className="nv-tqg-btn"
                                        disabled={!hasSelection}
                                        onClick={() => onRemoveFromCurrentGroup(undefined, true)}
                                    >
                                        仅留当前
                                    </button>
                                </Tooltip>
                                <Tooltip title="管理全部分组">
                                    <button
                                        type="button"
                                        className="nv-tqg-btn nv-tqg-btn--icon"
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
                        {/* 全列显示/隐藏 + 直接拖拽排序控制栏（默认收起保持界面清爽，点顶部「列管理」展开） */}
                        {colsBarOpen && (() => {
                            const visibleCount = columnOrder.filter(k => COL_LABELS[k] && isColumnVisible(columnVisibility, k)).length;
                            const totalCols = columnOrder.filter(k => !!COL_LABELS[k]).length;
                            const hiddenCols = columnOrder.filter(k => COL_LABELS[k] && !isColumnVisible(columnVisibility, k));
                            return (
                                <div
                                    className="nv-cols-control-bar"
                                    onDragOver={(e) => { if (draggingColKey) e.preventDefault(); }}
                                >
                                    <span className="nv-cols-control-label">
                                        <Icon icon="mdi:view-column-outline" width={14} />
                                        <span>列显示 ({visibleCount}/{totalCols})</span>
                                    </span>
                                    {columnOrder.map((k) => {
                                        const label = COL_LABELS[k];
                                        if (!label) return null;
                                        const visible = isColumnVisible(columnVisibility, k);
                                        const filterActive = isColFilterActive(getColFilter(colFilters, k as FilterColKey));
                                        const isPinnedCol = k === 'actions';
                                        const isDragging = draggingColKey === k;
                                        const isDropTarget = dragOverCol?.key === k && draggingColKey !== k;
                                        const dropShadow = isDropTarget
                                            ? dragOverCol.side === 'before'
                                                ? '-3px 0 0 0 var(--color-primary)'
                                                : '3px 0 0 0 var(--color-primary)'
                                            : undefined;
                                        return (
                                            <Tooltip
                                                key={k}
                                                open={draggingColKey ? false : undefined}
                                                title={`${visible ? '点击隐藏' : '点击显示'}「${label}」列${isPinnedCol ? ' · 固定在左侧' : ' · 拖拽可调整列顺序'}${filterActive ? '（该列有生效中的筛选）' : ''}`}
                                            >
                                                <button
                                                    type="button"
                                                    draggable={!isPinnedCol}
                                                    className={`nv-col-chip ${visible ? 'nv-col-chip--on' : 'nv-col-chip--off'} ${isDragging ? 'nv-col-chip--dragging' : ''}`}
                                                    onDragStart={(e) => {
                                                        if (isPinnedCol) {
                                                            e.preventDefault();
                                                            return;
                                                        }
                                                        setDraggingColKey(k);
                                                        e.dataTransfer.effectAllowed = 'move';
                                                        try { e.dataTransfer.setData('text/plain', k); } catch { }
                                                    }}
                                                    onDragOver={(e) => {
                                                        e.preventDefault();
                                                        e.dataTransfer.dropEffect = 'move';
                                                        const rect = e.currentTarget.getBoundingClientRect();
                                                        const side: 'before' | 'after' = isPinnedCol
                                                            ? 'after'
                                                            : (e.clientX < rect.left + rect.width / 2 ? 'before' : 'after');
                                                        setDragOverCol((prev) =>
                                                            prev && prev.key === k && prev.side === side ? prev : { key: k, side },
                                                        );
                                                    }}
                                                    onDragLeave={(e) => {
                                                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                                            setDragOverCol((prev) => (prev?.key === k ? null : prev));
                                                        }
                                                    }}
                                                    onDrop={(e) => {
                                                        e.preventDefault();
                                                        const sourceKey = draggingColKey || e.dataTransfer.getData('text/plain');
                                                        const rect = e.currentTarget.getBoundingClientRect();
                                                        const side: 'before' | 'after' = isPinnedCol
                                                            ? 'after'
                                                            : (e.clientX < rect.left + rect.width / 2 ? 'before' : 'after');
                                                        moveColumnByDrag(sourceKey, k, side);
                                                        setDraggingColKey(null);
                                                        setDragOverCol(null);
                                                    }}
                                                    onDragEnd={() => {
                                                        setDraggingColKey(null);
                                                        setDragOverCol(null);
                                                    }}
                                                    onClick={() => toggleColumnVisibility(k as keyof ColumnVisibility)}
                                                    style={{
                                                        cursor: isPinnedCol ? 'pointer' : (isDragging ? 'grabbing' : 'grab'),
                                                        boxShadow: dropShadow,
                                                    }}
                                                >
                                                    <Icon icon={visible ? 'mdi:eye-outline' : 'mdi:eye-off-outline'} width={12} />
                                                    <span>{label}</span>
                                                    {isPinnedCol && (
                                                        <Icon icon="mdi:pin" width={11} style={{ opacity: 0.65 }} />
                                                    )}
                                                    {filterActive && (
                                                        <Icon icon="mdi:filter" width={11} style={{ color: 'var(--color-primary)', marginLeft: 1 }} />
                                                    )}
                                                </button>
                                            </Tooltip>
                                        );
                                    })}
                                    {hiddenCols.length > 0 && (
                                        <button
                                            type="button"
                                            className="nv-col-chip nv-col-chip--primary"
                                            onClick={() => hiddenCols.forEach(k => toggleColumnVisibility(k as keyof ColumnVisibility))}
                                        >
                                            <Icon icon="mdi:eye-check-outline" width={12} />
                                            全部显示
                                        </button>
                                    )}
                                    <Tooltip title="恢复所有列的默认排列顺序">
                                        <button
                                            type="button"
                                            className="nv-col-chip nv-col-chip--action"
                                            onClick={() => {
                                                const defaultOrder = ['actions', 'lastRunTime', 'email', 'flowPoints', 'flowResetTime', 'flowLastUsed', 'firefoxInstance', 'firefoxGoogleLogin', 'museSync', 'museQuota', 'museCloudLink', 'googleMuseLink', 'employeeNumber', 'fbBanStatus', 'gmailLoginStatus', 'ext', 'password', 'twoFactor', 'runStatus', 'note', 'badges', 'groupTags'];
                                                setColumnOrder(defaultOrder);
                                                try { localStorage.setItem('__COLUMN_ORDER__', JSON.stringify(defaultOrder)); } catch { }
                                            }}
                                        >
                                            <Icon icon="mdi:restore" width={12} />
                                            默认顺序
                                        </button>
                                    </Tooltip>
                                </div>
                            );
                        })()}
                        <div ref={tableScrollRef} onScroll={handleTableScroll} className="nv-table-main" style={{ overflow: 'auto' }}>
                            <div className="nv-table-header" style={{ minWidth: tableMinWidth }}>
                                <div className={`nv-col nv-col--check nv-col--sticky-left ${!actionsColumnVisible ? 'nv-col--sticky-edge' : ''}`}>
                                    <Checkbox
                                        indeterminate={pagedData.some((d: any) => selectedRowKeys.includes(d.id)) && !pagedData.every((d: any) => selectedRowKeys.includes(d.id))}
                                        checked={pagedData.length > 0 && pagedData.every((d: any) => selectedRowKeys.includes(d.id))}
                                        onChange={e => e.target.checked ? handleSelectAllFiltered() : setSelectedRowKeys(prev => prev.filter(k => !pagedData.some((d: any) => d.id === k)))} />
                                </div>
                                {actionsColumnVisible && (
                                    <div key="actions" className="nv-col nv-col--actions nv-col--sticky-left nv-col--sticky-edge">
                                        <ColHeaderToggle
                                            label={COL_LABELS.actions}
                                            colKey="actions"
                                            onToggle={(k: string) => toggleColumnVisibility(k as any)}
                                            sortField={sortField}
                                            sortOrder={sortOrder}
                                            onSortChange={onSortChange}
                                            filter={renderColFilter('actions')}
                                        />
                                    </div>
                                )}
                                {columnOrder.map(colKey => {
                                    if (colKey === 'actions' || !isColumnVisible(columnVisibility, colKey)) return null;

                                    const headerProps = {
                                        label: COL_LABELS[colKey] || colKey,
                                        colKey,
                                        onToggle: (k: string) => toggleColumnVisibility(k as any),
                                        sortField,
                                        sortOrder,
                                        onSortChange,
                                    };

                                    switch (colKey) {
                                        case 'lastRunTime':
                                            return <div key="lastRunTime" className="nv-col nv-col--time"><ColHeaderToggle {...headerProps} filter={renderColFilter('lastRunTime')} /></div>;
                                        case 'email':
                                            return <div key="email" className="nv-col nv-col--email"><ColHeaderToggle {...headerProps} filter={renderColFilter('email')} /></div>;
                                        case 'flowPoints':
                                            return <div key="flowPoints" className="nv-col" style={{ width: COL_WIDTHS.flowPoints, flex: `0 0 ${COL_WIDTHS.flowPoints}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('flowPoints')} /></div>;
                                        case 'flowResetTime':
                                            return <div key="flowResetTime" className="nv-col" style={{ width: COL_WIDTHS.flowResetTime, flex: `0 0 ${COL_WIDTHS.flowResetTime}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('flowResetTime')} /></div>;
                                        case 'flowLastUsed':
                                            return <div key="flowLastUsed" className="nv-col" style={{ width: COL_WIDTHS.flowLastUsed, flex: `0 0 ${COL_WIDTHS.flowLastUsed}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('flowLastUsed')} /></div>;
                                        case 'firefoxInstance':
                                            return <div key="firefoxInstance" className="nv-col" style={{ width: COL_WIDTHS.firefoxInstance, flex: `0 0 ${COL_WIDTHS.firefoxInstance}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('firefoxInstance')} /></div>;
                                        case 'firefoxGoogleLogin':
                                            return <div key="firefoxGoogleLogin" className="nv-col" style={{ width: COL_WIDTHS.firefoxGoogleLogin, flex: `0 0 ${COL_WIDTHS.firefoxGoogleLogin}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('firefoxGoogleLogin')} /></div>;
                                        case 'museSync':
                                            return <div key="museSync" className="nv-col" style={{ width: COL_WIDTHS.museSync, flex: `0 0 ${COL_WIDTHS.museSync}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('museSync')} /></div>;
                                        case 'museQuota':
                                            return <div key="museQuota" className="nv-col" style={{ width: COL_WIDTHS.museQuota, flex: `0 0 ${COL_WIDTHS.museQuota}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('museQuota')} /></div>;
                                        case 'museCloudLink':
                                            return <div key="museCloudLink" className="nv-col" style={{ width: COL_WIDTHS.museCloudLink, flex: `0 0 ${COL_WIDTHS.museCloudLink}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('museCloudLink')} /></div>;
                                        case 'googleMuseLink':
                                            return <div key="googleMuseLink" className="nv-col" style={{ width: COL_WIDTHS.googleMuseLink, flex: `0 0 ${COL_WIDTHS.googleMuseLink}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('googleMuseLink')} /></div>;
                                        case 'fbBanStatus':
                                            return <div key="fbBanStatus" className="nv-col" style={{ width: COL_WIDTHS.fbBanStatus, flex: `0 0 ${COL_WIDTHS.fbBanStatus}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('fbBanStatus')} /></div>;
                                        case 'gmailLoginStatus':
                                            return <div key="gmailLoginStatus" className="nv-col" style={{ width: COL_WIDTHS.gmailLoginStatus, flex: `0 0 ${COL_WIDTHS.gmailLoginStatus}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('gmailLoginStatus')} /></div>;
                                        case 'employeeNumber':
                                            return <div key="employeeNumber" className="nv-col" style={{ width: COL_WIDTHS.employeeNumber, flex: `0 0 ${COL_WIDTHS.employeeNumber}px` }}><ColHeaderToggle {...headerProps} filter={renderColFilter('employeeNumber')} /></div>;
                                        case 'ext':
                                            return <div key="ext" className="nv-col nv-col--ext"><ColHeaderToggle {...headerProps} filter={<>{onRefreshExtensions && <Tooltip title="重新扫描当前页账号的插件"><button type="button" style={{ border: 'none', background: 'transparent', padding: 0, width: 20, height: 20, borderRadius: 4, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', cursor: 'pointer', flexShrink: 0 }} onClick={(e) => { e.stopPropagation(); onRefreshExtensions(); }}><Icon icon="mdi:refresh" width={14} /></button></Tooltip>}{renderColFilter('ext')}</>} /></div>;
                                        case 'password':
                                            return <div key="password" className="nv-col nv-col--pwd"><ColHeaderToggle {...headerProps} filter={renderColFilter('password')} /></div>;
                                        case 'twoFactor':
                                            return <div key="twoFactor" className="nv-col nv-col--2fa"><ColHeaderToggle {...headerProps} filter={renderColFilter('twoFactor')} /></div>;
                                        case 'runStatus':
                                            return <div key="runStatus" className="nv-col nv-col--status"><ColHeaderToggle {...headerProps} filter={renderColFilter('runStatus')} /></div>;
                                        case 'note':
                                            return <div key="note" className="nv-col nv-col--note"><ColHeaderToggle {...headerProps} filter={renderColFilter('note')} /></div>;
                                        case 'badges':
                                            return <div key="badges" className="nv-col nv-col--badges"><ColHeaderToggle {...headerProps} filter={renderColFilter('badges')} /></div>;
                                        case 'groupTags':
                                            return <div key="groupTags" className="nv-col nv-col--tags" style={{ width: tagColWidth }}><ColHeaderToggle {...headerProps} filter={<>{renderColFilter('groupTags')}<Popover trigger="click" placement="bottomRight" content={<div style={{ width: 300 }} onClick={e => e.stopPropagation()}>
                                                <div style={{ fontWeight: 600, marginBottom: 8 }}>每个账号的标签顺序</div>
                                                <AntSelect size="small" style={{ width: '100%' }} value={tagOrder.mode} onChange={(mode: TagOrderMode) => updateTagOrder({ ...tagOrder, mode })} options={[
                                                    { value: 'original', label: '原有顺序' },
                                                    { value: 'name_asc', label: '名称升序' },
                                                    { value: 'name_desc', label: '名称降序' },
                                                    { value: 'custom', label: '自定义优先顺序' },
                                                ]} />
                                                {tagOrder.mode === 'custom' && <><div style={{ margin: '8px 0 4px', color: '#64748b', fontSize: 12 }}>按希望的顺序依次选择标签，未选择的按名称排列。</div><AntSelect mode="multiple" size="small" style={{ width: '100%' }} placeholder="依次选择优先显示的标签" value={tagOrder.custom} options={tagOrderOptions} onChange={(custom: string[]) => updateTagOrder({ ...tagOrder, custom })} /></>}
                                            </div>}><Tooltip title="设置每行标签顺序"><button className="nv-layout-btn" onClick={e => e.stopPropagation()} style={{ padding: '0 2px' }}><Icon icon="mdi:sort-variant" width={15} /></button></Tooltip></Popover></>} /></div>;
                                        default:
                                            return null;
                                    }
                                })}
                            </div>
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
                                                fbCheckRecord={latestFbResults.get(`${rec.id}:${String(rec.email || '').toLowerCase()}`)}
                                                employeeNumber={accountType === 'auto' ? employeeByAccount.get(Number(rec.id)) : undefined}
                                                museQuota={accountType === 'auto' ? quotaByAccount.get(Number(rec.id)) : undefined}
                                                cloudLink={cloudLinkMap[String(rec.email || '').trim().toLowerCase()]}
                                                flowInfo={accountType === 'auto' ? flowDisplayByAccount.get(Number(rec.id)) : undefined}
                                                tagOrderMode={tagOrder.mode}
                                                customTagOrder={tagOrder.custom}
                                                visibleTagFilter={visibleTagFilter}
                                                isSelected={selectedRowKeys.includes(rec.id)}
                                                isOpen={!!openMap[rec.id]}
                                                isChromeOpen={engineOpenMap ? !!engineOpenMap[rec.id]?.chrome : !!openMap[rec.id]}
                                                isFirefoxOpen={engineOpenMap ? !!engineOpenMap[rec.id]?.firefox : false}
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
                                                onSavePassword={accountType === 'auto' ? handleSaveRowPassword : undefined}
                                                onSave2FA={accountType === 'auto' ? handleSaveRow2FA : undefined}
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
                                                firefoxBinding={firefoxBindings?.[String(rec.id)]}
                                                firefoxStatusBinding={firefoxStatusBindings?.[String(rec.id)]}
                                                firefoxInstanceNames={firefoxInstanceNames}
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

                        {hasSelection && (() => {
                            const renderTaskBtn = (type: string, extraClass?: string) => {
                                const cfg = runConfig[type];
                                if (!cfg) return null;
                                const icon = cfg?.icon;
                                const iconEl = icon ? (
                                    icon.type === 'iconify'
                                        ? <Icon icon={icon.name} width={15} height={15} style={icon.color ? { color: icon.color } : undefined} />
                                        : <img src={icon.src} alt={icon.alt} style={{ width: 15, height: 15, objectFit: 'contain', borderRadius: 3 }} />
                                ) : null;
                                return (
                                    <Tooltip key={type} title={cfg?.tooltip}>
                                        <Button
                                            size="small"
                                            className={extraClass}
                                            danger={type === 'muse_disconnect' || type === 'muse_reset'}
                                            disabled={!runFlag}
                                            icon={iconEl}
                                            onClick={() => onRun(type)}
                                        >
                                            {cfg?.shortLabel}
                                        </Button>
                                    </Tooltip>
                                );
                            };
                            const knownTypes = new Set([
                                'muse', 'muse_invite', 'muse_collect', 'muse_connect', 'muse_disconnect', 'muse_privacy', 'muse_reset',
                                'gmail', 'firefox_gmail', 'outlook', 'google_2fa', 'google_pwd',
                                'flow', 'heygen', 'google', 'email', 'dreamina', 'dreamina_G', 'hailuo_G', 'dola_G', 'runninghub_G',
                            ]);
                            const extraTypes = runOrder.filter((t) => !knownTypes.has(t));
                            return (
                            <div className="nv-batch-bar">
                                {/* 第 1 行：选中 · 窗口 · 任务 · 账号工具 · 更多操作 / 删除 */}
                                <div className="nv-batch-row">
                                    <div className="nv-batch-row-left">
                                        <div className="nv-sel-pill">
                                            <span className="nv-sel-count">已选 {selectedRowKeys.length}</span>
                                            <Tooltip title="反选当前页">
                                                <button type="button" className="nv-sel-icon-btn" onClick={handleInvertPage}>
                                                    <Icon icon="mdi:select-inverse" width={14} />
                                                </button>
                                            </Tooltip>
                                            <Tooltip title="取消全选">
                                                <button type="button" className="nv-sel-icon-btn" onClick={() => setSelectedRowKeys([])}>
                                                    <Icon icon="mdi:close" width={14} />
                                                </button>
                                            </Tooltip>
                                        </div>

                                        <div className="nv-batch-grp nv-grp-browser">
                                            <span className="nv-grp-label">窗口</span>
                                            <Tooltip title="打开已选账号的 Chrome 浏览器">
                                                <Button size="small" icon={<Icon icon="mdi:google-chrome" width={14} style={{ color: '#2563eb' }} />} onClick={() => onOpenBrowser(selectedRowKeys)}>开Chrome</Button>
                                            </Tooltip>
                                            <Tooltip title="直接打开已选账号对应的 Firefox 容器（未启动的实例会自动启动）">
                                                <Button size="small" icon={<Icon icon="mdi:firefox" width={14} style={{ color: '#f97316' }} />} onClick={() => onOpenBrowser(selectedRowKeys, 'firefox')}>开Firefox</Button>
                                            </Tooltip>
                                            <Tooltip title="关闭已选账号已打开的浏览器窗口（Chrome 与 Firefox）">
                                                <Button size="small" icon={<Icon icon="mdi:close-circle-outline" width={14} />} onClick={() => onCloseBrowser(selectedRowKeys)}>关窗口</Button>
                                            </Tooltip>
                                        </div>

                                        <div className="nv-batch-grp nv-grp-task">
                                            <span className="nv-grp-label">任务</span>
                                            <Button size="small" danger icon={<Icon icon="mdi:stop-circle-outline" width={14} />} onClick={onStopTasks}>停止</Button>
                                            <Button size="small" icon={<Icon icon="mdi:refresh" width={14} />} onClick={onResetStatus}>重置状态</Button>
                                        </div>

                                        <div className="nv-batch-grp nv-grp-tools">
                                            <span className="nv-grp-label">账号</span>
                                            <Button size="small" icon={<Icon icon="mdi:tag-multiple-outline" width={14} />} onClick={onBatchTag}>批量标签</Button>
                                            <Tooltip title="自由勾选检测项：FB 封号邮件 / 邮箱登录状态 / Muse 额度">
                                                <Button size="small" icon={<Icon icon="mdi:check-decagram-outline" width={14} style={{ color: '#0284c7' }} />} onClick={onCheckFbBan}>账号检测</Button>
                                            </Tooltip>
                                            <Tooltip title="复制已勾选账号的员工编号（每行一个，方便粘贴到表格或 Muse 池）">
                                                <Button size="small" icon={<Icon icon="mdi:badge-account-outline" width={14} />} onClick={() => handleCopySelectedEmployeeNumbers('\n')}>复制工号</Button>
                                            </Tooltip>
                                            {onBatchPassword && (
                                                <Tooltip title="修改软件本地数据库保存的密码、查看/一键回滚老密码备份、核对 2FA 更换记录（要自动登录 Google 改真密码请点下方「改Google密码」）">
                                                    <Button size="small" icon={<Icon icon="mdi:key-change" width={14} />} onClick={onBatchPassword}>本地密码/备份</Button>
                                                </Tooltip>
                                            )}
                                            {onBatchInstallExt && (
                                                <Tooltip title="为已勾选账号批量开启开发者模式并永久安装 Chrome 插件（已装过自动跳过，支持跳过粘贴直接点默认选择）">
                                                    <Button size="small" icon={<Icon icon="mdi:puzzle-plus-outline" width={14} style={{ color: '#7c3aed' }} />} onClick={onBatchInstallExt}>批量装插件</Button>
                                                </Tooltip>
                                            )}
                                        </div>
                                    </div>

                                    <div className="nv-batch-row-right">
                                        <Dropdown menu={{
                                            items: [
                                                ...(onEnableDevMode ? [{ key: 'enableDevMode', label: enablingDevMode ? '正在开启开发者模式…' : '开启扩展开发者模式', icon: <Icon icon="mdi:developer-board" width={14} />, onClick: onEnableDevMode }] : []),
                                                ...(onEnableDevMode ? [{ type: 'divider' as const }] : []),
                                                { key: 'copyEmpNumsComma', label: '复制工号（逗号分隔）', icon: <Icon icon="mdi:badge-account-horizontal-outline" width={14} />, onClick: () => handleCopySelectedEmployeeNumbers(', ') },
                                                { key: 'copyTSV', label: '复制选中邮箱数据', icon: <Icon icon="mdi:content-copy" width={14} />, onClick: onCopySelectedTSV },
                                                { key: 'copyExt', label: '批量复制插件', icon: <Icon icon="mdi:puzzle-outline" width={14} />, onClick: onCopyExtensions },
                                                { key: 'usageHistory', label: '📊 使用历史与统计', onClick: onUsageHistory },
                                                { type: 'divider' as const },
                                                { key: 'export', label: '导出配置', icon: <Icon icon="mdi:export" width={14} />, onClick: onExportConfig },
                                                { key: 'import', label: '导入配置', icon: <Icon icon="mdi:import" width={14} />, onClick: onImportConfig },
                                                { type: 'divider' as const },
                                                { key: 'forgetEmp', label: '忘记 Muse 员工记忆', icon: <Icon icon="mdi:account-remove-outline" width={14} />, danger: true, onClick: handleForgetSelectedEmployees },
                                                { key: 'clearNotes', label: '🗑️ 清空所有备注', danger: true, onClick: onClearAllNotes },
                                            ]
                                        }} trigger={['click']}>
                                            <Button size="small" className="nv-solo-btn" icon={<Icon icon="mdi:dots-horizontal" width={14} />}>更多操作</Button>
                                        </Dropdown>
                                        <Button size="small" danger icon={<Icon icon="mdi:delete-outline" width={14} />} onClick={onDelete}>删除</Button>
                                    </div>
                                </div>

                                <div className="nv-batch-divider-h" />

                                {/* 第 2 行：Muse 全家桶（全部直达 + 内嵌 Muse设置） */}
                                <div className="nv-batch-row">
                                    <div className="nv-batch-row-left">
                                        <div className="nv-batch-grp nv-grp-muse">
                                            <span className="nv-grp-label">Muse</span>
                                            {renderTaskBtn('muse')}
                                            {onOpenOutlookSignup && (
                                                <Tooltip title="打开 Firefox 多容器批量注册向导（支持 Outlook 账密+2FA 自动登录收码注册 Muse 并入库）">
                                                    <Button
                                                        size="small"
                                                        icon={<Icon icon="mdi:firefox" width={15} style={{ color: '#f97316' }} />}
                                                        onClick={onOpenOutlookSignup}
                                                    >
                                                        Firefox注册
                                                    </Button>
                                                </Tooltip>
                                            )}
                                            <span className="nv-grp-vsep" />
                                            {renderTaskBtn('muse_invite')}
                                            {renderTaskBtn('muse_collect')}
                                            {onOpenMuseInvites && (
                                                <Tooltip title="随时查看、复制、导出已收集的 Muse 邀请码及管理待兑现邀请码池">
                                                    <Button
                                                        size="small"
                                                        icon={<Icon icon="mdi:ticket-percent-outline" width={15} style={{ color: '#7c3aed' }} />}
                                                        onClick={onOpenMuseInvites}
                                                    >
                                                        邀请码库
                                                    </Button>
                                                </Tooltip>
                                            )}
                                            <span className="nv-grp-vsep" />
                                            {renderTaskBtn('muse_connect')}
                                            {renderTaskBtn('muse_disconnect')}
                                            <span className="nv-grp-vsep" />
                                            {renderTaskBtn('muse_privacy')}
                                            {renderTaskBtn('muse_reset')}
                                            {museAutoCloseControl && (
                                                <>
                                                    <span className="nv-grp-vsep" />
                                                    {museAutoCloseControl}
                                                </>
                                            )}
                                        </div>
                                    </div>
                                </div>

                                {/* 第 3 行：邮箱/安全（琥珀警示） + AI软件注册（全名直达） */}
                                <div className="nv-batch-row">
                                    <div className="nv-batch-row-left">
                                        <div className="nv-batch-grp nv-grp-sec">
                                            <span className="nv-grp-label">邮箱/安全</span>
                                            {renderTaskBtn('gmail', 'nv-btn-sec-neutral')}
                                            {renderTaskBtn('firefox_gmail', 'nv-btn-sec-neutral')}
                                            {renderTaskBtn('outlook', 'nv-btn-sec-neutral')}
                                            <span className="nv-grp-vsep" />
                                            {renderTaskBtn('google_2fa', 'nv-btn-sec-warn')}
                                            {renderTaskBtn('google_pwd', 'nv-btn-sec-warn')}
                                        </div>

                                        <div className="nv-batch-grp nv-grp-ai">
                                            <span className="nv-grp-label">AI软件</span>
                                            <AiPlatformRunBar
                                                runFlag={runFlag}
                                                selectedEmails={allData
                                                    .filter((item) => selectedRowKeys.includes(item.id))
                                                    .map((item) => item.email)}
                                                onRun={(type) => onRun(type)}
                                                compact
                                            />
                                        </div>
                                    </div>
                                </div>
                            </div>
                            );
                        })()}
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
