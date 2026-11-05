/**
 * 账号插件图标组件
 * 默认显示所有插件图标，支持折叠
 */

import React, { useMemo } from 'react';
import { Tag, Tooltip, Space } from 'antd';
import { AppstoreOutlined, HistoryOutlined } from '@ant-design/icons';

interface ExtensionInfo {
    id: string;
    name: string;
    version: string;
    icon?: string;
    enabled?: boolean;
}

interface AccountExtensionIconsProps {
    extensions: ExtensionInfo[];
    collapsed?: boolean;
    maxShow?: number;
    loading?: boolean;
}

// 要隐藏的系统/安全插件名称
export const HIDDEN_EXTENSIONS = [
    'TrafficLight',
    'Bitdefender Anti-tracker',
    '__MSG_APP_NAME__',  // Chrome 内置
    'Chrome Web Store Payments',
    'Google Docs Offline',
];

// 插件图标组件 - 显示插件图标列表
export function AccountExtensionIcons({
    extensions,
    collapsed = false,
    maxShow,
    loading = false,
}: AccountExtensionIconsProps) {

    const iconBoxHeight = 24;
    const iconSize = 14;
    const iconCellSize = 18;
    const iconWrapperStyle: React.CSSProperties = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: iconBoxHeight,
        width: iconCellSize,
        lineHeight: 0,
    };
    const iconCellStyle: React.CSSProperties = {
        width: iconCellSize,
        height: iconCellSize,
        borderRadius: 4,
        border: '1px solid #d9e2ef',
        backgroundColor: '#f7fbff',
        boxSizing: 'border-box',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
    };

    // 过滤掉系统插件
    const filteredExtensions = (extensions || []).filter(ext =>
        !HIDDEN_EXTENSIONS.some(hidden =>
            ext.name?.includes(hidden) || ext.id?.includes(hidden)
        )
    );

    if (loading) {
        return (
            <Tag style={{ fontSize: 11, padding: '0 4px', margin: 0 }}>
                <AppstoreOutlined spin /> ...
            </Tag>
        );
    }

    if (filteredExtensions.length === 0) {
        return null; // 没有有用的插件就不显示
    }

    if (collapsed) {
        // 折叠模式：只显示数量
        return (
            <Tooltip title={`${filteredExtensions.length} 个插件`}>
                <Tag
                    style={{
                        fontSize: 10,
                        padding: '0 4px',
                        margin: 0,
                        marginLeft: 4,
                        cursor: 'pointer',
                        lineHeight: '16px',
                        height: iconBoxHeight,
                        display: 'inline-flex',
                        alignItems: 'center',
                    }}
                    color="blue"
                >
                    <AppstoreOutlined /> {filteredExtensions.length}
                </Tag>
            </Tooltip>
        );
    }

    // 展开模式：显示图标（默认全显示；传入 maxShow 时按 maxShow 显示）
    const safeMaxShow = Number.isFinite(maxShow as number)
        ? Math.max(0, Math.floor(maxShow as number))
        : filteredExtensions.length;
    const show = filteredExtensions.slice(0, safeMaxShow);
    const rest = Math.max(0, filteredExtensions.length - safeMaxShow);

    return (
        <Space
            size={1}
            style={{
                marginLeft: 4,
                display: 'inline-flex',
                alignItems: 'center',
                height: iconBoxHeight,
                lineHeight: `${iconBoxHeight}px`,
            }}
        >
            {show.map((ext, index) => (
                <Tooltip key={ext.id || index} title={`${ext.name} v${ext.version}`}>
                    <span style={iconWrapperStyle}>
                        <span style={iconCellStyle}>
                            {ext.icon ? (
                                <img
                                    src={ext.icon}
                                    alt={ext.name}
                                    style={{
                                        width: iconSize,
                                        height: iconSize,
                                        borderRadius: 3,
                                        cursor: 'pointer',
                                        objectFit: 'cover',
                                        objectPosition: 'center',
                                        display: 'block',
                                    }}
                                />
                            ) : (
                                <span
                                    style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        width: iconSize,
                                        height: iconSize,
                                        borderRadius: 3,
                                        backgroundColor: '#1890ff',
                                        color: '#fff',
                                        fontSize: 10,
                                        lineHeight: `${iconSize}px`,
                                        cursor: 'pointer',
                                    }}
                                >
                                    {ext.name?.charAt(0)?.toUpperCase() || '?'}
                                </span>
                            )}
                        </span>
                    </span>
                </Tooltip>
            ))}
            {rest > 0 && (
                <Tooltip title={`还有 ${rest} 个插件`}>
                    <span
                        style={{
                            fontSize: 9,
                            color: '#999',
                            marginLeft: 2,
                            height: iconBoxHeight,
                            display: 'inline-flex',
                            alignItems: 'center',
                        }}
                    >
                        +{rest}
                    </span>
                </Tooltip>
            )}
        </Space>
    );
}

// 历史记录入口图标 - 点击触发父组件回调
interface AccountHistoryBadgeProps {
    email: string;
    historyCount: number;
    lastVisitTime?: number;
    loading?: boolean;
    onShowHistory?: (email: string) => void;
}

export function AccountHistoryBadge({
    email,
    historyCount,
    loading = false,
    onShowHistory,
}: AccountHistoryBadgeProps) {
    const historyWrapperStyle: React.CSSProperties = {
        marginLeft: 4,
        marginRight: 6,
        height: 24,
        display: 'inline-flex',
        alignItems: 'center',
        verticalAlign: 'middle',
    };
    const historyIconStyle: React.CSSProperties = {
        width: 18,
        height: 18,
        borderRadius: 4,
        border: '1px solid #d9e2ef',
        backgroundColor: '#f7fbff',
        boxSizing: 'border-box',
        color: '#4f6b95',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
    };

    const triggerOpen = () => {
        onShowHistory?.(email);
    };

    const handleClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        triggerOpen();
    };

    if (loading) {
        return (
            <span style={historyWrapperStyle}>
                <span style={historyIconStyle}>
                    <HistoryOutlined spin />
                </span>
            </span>
        );
    }

    return (
        <Tooltip title={historyCount > 0 ? `查看浏览历史（${historyCount}）` : '查看浏览历史（暂无记录）'}>
            <span
                onClick={handleClick}
                style={{
                    ...historyWrapperStyle,
                    cursor: 'pointer',
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        e.stopPropagation();
                        triggerOpen();
                    }
                }}
            >
                <span
                    style={{
                        ...historyIconStyle,
                        opacity: historyCount > 0 ? 1 : 0.55,
                    }}
                >
                    <HistoryOutlined />
                </span>
            </span>
        </Tooltip>
    );
}

export default AccountExtensionIcons;
