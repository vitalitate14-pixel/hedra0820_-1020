import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Button, Tag, Input, Tooltip, Dropdown, Divider, Popover, message, Spin, Segmented } from 'antd';
import { IPC } from '@renderer/IPC';
import { Icon } from '@iconify/react';
import totp from 'totp-generator';
import { getAccountStatusLabel, getAccountStatusTooltip } from '../utils/statusDisplay';
import { BadgeStrip, BadgeSelector, BadgePresetManager, BadgePanel, useBadgePresets, processFiles, type ThumbnailItem } from '../components/AccountBadges';
import RichNoteEditor from '../components/RichNoteEditor';
import ColorableTag from '../components/ColorableTag';
import { AccountExtensionIcons, AccountHistoryBadge } from '../components/AccountExtensionIcons';
import { stripOrdTags } from '@renderer/utils/tags';
import { buildGroupedRunMenuItems } from '../components/AiPlatformRunBar';

const statusColors: Record<string, string> = {
    waiting: '#f59e0b', running: '#3b82f6', waiting_for_action: '#f97316', error: '#ef4444', success: '#22c55e',
};

interface AccountDetailPanelProps {
    account: any | null;
    meta: { tags: string[]; note: string; badges?: string[]; thumbnails?: ThumbnailItem[] } | null;
    isOpen: boolean;
    onCopy: (text: string, label: string) => void;
    onSaveNote: (id: React.Key, note: string) => void;
    onEditTags?: (id: React.Key) => void;
    onOpenBrowser: (id: React.Key) => void;
    onCloseBrowser: (id: React.Key) => void;
    onRun: (id: React.Key, type: string) => void;
    runConfig: Record<string, { shortLabel: string; tooltip: string; icon: any }>;
    runOrder: string[];
    runFlag: boolean;
    onSaveBadges?: (id: React.Key, badges: string[]) => void;
    onSaveThumbnails?: (id: React.Key, thumbnails: ThumbnailItem[]) => void;
    tagColors?: Record<string, string>;
    onSetColorTag?: (tagName: string) => void;
    extensions?: any[];
    extensionsCollapsed?: boolean;
    extensionLoading?: boolean;
    historyCount?: number;
    historyLastVisit?: number;
    historyLoading?: boolean;
    onShowHistory?: (email: string) => void;
}

