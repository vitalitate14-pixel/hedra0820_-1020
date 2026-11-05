/**
 * 账号详情标签组件
 * 显示账号的插件数量和最近访问记录
 */

import React, { useEffect, useState } from 'react';
import { Tag, Tooltip, Popover, List, Typography, Space, Spin, Badge } from 'antd';
import { AppstoreOutlined, HistoryOutlined, GlobalOutlined } from '@ant-design/icons';
import { IPC } from '@renderer/IPC';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

const { Text, Link } = Typography;

interface AccountDetailTagsProps {
    email: string;
    showExtensions?: boolean;
    showHistory?: boolean;
}

interface ExtensionInfo {
    id: string;
    name: string;
    version: string;
    icon?: string;
}

interface HistoryEntry {
    url: string;
    title: string;
    lastVisitTime: string;
    lastVisitTimestamp: number;
}

// 缓存数据避免重复请求
const extensionCache: Record<string, { data: ExtensionInfo[]; time: number }> = {};
const historyCache: Record<string, { data: HistoryEntry[]; time: number }> = {};
const CACHE_TTL = 60000; // 1分钟缓存

export default function AccountDetailTags({
    email,
    showExtensions = true,
    showHistory = true,
}: AccountDetailTagsProps) {
    const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
    const [history, setHistory] = useState<HistoryEntry[]>([]);
    const [loadingExt, setLoadingExt] = useState(false);
    const [loadingHist, setLoadingHist] = useState(false);
    const [extLoaded, setExtLoaded] = useState(false);
    const [histLoaded, setHistLoaded] = useState(false);

    // 加载插件信息
    const loadExtensions = async () => {
        if (!email) return;

        // 检查缓存
        const cached = extensionCache[email];
        if (cached && Date.now() - cached.time < CACHE_TTL) {
            setExtensions(cached.data);
            setExtLoaded(true);
            return;
        }

        setLoadingExt(true);
        try {
            const result = await IPC.send('getProfileExtensions', email);
            const data = result || [];
            extensionCache[email] = { data, time: Date.now() };
            setExtensions(data);
            setExtLoaded(true);
        } catch (e) {
            console.error('Failed to load extensions:', e);
        } finally {
            setLoadingExt(false);
        }
    };

    // 加载历史记录
    const loadHistory = async () => {
        if (!email) return;

        // 检查缓存
        const cached = historyCache[email];
        if (cached && Date.now() - cached.time < CACHE_TTL) {
            setHistory(cached.data);
            setHistLoaded(true);
            return;
        }

        setLoadingHist(true);
        try {
            const result = await IPC.send('getBrowserHistory', { email, limit: 5 });
            const data = result || [];
            historyCache[email] = { data, time: Date.now() };
            setHistory(data);
            setHistLoaded(true);
        } catch (e) {
            console.error('Failed to load history:', e);
        } finally {
            setLoadingHist(false);
        }
    };

    // 插件列表弹窗内容
    const ExtensionPopoverContent = () => (
        <div style={{ width: 250, maxHeight: 200, overflow: 'auto' }}>
            {loadingExt ? (
                <div style={{ textAlign: 'center', padding: 16 }}><Spin size="small" /></div>
            ) : extensions.length === 0 ? (
                <Text type="secondary">暂无安装插件</Text>
            ) : (
                <List
                    size="small"
                    dataSource={extensions}
                    renderItem={(ext) => (
                        <List.Item style={{ padding: '4px 0' }}>
                            <Space>
                                {ext.icon ? (
                                    <img src={ext.icon} alt="" style={{ width: 16, height: 16 }} />
                                ) : (
                                    <AppstoreOutlined style={{ fontSize: 16 }} />
                                )}
                                <div>
                                    <Text ellipsis style={{ maxWidth: 180, display: 'block' }}>
                                        {ext.name}
                                    </Text>
                                    <Text type="secondary" style={{ fontSize: 11 }}>
                                        v{ext.version}
                                    </Text>
                                </div>
                            </Space>
                        </List.Item>
                    )}
                />
            )}
        </div>
    );

    // 历史记录弹窗内容
    const HistoryPopoverContent = () => (
        <div style={{ width: 300, maxHeight: 200, overflow: 'auto' }}>
            {loadingHist ? (
                <div style={{ textAlign: 'center', padding: 16 }}><Spin size="small" /></div>
            ) : history.length === 0 ? (
                <Text type="secondary">暂无浏览记录</Text>
            ) : (
                <List
                    size="small"
                    dataSource={history}
                    renderItem={(item) => (
                        <List.Item style={{ padding: '4px 0' }}>
                            <div style={{ width: '100%' }}>
                                <Tooltip title={item.url}>
                                    <Link
                                        href={item.url}
                                        target="_blank"
                                        ellipsis
                                        style={{ display: 'block', maxWidth: 260, color: 'inherit', fontSize: 12 }}
                                    >
                                        {item.title || '(无标题)'}
                                    </Link>
                                </Tooltip>
                                <Text type="secondary" style={{ fontSize: 11 }}>
                                    {dayjs(item.lastVisitTimestamp).fromNow()}
                                </Text>
                            </div>
                        </List.Item>
                    )}
                />
            )}
        </div>
    );

    return (
        <Space size={4} style={{ marginLeft: 8 }}>
            {showExtensions && (
                <Popover
                    content={<ExtensionPopoverContent />}
                    title="已安装插件"
                    trigger="hover"
                    placement="bottom"
                    onOpenChange={(visible) => {
                        if (visible && !extLoaded) loadExtensions();
                    }}
                >
                    <Tag
                        style={{
                            cursor: 'pointer',
                            fontSize: 11,
                            padding: '0 4px',
                            margin: 0,
                            lineHeight: '18px',
                        }}
                        icon={<AppstoreOutlined />}
                        color={extLoaded && extensions.length > 0 ? 'blue' : 'default'}
                    >
                        {extLoaded ? extensions.length : '?'}
                    </Tag>
                </Popover>
            )}

            {showHistory && (
                <Popover
                    content={<HistoryPopoverContent />}
                    title="最近浏览"
                    trigger="hover"
                    placement="bottom"
                    onOpenChange={(visible) => {
                        if (visible && !histLoaded) loadHistory();
                    }}
                >
                    <Tag
                        style={{
                            cursor: 'pointer',
                            fontSize: 11,
                            padding: '0 4px',
                            margin: 0,
                            lineHeight: '18px',
                        }}
                        icon={<GlobalOutlined />}
                        color={histLoaded && history.length > 0 ? 'green' : 'default'}
                    >
                        {histLoaded ? history.length : '?'}
                    </Tag>
                </Popover>
            )}
        </Space>
    );
}
