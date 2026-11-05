/**
 * 使用历史记录面板
 * 显示账号使用历史、浏览器历史记录、统计信息
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
    Modal, Tabs, Table, Input, DatePicker, Space, Button, Tag, Statistic,
    Row, Col, Card, List, Typography, Spin, Empty, message, Tooltip, Select
} from 'antd';
import {
    HistoryOutlined, ClockCircleOutlined, GlobalOutlined, BarChartOutlined,
    SearchOutlined, ReloadOutlined, LinkOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import 'dayjs/locale/zh-cn';
import { IPC } from '../../IPC';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

const { RangePicker } = DatePicker;
const { Text, Link } = Typography;

interface UsageHistoryPanelProps {
    visible: boolean;
    onClose: () => void;
    accounts?: { id: number; email: string }[];
    defaultEmail?: string;
}

interface UsageRecord {
    id: string;
    accountId: number;
    email: string;
    action: string;
    timestamp: number;
    group: string;
    duration?: number;
    loginType?: string;
    error?: string;
}

interface HistoryEntry {
    id: number;
    url: string;
    title: string;
    visitCount: number;
    lastVisitTime: string;
    lastVisitTimestamp: number;
}

interface UsageStats {
    totalOpens: number;
    totalDuration: number;
    lastOpenTime: number | null;
    lastCloseTime: number | null;
    opensByGroup: Record<string, number>;
    opensByDay: { date: string; count: number }[];
}

interface TodayStats {
    totalOpens: number;
    uniqueAccounts: number;
    totalDuration: number;
}

export default function UsageHistoryPanel({
    visible,
    onClose,
    accounts = [],
    defaultEmail
}: UsageHistoryPanelProps) {
    const [activeTab, setActiveTab] = useState('usage');
    const [loading, setLoading] = useState(false);

    // 使用记录状态
    const [usageRecords, setUsageRecords] = useState<UsageRecord[]>([]);
    const [usageStats, setUsageStats] = useState<UsageStats | null>(null);
    const [todayStats, setTodayStats] = useState<TodayStats | null>(null);

    // 浏览器历史状态
    const [selectedEmail, setSelectedEmail] = useState<string>('');
    const [browserHistory, setBrowserHistory] = useState<HistoryEntry[]>([]);
    const [historyStats, setHistoryStats] = useState<any>(null);
    const [searchTerm, setSearchTerm] = useState('');
    const [dateRange, setDateRange] = useState<[dayjs.Dayjs | null, dayjs.Dayjs | null]>([null, null]);

    // 初始化
    useEffect(() => {
        if (visible) {
            if (defaultEmail) {
                setSelectedEmail(defaultEmail);
            } else if (accounts.length > 0) {
                setSelectedEmail(accounts[0].email);
            }
            loadData();
        }
    }, [visible, defaultEmail]);

    // 加载数据
    const loadData = useCallback(async () => {
        setLoading(true);
        try {
            // 加载使用记录
            const records = await IPC.send('getUsageRecords', { limit: 100 });
            setUsageRecords(records || []);

            // 加载今日统计
            const today = await IPC.send('getTodayUsageStats');
            setTodayStats(today);

            // 加载总体统计
            const stats = await IPC.send('getUsageStats', {});
            setUsageStats(stats);
        } catch (e) {
            console.error('Failed to load usage data:', e);
        } finally {
            setLoading(false);
        }
    }, []);

    // 加载浏览器历史
    const loadBrowserHistory = useCallback(async () => {
        if (!selectedEmail) return;

        setLoading(true);
        try {
            const params: any = {
                email: selectedEmail,
                limit: 100,
            };

            if (searchTerm) {
                params.search = searchTerm;
            }

            if (dateRange[0]) {
                params.startDate = dateRange[0].format('YYYY-MM-DD');
            }
            if (dateRange[1]) {
                params.endDate = dateRange[1].format('YYYY-MM-DD');
            }

            const history = await IPC.send('getBrowserHistory', params);
            setBrowserHistory(history || []);

            // 加载历史统计
            const stats = await IPC.send('getBrowserHistoryStats', selectedEmail);
            setHistoryStats(stats);
        } catch (e) {
            console.error('Failed to load browser history:', e);
            message.error('加载浏览器历史失败');
        } finally {
            setLoading(false);
        }
    }, [selectedEmail, searchTerm, dateRange]);

    // 切换标签页时加载对应数据
    useEffect(() => {
        if (visible && activeTab === 'browser' && selectedEmail) {
            loadBrowserHistory();
        }
    }, [activeTab, selectedEmail, visible]);

    // 格式化时长
    const formatDuration = (ms: number) => {
        if (!ms) return '-';
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);

        if (hours > 0) {
            return `${hours}小时${minutes % 60}分钟`;
        }
        if (minutes > 0) {
            return `${minutes}分钟`;
        }
        return `${seconds}秒`;
    };

    // 操作类型标签
    const actionLabels: Record<string, { text: string; color: string }> = {
        'open': { text: '打开', color: 'green' },
        'close': { text: '关闭', color: 'red' },
        'login_start': { text: '开始登录', color: 'blue' },
        'login_success': { text: '登录成功', color: 'green' },
        'login_fail': { text: '登录失败', color: 'red' },
        'error': { text: '错误', color: 'red' },
    };

    // 使用记录列表
    const usageColumns = [
        {
            title: '时间',
            dataIndex: 'timestamp',
            key: 'timestamp',
            width: 160,
            render: (ts: number) => (
                <Tooltip title={dayjs(ts).format('YYYY-MM-DD HH:mm:ss')}>
                    <span>{dayjs(ts).fromNow()}</span>
                </Tooltip>
            ),
        },
        {
            title: '账号',
            dataIndex: 'email',
            key: 'email',
            ellipsis: true,
        },
        {
            title: '操作',
            dataIndex: 'action',
            key: 'action',
            width: 100,
            render: (action: string) => {
                const config = actionLabels[action] || { text: action, color: 'default' };
                return <Tag color={config.color}>{config.text}</Tag>;
            },
        },
        {
            title: '分组',
            dataIndex: 'group',
            key: 'group',
            width: 100,
        },
        {
            title: '时长',
            dataIndex: 'duration',
            key: 'duration',
            width: 100,
            render: (duration: number) => formatDuration(duration),
        },
    ];

    // 浏览器历史列表
    const historyColumns = [
        {
            title: '访问时间',
            dataIndex: 'lastVisitTimestamp',
            key: 'lastVisitTimestamp',
            width: 160,
            render: (ts: number) => (
                <Tooltip title={dayjs(ts).format('YYYY-MM-DD HH:mm:ss')}>
                    <span>{dayjs(ts).fromNow()}</span>
                </Tooltip>
            ),
        },
        {
            title: '标题',
            dataIndex: 'title',
            key: 'title',
            ellipsis: true,
            render: (title: string, record: HistoryEntry) => (
                <Tooltip title={record.url}>
                    <Link href={record.url} target="_blank" style={{ color: 'inherit' }}>
                        {title || '(无标题)'}
                    </Link>
                </Tooltip>
            ),
        },
        {
            title: '访问次数',
            dataIndex: 'visitCount',
            key: 'visitCount',
            width: 80,
            align: 'center' as const,
        },
    ];

    // 统计卡片
    const StatCards = () => (
        <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col span={6}>
                <Card size="small">
                    <Statistic
                        title="今日打开次数"
                        value={todayStats?.totalOpens || 0}
                        prefix={<ClockCircleOutlined />}
                    />
                </Card>
            </Col>
            <Col span={6}>
                <Card size="small">
                    <Statistic
                        title="今日使用账号"
                        value={todayStats?.uniqueAccounts || 0}
                        suffix="个"
                    />
                </Card>
            </Col>
            <Col span={6}>
                <Card size="small">
                    <Statistic
                        title="总打开次数"
                        value={usageStats?.totalOpens || 0}
                    />
                </Card>
            </Col>
            <Col span={6}>
                <Card size="small">
                    <Statistic
                        title="总使用时长"
                        value={formatDuration(usageStats?.totalDuration || 0)}
                    />
                </Card>
            </Col>
        </Row>
    );

    // 浏览器历史统计
    const BrowserStatsCards = () => {
        if (!historyStats) return null;

        return (
            <Row gutter={16} style={{ marginBottom: 16 }}>
                <Col span={6}>
                    <Card size="small">
                        <Statistic
                            title="总访问网站"
                            value={historyStats.totalUrls || 0}
                            prefix={<GlobalOutlined />}
                        />
                    </Card>
                </Col>
                <Col span={6}>
                    <Card size="small">
                        <Statistic
                            title="总访问次数"
                            value={historyStats.totalVisits || 0}
                        />
                    </Card>
                </Col>
                <Col span={6}>
                    <Card size="small">
                        <Statistic
                            title="最近24小时"
                            value={historyStats.recentHours24 || 0}
                            suffix="次"
                        />
                    </Card>
                </Col>
                <Col span={6}>
                    <Card size="small" title="常访问域名" bodyStyle={{ padding: '8px 12px' }}>
                        <div style={{ fontSize: 12, maxHeight: 60, overflow: 'auto' }}>
                            {historyStats.topDomains?.slice(0, 3).map((d: any, i: number) => (
                                <div key={i}>
                                    <Text ellipsis style={{ maxWidth: 120 }}>{d.domain}</Text>
                                    <Text type="secondary"> ({d.count})</Text>
                                </div>
                            ))}
                        </div>
                    </Card>
                </Col>
            </Row>
        );
    };

    const tabItems = [
        {
            key: 'usage',
            label: (
                <span>
                    <HistoryOutlined />
                    使用记录
                </span>
            ),
            children: (
                <div>
                    <StatCards />
                    <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'flex-end' }}>
                        <Button
                            icon={<ReloadOutlined />}
                            onClick={loadData}
                            loading={loading}
                        >
                            刷新
                        </Button>
                    </div>
                    <Table
                        dataSource={usageRecords}
                        columns={usageColumns}
                        rowKey="id"
                        size="small"
                        loading={loading}
                        pagination={{ pageSize: 20, showSizeChanger: true }}
                        locale={{ emptyText: <Empty description="暂无使用记录" /> }}
                    />
                </div>
            ),
        },
        {
            key: 'browser',
            label: (
                <span>
                    <GlobalOutlined />
                    浏览器历史
                </span>
            ),
            children: (
                <div>
                    <Space style={{ marginBottom: 16, width: '100%', flexWrap: 'wrap' }}>
                        <Select
                            style={{ width: 250 }}
                            placeholder="选择账号"
                            value={selectedEmail}
                            onChange={setSelectedEmail}
                            showSearch
                            filterOption={(input, option) =>
                                (option?.label as string)?.toLowerCase().includes(input.toLowerCase())
                            }
                            options={accounts.map(a => ({ label: a.email, value: a.email }))}
                        />
                        <Input
                            placeholder="搜索网址或标题"
                            prefix={<SearchOutlined />}
                            style={{ width: 200 }}
                            value={searchTerm}
                            onChange={e => setSearchTerm(e.target.value)}
                            onPressEnter={loadBrowserHistory}
                        />
                        <RangePicker
                            value={dateRange}
                            onChange={(dates) => setDateRange(dates as any)}
                        />
                        <Button
                            type="primary"
                            icon={<SearchOutlined />}
                            onClick={loadBrowserHistory}
                            loading={loading}
                        >
                            查询
                        </Button>
                    </Space>

                    <BrowserStatsCards />

                    <Table
                        dataSource={browserHistory}
                        columns={historyColumns}
                        rowKey="id"
                        size="small"
                        loading={loading}
                        pagination={{ pageSize: 20, showSizeChanger: true }}
                        locale={{
                            emptyText: selectedEmail
                                ? <Empty description="暂无浏览记录" />
                                : <Empty description="请先选择账号" />
                        }}
                    />
                </div>
            ),
        },
        {
            key: 'stats',
            label: (
                <span>
                    <BarChartOutlined />
                    统计分析
                </span>
            ),
            children: (
                <div>
                    <Row gutter={[16, 16]}>
                        <Col span={12}>
                            <Card title="按分组统计" size="small">
                                {usageStats?.opensByGroup && Object.keys(usageStats.opensByGroup).length > 0 ? (
                                    <List
                                        size="small"
                                        dataSource={Object.entries(usageStats.opensByGroup).sort((a, b) => b[1] - a[1])}
                                        renderItem={([group, count]) => (
                                            <List.Item>
                                                <Text>{group || '默认'}</Text>
                                                <Tag>{count}次</Tag>
                                            </List.Item>
                                        )}
                                    />
                                ) : (
                                    <Empty description="暂无数据" />
                                )}
                            </Card>
                        </Col>
                        <Col span={12}>
                            <Card title="最近7天趋势" size="small">
                                {usageStats?.opensByDay && usageStats.opensByDay.length > 0 ? (
                                    <List
                                        size="small"
                                        dataSource={usageStats.opensByDay}
                                        renderItem={({ date, count }) => (
                                            <List.Item>
                                                <Text>{dayjs(date).format('MM-DD (ddd)')}</Text>
                                                <div style={{
                                                    width: Math.min(count * 20, 200),
                                                    height: 16,
                                                    backgroundColor: '#1890ff',
                                                    borderRadius: 4,
                                                    marginLeft: 8,
                                                    display: 'inline-block',
                                                }} />
                                                <Tag style={{ marginLeft: 8 }}>{count}次</Tag>
                                            </List.Item>
                                        )}
                                    />
                                ) : (
                                    <Empty description="暂无数据" />
                                )}
                            </Card>
                        </Col>
                    </Row>
                </div>
            ),
        },
    ];

    return (
        <Modal
            title={
                <Space>
                    <HistoryOutlined />
                    使用历史与统计
                </Space>
            }
            open={visible}
            onCancel={onClose}
            footer={null}
            width={900}
            destroyOnHidden
        >
            <Tabs
                activeKey={activeTab}
                onChange={setActiveTab}
                items={tabItems}
            />
        </Modal>
    );
}