export default function AccountDetailPanel({
    account, meta, isOpen, onCopy, onSaveNote,
    onEditTags, onOpenBrowser, onCloseBrowser, onRun, runConfig, runOrder, runFlag,
    onSaveBadges, onSaveThumbnails,
    tagColors, onSetColorTag,
    extensions = [], extensionsCollapsed = false, extensionLoading = false,
    historyCount = 0, historyLastVisit, historyLoading = false, onShowHistory,
}: AccountDetailPanelProps) {
    const [noteValue, setNoteValue] = useState('');
    const [totpCode, setTotpCode] = useState('');
    const [totpCountdown, setTotpCountdown] = useState(30);
    const { presets: badgePresets, setPresets: setBadgePresets, resetPresets: resetBadgePresets, presetsMap: badgePresetsMap, addPreset: addBadgePreset } = useBadgePresets();
    const [badgeManagerOpen, setBadgeManagerOpen] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [recentHistory, setRecentHistory] = useState<any[]>([]);
    const [historyDays, setHistoryDays] = useState<number>(2);
    const [loadingHistory, setLoadingHistory] = useState(false);

    const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files;
        if (!files?.length) return;
        const newThumbs = await processFiles(files);
        if (newThumbs.length && onSaveThumbnails && account?.id) {
            onSaveThumbnails(account.id, [...(meta?.thumbnails || []), ...newThumbs]);
            message.success(`已添加 ${newThumbs.length} 张图片`);
        }
        if (fileInputRef.current) fileInputRef.current.value = '';
    }, [account?.id, meta?.thumbnails, onSaveThumbnails]);

    const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
        const clipData = e.clipboardData;
        if (!clipData) return;
        const items = Array.from(clipData.items);
        const imageItems = items.filter(item => item.type.startsWith('image/'));
        if (!imageItems.length) return;

        e.preventDefault();
        const files = imageItems.map(item => item.getAsFile()).filter(Boolean) as File[];
        if (!files.length) return;

        const newThumbs = await processFiles(files);
        if (newThumbs.length && onSaveThumbnails && account?.id) {
            onSaveThumbnails(account.id, [...(meta?.thumbnails || []), ...newThumbs]);
            message.success(`已添加 ${newThumbs.length} 张图片`);
        }
    }, [account?.id, meta?.thumbnails, onSaveThumbnails]);

    useEffect(() => { setNoteValue(meta?.note || ''); }, [account?.id, meta?.note]);

    useEffect(() => {
        if (!account?.email) {
            setRecentHistory([]);
            return;
        }
        let active = true;
        const fetchRecent = async () => {
            setLoadingHistory(true);
            try {
                const startDate = new Date(Date.now() - historyDays * 24 * 3600 * 1000).toISOString();
                const res = await IPC.send('getBrowserHistory', {
                    email: account.email,
                    startDate,
                    limit: 50,
                });
                if (active) {
                    setRecentHistory(res || []);
                }
            } catch (e) {
                console.error('[AccountDetailPanel] Failed to fetch recent history:', e);
                if (active) {
                    setRecentHistory([]);
                }
            } finally {
                if (active) {
                    setLoadingHistory(false);
                }
            }
        };
        fetchRecent();
        return () => {
            active = false;
        };
    }, [account?.email, historyDays]);

    useEffect(() => {
        if (!account?.twoFactorCode) { setTotpCode(''); return; }
        const update = () => {
            try {
                setTotpCode(totp((account.twoFactorCode || '').replaceAll(' ', '')));
                setTotpCountdown(30 - (Math.floor(Date.now() / 1000) % 30));
            } catch { setTotpCode('---'); }
        };
        update();
        const iv = setInterval(update, 1000);
        return () => clearInterval(iv);
    }, [account?.twoFactorCode]);

    if (!account) {
        return (
            <div className="nv-panel nv-panel--empty">
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, textAlign: 'center' }}>
                    <div style={{ width: 72, height: 72, borderRadius: '50%', background: 'rgba(59, 130, 246, 0.06)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Icon icon="mdi:account-details-outline" width={36} style={{ color: '#94a3b8' }} />
                    </div>
                    <div>
                        <p style={{ fontSize: 15, fontWeight: 500, color: '#64748b', margin: '0 0 4px' }}>选择一个账号查看详情</p>
                        <p style={{ fontSize: 12, color: '#94a3b8', margin: 0 }}>在左侧列表中点击任意账号即可查看和编辑</p>
                    </div>
                </div>
            </div>
        );
    }

    const tags = stripOrdTags(meta?.tags || []);
    const status = account.status || 'waiting';
    const statusLabel = getAccountStatusLabel(status, account.lastVerifiedTimestamp, account.logs);
    const statusTooltip = getAccountStatusTooltip(status, account.lastVerifiedTimestamp, account.logs);

    return (
        <div className="nv-panel" onPaste={handlePaste} tabIndex={-1} style={{ outline: 'none' }}>
            <div className="nv-panel-header" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <div className="nv-panel-email" title={account.email} style={{ marginRight: 'auto', marginBottom: 0 }}>{account.email}</div>
                    
                    {/* Inline Thumbnail List with Delete / Add */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        {meta?.thumbnails && meta.thumbnails.map(t => (
                            <Tooltip
                                key={t.id}
                                placement="bottom"
                                title={
                                    <div style={{ padding: '2px', textAlign: 'center' }}>
                                        <img src={t.data} style={{ maxWidth: 180, maxHeight: 180, borderRadius: 4, display: 'block' }} alt="" />
                                        {t.label && <div style={{ marginTop: 4, fontSize: 11, color: 'rgba(255,255,255,0.85)' }}>{t.label}</div>}
                                    </div>
                                }
                            >
                                <div className="nv-panel-thumb-wrapper" style={{ position: 'relative', width: 36, height: 36, borderRadius: 6 }}>
                                    <img src={t.data} style={{ width: '100%', height: '100%', borderRadius: 6, objectFit: 'cover', border: '1px solid rgba(0,0,0,0.08)', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }} alt="" />
                                    <button 
                                        className="nv-panel-thumb-delete-btn"
                                        style={{
                                            position: 'absolute',
                                            top: -4,
                                            right: -4,
                                            width: 14,
                                            height: 14,
                                            borderRadius: '50%',
                                            background: 'rgba(0,0,0,0.6)',
                                            color: '#fff',
                                            border: 'none',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            cursor: 'pointer',
                                            padding: 0,
                                            fontSize: 9,
                                            zIndex: 2,
                                            transition: 'background 0.2s',
                                        }}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            if (onSaveThumbnails) {
                                                onSaveThumbnails(account.id, (meta.thumbnails || []).filter(item => item.id !== t.id));
                                            }
                                        }}
                                        onMouseEnter={(e) => e.currentTarget.style.backgroundColor = '#ef4444'}
                                        onMouseLeave={(e) => e.currentTarget.style.backgroundColor = 'rgba(0,0,0,0.6)'}
                                    >
                                        <Icon icon="mdi:close" width={10} />
                                    </button>
                                </div>
                            </Tooltip>
                        ))}
                        
                        <Tooltip title="添加缩略图 (支持 Ctrl+V 粘贴)">
                            <button
                                style={{
                                    width: 36,
                                    height: 36,
                                    borderRadius: 6,
                                    border: '1px dashed #cbd5e1',
                                    background: 'transparent',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    color: '#64748b',
                                    cursor: 'pointer',
                                    transition: 'all 0.2s',
                                    padding: 0,
                                }}
                                onClick={() => fileInputRef.current?.click()}
                                onMouseEnter={(e) => {
                                    e.currentTarget.style.borderColor = '#3b82f6';
                                    e.currentTarget.style.color = '#3b82f6';
                                }}
                                onMouseLeave={(e) => {
                                    e.currentTarget.style.borderColor = '#cbd5e1';
                                    e.currentTarget.style.color = '#64748b';
                                }}
                            >
                                <Icon icon="mdi:plus" width={18} />
                            </button>
                        </Tooltip>
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/*"
                            multiple
                            style={{ display: 'none' }}
                            onChange={handleFileChange}
                        />
                    </div>
                </div>
                
                <div className="nv-panel-status-row">
                    <span className="nv-panel-status-dot" style={{ backgroundColor: statusColors[status] }} />
                    <Tooltip title={statusTooltip}>
                        <span className="nv-panel-status-text">{statusLabel}</span>
                    </Tooltip>
                    {isOpen && (
                        <Tag color="blue" style={{ marginLeft: 8, fontSize: 11 }}>
                            <Icon icon="mdi:open-in-new" width={12} style={{ marginRight: 2 }} />浏览器已打开
                        </Tag>
                    )}
                </div>
            </div>

            <Divider style={{ margin: '12px 0' }} />

            <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
                <div className="nv-panel-field" style={{ flex: '1 1 auto', minWidth: 120, marginBottom: 0 }}>
                    <div className="nv-panel-field-label">密码</div>
                    <div className="nv-panel-field-value">
                        <span className="nv-panel-field-masked">••••••••</span>
                        <Tooltip title="复制密码">
                            <Button type="text" size="small" icon={<Icon icon="mdi:content-copy" width={14} />}
                                onClick={() => onCopy(account.password || '', '密码')} />
                        </Tooltip>
                    </div>
                </div>

                {account.twoFactorCode && (
                    <div className="nv-panel-field" style={{ flex: '1 1 auto', minWidth: 140, marginBottom: 0 }}>
                        <div className="nv-panel-field-label">2FA 验证码</div>
                        <div className="nv-panel-field-value" style={{ gap: 8 }}>
                            <span className="nv-panel-2fa-code" style={{ fontSize: 20, letterSpacing: '2px' }}>{totpCode}</span>
                            <div className="nv-panel-2fa-countdown" style={{ display: 'flex', alignItems: 'center' }}>
                                <svg width="24" height="24" viewBox="0 0 28 28">
                                    <circle cx="14" cy="14" r="12" fill="none" stroke="#e2e8f0" strokeWidth="2" />
                                    <circle cx="14" cy="14" r="12" fill="none"
                                        stroke={totpCountdown <= 5 ? '#ef4444' : '#3b82f6'} strokeWidth="2"
                                        strokeDasharray={`${(totpCountdown / 30) * 75.4} 75.4`} strokeLinecap="round"
                                        transform="rotate(-90 14 14)" style={{ transition: 'stroke-dasharray 0.3s' }} />
                                    <text x="14" y="18" textAnchor="middle" fontSize="10" fill="currentColor">{totpCountdown}</text>
                                </svg>
                            </div>
                            <Tooltip title="复制验证码">
                                <Button type="text" size="small" icon={<Icon icon="mdi:content-copy" width={14} />}
                                    onClick={() => onCopy(totpCode, '验证码')} />
                            </Tooltip>
                        </div>
                    </div>
                )}
            </div>

            <div className="nv-panel-field">
                <div className="nv-panel-field-label">已装插件与历史记录</div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'rgba(0,0,0,0.02)', padding: '4px 8px', borderRadius: 6, border: '1px solid rgba(0,0,0,0.04)', minHeight: 32 }}>
                    <AccountExtensionIcons
                        extensions={extensions}
                        collapsed={extensionsCollapsed}
                        loading={extensionLoading}
                    />
                    <div style={{ borderLeft: '1px solid rgba(0,0,0,0.08)', height: 16, margin: '0 4px' }} />
                    <AccountHistoryBadge
                        email={account.email}
                        historyCount={historyCount}
                        lastVisitTime={historyLastVisit}
                        loading={historyLoading}
                        onShowHistory={onShowHistory}
                    />
                </div>
            </div>

            <div className="nv-panel-field" style={{ marginTop: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    <div className="nv-panel-field-label" style={{ marginBottom: 0 }}>最近浏览历史</div>
                    <Segmented
                        size="small"
                        options={[
                            { label: '最近1天', value: 1 },
                            { label: '最近2天', value: 2 },
                        ]}
                        value={historyDays}
                        onChange={(val) => setHistoryDays(val as number)}
                        style={{ fontSize: 11 }}
                    />
                </div>
                <div style={{
                    background: 'rgba(0,0,0,0.01)',
                    border: '1px solid rgba(0,0,0,0.04)',
                    borderRadius: 8,
                    padding: '8px 12px',
                    maxHeight: 180,
                    overflowY: 'auto',
                    minHeight: 50,
                }}>
                    {loadingHistory ? (
                        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 40 }}>
                            <Spin size="small" />
                            <span style={{ fontSize: 11, color: '#94a3b8', marginLeft: 8 }}>加载中...</span>
                        </div>
                    ) : recentHistory.length === 0 ? (
                        <div style={{ textAlign: 'center', color: '#94a3b8', fontSize: 11, padding: '12px 0' }}>
                            暂无最近浏览历史
                        </div>
                    ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {recentHistory.map((item) => {
                                const visitTime = new Date(item.lastVisitTimestamp || new Date(item.lastVisitTime).getTime());
                                const formattedTime = visitTime.toLocaleString('zh-CN', {
                                    month: 'numeric',
                                    day: 'numeric',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                });
                                return (
                                    <div key={item.id} style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 2,
                                        paddingBottom: 4,
                                        borderBottom: '1px solid rgba(0,0,0,0.03)',
                                    }}>
                                        <div style={{
                                            fontSize: 11,
                                            fontWeight: 500,
                                            color: '#334155',
                                            textOverflow: 'ellipsis',
                                            overflow: 'hidden',
                                            whiteSpace: 'nowrap',
                                        }} title={item.title || item.url}>
                                            {item.title || '(无标题)'}
                                        </div>
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                                            <a
                                                href={item.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                style={{
                                                    fontSize: 10,
                                                    color: '#3b82f6',
                                                    textOverflow: 'ellipsis',
                                                    overflow: 'hidden',
                                                    whiteSpace: 'nowrap',
                                                    flex: 1,
                                                }}
                                                title={item.url}
                                            >
                                                {item.url}
                                            </a>
                                            <span style={{ fontSize: 10, color: '#94a3b8', flexShrink: 0 }}>
                                                {formattedTime}
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            <div className="nv-panel-field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <div className="nv-panel-field-label" style={{ marginBottom: 0 }}>标签</div>
                        <span style={{ fontSize: 10, color: '#94a3b8' }}>（右键点击标签自定义颜色）</span>
                    </div>
                    {onEditTags && (
                        <Button
                            type="link"
                            size="small"
                            style={{ padding: 0, height: 20 }}
                            icon={<Icon icon="mdi:tag-edit-outline" width={14} />}
                            onClick={() => onEditTags(account.id)}
                        >
                            编辑
                        </Button>
                    )}
                </div>
                <div className="nv-panel-tags">
                    {tags.length > 0 ? tags.map(t => (
                        <ColorableTag
                            key={t}
                            tagName={t}
                            color={tagColors?.[t]}
                            onOpenColorModal={onSetColorTag}
                        />
                    )) : <span className="nv-panel-empty-val">无标签</span>}
                </div>
            </div>

            <div className="nv-panel-field">
                <div className="nv-panel-field-label">备注</div>
                <RichNoteEditor
                    value={noteValue}
                    onChange={setNoteValue}
                    onBlur={() => onSaveNote(account.id, noteValue)}
                    placeholder="添加备注..."
                    onSetThumbnail={(base64Data) => {
                        const id = 'th_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                        const newThumb = { id, data: base64Data };
                        if (onSaveThumbnails && account?.id) {
                            onSaveThumbnails(account.id, [...(meta?.thumbnails || []), newThumb]);
                        }
                    }}
                />
            </div>

            <div className="nv-panel-field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
                    <div className="nv-panel-field-label">用途标识</div>
                </div>
                <BadgeSelector
                    selectedBadges={meta?.badges || []}
                    thumbnails={meta?.thumbnails || []}
                    presets={badgePresets}
                    presetsMap={badgePresetsMap}
                    onToggleBadge={(badgeId) => {
                        if (!onSaveBadges) return;
                        const current = meta?.badges || [];
                        const next = current.includes(badgeId)
                            ? current.filter(b => b !== badgeId)
                            : [...current, badgeId];
                        onSaveBadges(account.id, next);
                    }}
                    onAddThumbnails={(items) => {
                        if (!onSaveThumbnails) return;
                        onSaveThumbnails(account.id, [...(meta?.thumbnails || []), ...items]);
                    }}
                    onRemoveThumbnail={(thumbId) => {
                        if (!onSaveThumbnails) return;
                        onSaveThumbnails(account.id, (meta?.thumbnails || []).filter(t => t.id !== thumbId));
                    }}
                    onManagePresets={() => { setBadgeManagerOpen(true); }}
                    onQuickAddPreset={addBadgePreset}
                    inline={true}
                />
            </div>

            <BadgePresetManager
                open={badgeManagerOpen}
                presets={badgePresets}
                onSave={setBadgePresets}
                onReset={resetBadgePresets}
                onClose={() => setBadgeManagerOpen(false)}
            />

            {account.lastVerifiedTimestamp > 0 && (
                <div className="nv-panel-field">
                    <div className="nv-panel-field-label">最近验证</div>
                    <div className="nv-panel-field-value">
                        <Icon icon="mdi:clock-outline" width={14} style={{ marginRight: 4, color: '#94a3b8' }} />
                        <span>{new Date(account.lastVerifiedTimestamp).toLocaleString('zh-CN')}</span>
                    </div>
                </div>
            )}

            <Divider style={{ margin: '12px 0' }} />

            <div className="nv-panel-actions">
                <Button type="primary" icon={<Icon icon="mdi:open-in-new" width={16} />}
                    onClick={() => onOpenBrowser(account.id)} block>打开浏览器</Button>
                <Button icon={<Icon icon="mdi:note-text-outline" width={16} />}
                    onClick={() => IPC.send('toggleNoteWidget', { email: account.email, systemDir: account.directory })} block>置顶备注</Button>
                <Button icon={<Icon icon="mdi:close-circle-outline" width={16} />}
                    onClick={() => onCloseBrowser(account.id)} block>关闭浏览器</Button>
                <Dropdown
                    menu={{
                        items: buildGroupedRunMenuItems({
                            email: account.email,
                            runConfig,
                            runFlag,
                            onRun: (type) => onRun(account.id, type),
                        }),
                    }}
                >
                    <Button type="primary" ghost icon={<Icon icon="mdi:play-circle-outline" width={16} />} block>
                        运行任务 <Icon icon="mdi:chevron-down" width={14} />
                    </Button>
                </Dropdown>
            </div>
        </div>
    );
}
