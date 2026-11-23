import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '#preload';
import { IPC } from '@renderer/IPC';
import { useDesktopPet } from '@renderer/hooks/useDesktopPet';
import { petImages } from '@renderer/assets/desktop-pet/images';
import type {
  AuthSheetLogEntry,
  AuthSheetMonitorConfig,
  AuthSheetMonitorState,
  AuthSheetRowItem,
  DesktopPetBubbleMode,
  DesktopPetColor,
  TaskEmployeeFilterKey,
  TaskEmployeeStatItem,
} from '@mainTypes';
import {
  Alert,
  Button,
  Col,
  Divider,
  Form,
  Input,
  InputNumber,
  Modal,
  Progress,
  Row,
  Select,
  Space,
  Statistic,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';

const { Text } = Typography;
const petColorOptions: { value: DesktopPetColor; label: string }[] = [
  { value: 'blue', label: '冰蓝' },
  { value: 'purple', label: '薰衣草紫' },
  { value: 'pink', label: '蜜桃粉' },
  { value: 'mint', label: '薄荷绿' },
  { value: 'gold', label: '暖阳金' },
  { value: 'navy', label: '深海蓝' },
];

const petBubbleModeOptions: { value: DesktopPetBubbleMode; label: string }[] = [
  { value: 'on_alert', label: '仅提醒/待授权时弹出（平时自动收起）' },
  { value: 'always', label: '收起态常驻显示左侧小窗' },
  { value: 'never', label: '从不显示左侧小窗（只留小宠图标）' },
];

const modalStatusMeta: Record<TaskEmployeeFilterKey, { label: string; color: string }> = {
  problem: { label: '有问题', color: 'red' },
  making: { label: '制作中', color: 'blue' },
  pending: { label: '待制作', color: 'default' },
  modified: { label: '已修改', color: 'orange' },
  done: { label: '已完成', color: 'green' },
  all: { label: '全部涉及员工', color: 'geekblue' },
};

interface AuthSheetMonitorModalProps {
  open: boolean;
  onClose: () => void;
}

function formatTs(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
    d.getHours(),
  ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(
    2,
    '0',
  )}`;
}

function renderLocalStateTag(item: AuthSheetRowItem) {
  switch (item.localState) {
    case 'queued':
      return <Tag color="default">排队中</Tag>;
    case 'opening':
      return <Tag color="processing">开窗中</Tag>;
    case 'prompting':
      return <Tag color="processing">发话术触发</Tag>;
    case 'guarding':
      return <Tag color="warning">点允许守护中</Tag>;
    case 'closing':
      return <Tag color="cyan">收尾关窗</Tag>;
    case 'approved':
      return <Tag color="success">本地已完成</Tag>;
    case 'failed':
      return <Tag color="error">执行失败</Tag>;
    default:
      return <Tag>空闲</Tag>;
  }
}

function renderLogColor(kind: AuthSheetLogEntry['kind']) {
  if (kind === 'failed') return 'red';
  if (kind === 'approved' || kind === 'writeback') return 'green';
  if (kind === 'opening' || kind === 'prompt_sent') return 'gold';
  return 'blue';
}

export const AuthSheetMonitorModal: React.FC<AuthSheetMonitorModalProps> = ({ open, onClose }) => {
  const [authState, setAuthState] = useState<AuthSheetMonitorState | null>(null);
  const [activeTab, setActiveTab] = useState<string>('auth');
  const [scanning, setScanning] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [switchingTaskFilter, setSwitchingTaskFilter] = useState<boolean>(false);
  const [empFilter, setEmpFilter] = useState<TaskEmployeeFilterKey>('problem');
  const [triggeringKey, setTriggeringKey] = useState<string>('');
  const [markingKey, setMarkingKey] = useState<string>('');
  const [form] = Form.useForm<AuthSheetMonitorConfig>();
  const {
    petState,
    openPet,
    closePet,
    dismissBubble,
    showBubble,
    updatePetSettings,
    testPetAlert,
    sync: syncPet,
  } = useDesktopPet();

  const loadState = useCallback(async () => {
    try {
      const next = await IPC.sendWithoutErrorPopup('authSheetGetState');
      setAuthState(next);
      form.setFieldsValue(next.config);
      if (!next.lastPollAt && !next.scanningNow) {
        const scanned = await IPC.sendWithoutErrorPopup('authSheetScanNow', {
          executePending: false,
        }).catch(() => null);
        if (scanned) {
          setAuthState(scanned);
        }
      }
    } catch {}
  }, [form]);

  useEffect(() => {
    if (!open) return;
    void loadState();
    void syncPet();
    const off = IPC.on('authSheetStateChange', (nextState: AuthSheetMonitorState) => {
      setAuthState(nextState);
    });
    return () => {
      off?.();
    };
  }, [open, loadState, syncPet]);

  const handleToggleEnabled = useCallback(
    async (checked: boolean) => {
      try {
        const next = await IPC.send('authSheetUpdateConfig', { enabled: checked });
        setAuthState(next);
        form.setFieldsValue(next.config);
        message.success(
          checked ? '已开启 24-授权处理总表 自动精准授权' : '已暂停自动授权执行（仍可手动扫描）',
        );
      } catch (e: unknown) {
        message.error(`更新失败: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [form],
  );

  const handleSaveConfig = useCallback(async () => {
    try {
      const values = (await form.validateFields()) as Partial<AuthSheetMonitorConfig>;
      setSavingConfig(true);
      const next = await IPC.send('authSheetUpdateConfig', values);
      setAuthState(next);
      form.setFieldsValue(next.config);
      message.success('24表授权监控配置已保存');
    } catch (e: unknown) {
      if (e && typeof e === 'object' && 'errorFields' in e) return;
      message.error(`保存失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSavingConfig(false);
    }
  }, [form]);

  const handleScanNow = useCallback(async (executePending: boolean) => {
    setScanning(true);
    try {
      const next = await IPC.send('authSheetScanNow', { executePending });
      setAuthState(next);
      message.success(
        executePending ? '已完成扫描并触发待授权行自动执行' : '已完成工作总表只读同步',
      );
    } catch (e: unknown) {
      message.error(`扫描失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setScanning(false);
    }
  }, []);

  const handleTriggerRow = useCallback(async (row: AuthSheetRowItem) => {
    setTriggeringKey(row.rowKey);
    try {
      const res = await IPC.send('authSheetTriggerRow', { rowKey: row.rowKey, force: true });
      setAuthState(res.state);
      if (res.ok) {
        message.success(res.message || `${row.employeeId} 授权流程已执行`);
      } else {
        message.warning(res.message || `${row.employeeId} 未能完成授权`);
      }
    } catch (e: unknown) {
      message.error(`触发失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTriggeringKey('');
    }
  }, []);

  const handleMarkRowManual = useCallback(
    async (row: AuthSheetRowItem) => {
      setMarkingKey(row.rowKey);
      try {
        const res = await IPC.send('authSheetMarkRowManual', { rowKey: row.rowKey });
        setAuthState(res.state);
        void syncPet();
        if (res.ok) {
          message.success(res.message || `${row.employeeId} 已标记为已手动处理`);
        } else {
          message.warning(res.message || `${row.employeeId} 归档未成功`);
        }
      } catch (e: unknown) {
        message.error(`归档失败: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setMarkingKey('');
      }
    },
    [syncPet],
  );

  const handleFocusWorker = useCallback(async (workerKey?: string) => {
    if (!workerKey) return;
    try {
      const res = await IPC.send('musePoolFocusWindow', workerKey);
      if (!res?.ok) {
        message.warning(res?.error || '未找到对应运行中的浏览器窗口');
      }
    } catch (e: unknown) {
      message.error(`切窗失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const handleClearLogs = useCallback(async () => {
    try {
      const next = await IPC.send('authSheetClearLogs');
      setAuthState(next);
      message.success('已清空执行日志');
    } catch (e: unknown) {
      message.error(`清空失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const handleResetPetPosition = useCallback(async () => {
    try {
      await invoke('pet:reset-position');
      message.success('已将桌面宠物重置到屏幕右下角');
    } catch (e: unknown) {
      message.error(`重置失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, []);

  const handleSelectTaskFilter = useCallback(
    async (patch: { tab?: string; batch?: string }) => {
      setSwitchingTaskFilter(true);
      try {
        const next = await IPC.send('authSheetSelectTaskFilter', patch);
        setAuthState(next);
        form.setFieldsValue(next.config);
      } catch (e: unknown) {
        message.error(`切换进度筛选失败: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setSwitchingTaskFilter(false);
      }
    },
    [form],
  );

  const handleCopyEmpIds = useCallback(
    async (list: TaskEmployeeStatItem[], sep: ' ' | '\n', label: string) => {
      const ids = list.map((x) => x.employeeId).filter(Boolean);
      if (ids.length === 0) {
        message.info(`「${label}」暂无对应员工编号`);
        return;
      }
      await IPC.send('writeToClipboard', ids.join(sep));
      message.success(`已复制 ${ids.length} 位「${label}」员工编号到剪贴板`);
    },
    [],
  );

  const columns: ColumnsType<AuthSheetRowItem> = [
    {
      title: '行号',
      dataIndex: 'rowNumber',
      width: 66,
      render: (v: number) => <Text code>{v}</Text>,
    },
    {
      title: '员工号 (B列)',
      dataIndex: 'employeeId',
      width: 118,
      render: (val: string, row) => (
        <Space size={4}>
          <Tag color="geekblue">{val}</Tag>
          {row.matchedWorkerKey && <Tag color="green">匹配</Tag>}
        </Space>
      ),
    },
    {
      title: '表状态 (D列)',
      dataIndex: 'sheetStatus',
      width: 96,
      render: (val: string) => {
        if (val === '待授权') return <Tag color="error">待授权</Tag>;
        if (val === '已授权') return <Tag color="success">已授权</Tag>;
        return <Tag>{val || '-'}</Tag>;
      },
    },
    {
      title: '授权问题 (C列)',
      dataIndex: 'issue',
      width: 210,
      ellipsis: { showTitle: true },
    },
    {
      title: '触发话术 (E列)',
      dataIndex: 'wakePrompt',
      width: 220,
      ellipsis: { showTitle: true },
      render: (val: string) => val || <Text type="secondary">（空）</Text>,
    },
    {
      title: '本地执行态',
      key: 'localState',
      width: 170,
      render: (_, row) => (
        <Space direction="vertical" size={2}>
          {renderLocalStateTag(row)}
          {row.localDetail && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              {row.localDetail}
            </Text>
          )}
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 240,
      fixed: 'right',
      render: (_, row) => {
        const running = ['queued', 'opening', 'prompting', 'guarding', 'closing'].includes(
          row.localState,
        );
        const alreadyDone = row.sheetStatus === '已授权' || row.localState === 'approved';
        return (
          <Space size={4}>
            <Tooltip title="只打开该员工号浏览器，检查弹窗或发送E列话术并自动点允许">
              <Button
                type="primary"
                size="small"
                loading={running || triggeringKey === row.rowKey}
                disabled={markingKey === row.rowKey}
                onClick={() => void handleTriggerRow(row)}
              >
                ⚡ 执行
              </Button>
            </Tooltip>
            {!alreadyDone && (
              <Tooltip title="若已在浏览器亲手点过允许，点此本地立即归档并消除待授权提醒">
                <Button
                  size="small"
                  loading={markingKey === row.rowKey}
                  onClick={() => void handleMarkRowManual(row)}
                >
                  ✓ 已手动处理
                </Button>
              </Tooltip>
            )}
            {row.matchedWorkerKey && (
              <Button size="small" onClick={() => void handleFocusWorker(row.matchedWorkerKey)}>
                切窗
              </Button>
            )}
          </Space>
        );
      },
    },
  ];

  const task17 = authState?.task17;
  const donePct =
    task17 && task17.totalValid > 0
      ? Math.min(100, Math.round((task17.doneCount / task17.totalValid) * 100))
      : 0;

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={1020}
      destroyOnClose={false}
      title={
        <Space>
          <span>🛡️ 24表精准自动授权 & 🐾 桌面提醒小宠</span>
          {authState?.config?.enabled ? (
            <Tag color="green">自动护航开启中</Tag>
          ) : (
            <Tag color="default">手动/只读监控</Tag>
          )}
          {(authState?.pendingCount || 0) > 0 && (
            <Tag color="red">待授权 {authState?.pendingCount}</Tag>
          )}
        </Space>
      }
    >
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'auth',
            label: '⚡ 24表精准自动授权',
            children: (
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Alert
                  type="info"
                  showIcon
                  message="精准按需开窗授权说明"
                  description="定时读取共享表格「24-授权处理总表」；当 D列 =「待授权」时，仅精确打开 B列（员工号）对应的浏览器窗口（绝不惊动其他员工），优先检查/点击页面「允许 / 始终允许」，必要时发送 E列话术触发弹窗，并支持可选关窗回收与本地去重台账。"
                />

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 12,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                  }}
                >
                  <Space wrap>
                    <Text strong>自动执行开关：</Text>
                    <Switch
                      checked={Boolean(authState?.config?.enabled)}
                      checkedChildren="自动授权中"
                      unCheckedChildren="已暂停"
                      onChange={(checked) => void handleToggleEnabled(checked)}
                    />
                    <Divider type="vertical" />
                    <Text type="secondary">最近扫描：{formatTs(authState?.lastPollAt)}</Text>
                    {authState?.scanningNow && <Tag color="processing">扫描中</Tag>}
                    {(authState?.activeCount || 0) > 0 && (
                      <Tag color="warning">执行授权中 ({authState?.activeCount})</Tag>
                    )}
                    {authState?.lastPollError && (
                      <Tooltip title={authState.lastPollError}>
                        <Tag color="error">最近异常：{authState.lastPollError.slice(0, 32)}</Tag>
                      </Tooltip>
                    )}
                  </Space>

                  <Space wrap>
                    <Button loading={scanning} onClick={() => void handleScanNow(false)}>
                      🔄 仅扫描同步
                    </Button>
                    <Button
                      type="primary"
                      loading={scanning}
                      onClick={() => void handleScanNow(true)}
                    >
                      ⚡ 扫描并执行待授权
                    </Button>
                  </Space>
                </div>

                <Form form={form} layout="vertical" size="small">
                  <Row gutter={12}>
                    <Col span={8}>
                      <Form.Item
                        label="共享工作总表链接 (Google Sheets URL / ID)"
                        name="sheetUrl"
                        rules={[{ required: true, message: '请输入工作总表链接' }]}
                      >
                        <Input placeholder="https://docs.google.com/spreadsheets/d/..." />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item
                        label="24授权分页名"
                        name="authTabName"
                        rules={[{ required: true, message: '请输入分页名' }]}
                      >
                        <Input placeholder="24-授权处理总表" />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item label="17进度分页名" name="taskTabName">
                        <Input placeholder="17-短口播任务表" />
                      </Form.Item>
                    </Col>
                    <Col span={5}>
                      <Form.Item label="25总管汇报分页名" name="reportTabName">
                        <Input placeholder="25-总管汇报给负责人" />
                      </Form.Item>
                    </Col>
                    <Col span={3}>
                      <Form.Item label="轮询间隔(秒)" name="pollIntervalSec">
                        <InputNumber min={10} max={600} style={{ width: '100%' }} />
                      </Form.Item>
                    </Col>
                  </Row>

                  <Row gutter={12}>
                    <Col span={4}>
                      <Form.Item label="最大并发窗口" name="concurrency">
                        <InputNumber min={1} max={5} style={{ width: '100%' }} />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item label="就绪超时(秒)" name="readyTimeoutSec">
                        <InputNumber min={15} max={180} style={{ width: '100%' }} />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item label="驻留点允许(秒)" name="guardAfterPromptSec">
                        <InputNumber min={20} max={300} style={{ width: '100%' }} />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item label="优先点始终允许" name="preferAlwaysAllow" valuePropName="checked">
                        <Switch />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item label="后台静默开窗" name="backgroundOpen" valuePropName="checked">
                        <Switch />
                      </Form.Item>
                    </Col>
                    <Col span={4}>
                      <Form.Item
                        label="新开窗口用完自动关"
                        name="autoCloseOpenedWindow"
                        valuePropName="checked"
                      >
                        <Switch />
                      </Form.Item>
                    </Col>
                  </Row>

                  <Row gutter={12} align="bottom">
                    <Col span={6}>
                      <Form.Item
                        label="附带请AI回写D列已授权"
                        name="workerWritebackEnabled"
                        valuePropName="checked"
                      >
                        <Switch />
                      </Form.Item>
                    </Col>
                    <Col span={12}>
                      <Form.Item
                        label="可选状态回写 Webhook URL（留空则用本地台账 + gsheets CLI / AI 回写）"
                        name="writebackWebhookUrl"
                      >
                        <Input placeholder="https://..." />
                      </Form.Item>
                    </Col>
                    <Col span={6} style={{ textAlign: 'right', paddingBottom: 18 }}>
                      <Button
                        type="primary"
                        loading={savingConfig}
                        onClick={() => void handleSaveConfig()}
                      >
                        💾 保存配置
                      </Button>
                    </Col>
                  </Row>
                </Form>

                <Table<AuthSheetRowItem>
                  size="small"
                  rowKey="rowKey"
                  dataSource={authState?.rows || []}
                  columns={columns}
                  pagination={{ pageSize: 6, hideOnSinglePage: true }}
                  scroll={{ x: 950 }}
                  locale={{ emptyText: '暂未读到 24-授权处理总表 数据，请点击「仅扫描同步」' }}
                />

                <div>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 6,
                    }}
                  >
                    <Text strong>📜 最近执行日志 ({authState?.recentLogs?.length || 0})</Text>
                    <Button size="small" onClick={() => void handleClearLogs()}>
                      清空日志
                    </Button>
                  </div>
                  <div
                    style={{
                      maxHeight: 165,
                      overflowY: 'auto',
                      background: '#0f172a',
                      color: '#e2e8f0',
                      borderRadius: 6,
                      padding: '8px 10px',
                      fontSize: 12,
                      fontFamily: 'monospace',
                    }}
                  >
                    {(authState?.recentLogs || []).length === 0 ? (
                      <div style={{ color: '#94a3b8' }}>暂无日志记录</div>
                    ) : (
                      authState!.recentLogs.slice(0, 60).map((log) => (
                        <div key={log.id} style={{ marginBottom: 4, lineHeight: 1.45 }}>
                          <span style={{ color: '#94a3b8' }}>[{formatTs(log.at)}]</span>{' '}
                          <Tag color={renderLogColor(log.kind)} style={{ marginInlineEnd: 6 }}>
                            {log.kind.toUpperCase()}
                          </Tag>
                          {log.employeeId && (
                            <span style={{ color: '#7dd3fc', marginRight: 6 }}>
                              [{log.employeeId}
                              {log.rowNumber ? `#${log.rowNumber}` : ''}]
                            </span>
                          )}
                          <span>{log.detail}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </Space>
            ),
          },
          {
            key: 'pet',
            label: `🐾 桌面宠物与提醒设置${
              (petState?.badgeCount || 0) > 0 ? ` (${petState?.badgeCount})` : ''
            }`,
            children: (
              <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 12,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '12px 14px',
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                  }}
                >
                  <Space wrap>
                    <Text strong>桌面悬浮小宠：</Text>
                    <Tag color={petState?.open ? 'green' : 'default'}>
                      {petState?.open ? '当前显示在桌面' : '当前已隐藏'}
                    </Tag>
                    {petState?.open ? (
                      <Button danger onClick={() => void closePet()}>
                        关闭整个桌面小宠
                      </Button>
                    ) : (
                      <Button type="primary" onClick={() => void openPet()}>
                        🐾 立即打开桌面小宠
                      </Button>
                    )}
                    {petState?.open &&
                      (petState.bubbleVisible ? (
                        <Button onClick={() => void dismissBubble()}>收起左侧小窗</Button>
                      ) : (
                        <Button onClick={() => void showBubble()}>显示左侧小窗</Button>
                      ))}
                  </Space>

                  <Space wrap>
                    <Button onClick={() => void testPetAlert()}>🔔 测试提醒抖动+声音</Button>
                    <Button onClick={() => void handleResetPetPosition()}>📍 重置右下角位置</Button>
                  </Space>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 8,
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 10,
                    }}
                  >
                    <Space wrap size={8}>
                      <Text strong>📊 多分页 & 批次实时进度</Text>
                      <Select
                        size="small"
                        style={{ minWidth: 230 }}
                        loading={switchingTaskFilter}
                        value={
                          task17?.selectedTab ||
                          authState?.config?.selectedTaskTab ||
                          authState?.config?.taskTabName ||
                          '17-短口播任务表'
                        }
                        onChange={(tab) => void handleSelectTaskFilter({ tab })}
                        options={[
                          ...((task17?.availableTabs || [])
                            .filter((t) => t.kind === 'summary')
                            .map((t) => ({
                              value: t.key,
                              label: `${t.label}${typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}`,
                            }))),
                          {
                            label: '成片主任务表',
                            options: (task17?.availableTabs || [])
                              .filter((t) => t.kind === 'task')
                              .map((t) => ({
                                value: t.key,
                                label: `${t.label}${typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}`,
                              })),
                          },
                          {
                            label: '子片段结果表',
                            options: (task17?.availableTabs || [])
                              .filter((t) => t.kind === 'result')
                              .map((t) => ({
                                value: t.key,
                                label: `${t.label}${typeof t.totalValid === 'number' ? ` (${t.totalValid})` : ''}`,
                              })),
                          },
                        ]}
                      />
                      <Select
                        size="small"
                        style={{ minWidth: 210 }}
                        loading={switchingTaskFilter}
                        value={task17?.selectedBatch || '__ALL__'}
                        onChange={(batch) => void handleSelectTaskFilter({ batch })}
                        options={[
                          {
                            value: '__ALL__',
                            label: `全部批次 (${
                              (task17?.availableBatches || []).reduce((s, b) => s + b.totalValid, 0) ||
                              task17?.totalValid ||
                              0
                            }单)`,
                          },
                          ...(task17?.availableBatches || []).map((b) => ({
                            value: b.batchId,
                            label: `${b.batchId} (${b.totalValid}单${b.problemCount > 0 ? ` · 有问题${b.problemCount}` : ''})`,
                          })),
                        ]}
                      />
                    </Space>
                    <Text type="secondary">
                      {task17 ? `当前范围 ${task17.totalValid} 单 · 完成率 ${donePct}%` : '暂未扫描'}
                    </Text>
                  </div>
                  <Row gutter={12}>
                    <Col span={4}>
                      <div
                        style={{ cursor: 'pointer', padding: 4, borderRadius: 6, border: empFilter === 'done' ? '1px solid #16a34a' : '1px solid transparent' }}
                        onClick={() => setEmpFilter('done')}
                      >
                        <Statistic
                          title="已完成"
                          value={task17?.doneCount ?? 0}
                          valueStyle={{ color: '#16a34a' }}
                        />
                      </div>
                    </Col>
                    <Col span={4}>
                      <div
                        style={{ cursor: 'pointer', padding: 4, borderRadius: 6, border: empFilter === 'making' ? '1px solid #0284c7' : '1px solid transparent' }}
                        onClick={() => setEmpFilter('making')}
                      >
                        <Statistic
                          title="制作中"
                          value={task17?.makingCount ?? 0}
                          valueStyle={{ color: '#0284c7' }}
                        />
                      </div>
                    </Col>
                    <Col span={4}>
                      <div
                        style={{ cursor: 'pointer', padding: 4, borderRadius: 6, border: empFilter === 'problem' ? '1px solid #dc2626' : '1px solid transparent', background: empFilter === 'problem' ? '#fef2f2' : undefined }}
                        onClick={() => setEmpFilter('problem')}
                      >
                        <Statistic
                          title="有问题"
                          value={task17?.problemCount ?? 0}
                          valueStyle={{ color: '#dc2626' }}
                        />
                      </div>
                    </Col>
                    <Col span={4}>
                      <div
                        style={{ cursor: 'pointer', padding: 4, borderRadius: 6, border: empFilter === 'modified' ? '1px solid #d97706' : '1px solid transparent' }}
                        onClick={() => setEmpFilter('modified')}
                      >
                        <Statistic
                          title="已修改"
                          value={task17?.modifiedCount ?? 0}
                          valueStyle={{ color: '#d97706' }}
                        />
                      </div>
                    </Col>
                    <Col span={4}>
                      <div
                        style={{ cursor: 'pointer', padding: 4, borderRadius: 6, border: empFilter === 'pending' ? '1px solid #64748b' : '1px solid transparent' }}
                        onClick={() => setEmpFilter('pending')}
                      >
                        <Statistic title="待制作" value={task17?.pendingMakeCount ?? 0} />
                      </div>
                    </Col>
                    <Col span={4}>
                      <Statistic
                        title="24表待授权"
                        value={authState?.pendingCount ?? 0}
                        valueStyle={{
                          color: (authState?.pendingCount || 0) > 0 ? '#dc2626' : '#16a34a',
                        }}
                      />
                    </Col>
                  </Row>
                  <Progress percent={donePct} status="active" style={{ marginTop: 10 }} />

                  {task17 && (() => {
                    const list = task17.employeesByStatus?.[empFilter] || [];
                    const unassigned = task17.unassignedCountByStatus?.[empFilter] || 0;
                    return (
                      <div
                        style={{
                          marginTop: 12,
                          padding: '10px 12px',
                          background: '#f8fafc',
                          border: '1px solid #e2e8f0',
                          borderRadius: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 8,
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginBottom: 8,
                          }}
                        >
                          <Space wrap size={6}>
                            <Text strong style={{ fontSize: 12 }}>
                              按状态查看/复制员工编号：
                            </Text>
                            {(['problem', 'making', 'pending', 'modified', 'done', 'all'] as TaskEmployeeFilterKey[]).map(
                              (k) => {
                                const cnt = task17.employeesByStatus?.[k]?.length ?? 0;
                                const active = empFilter === k;
                                return (
                                  <Tag
                                    key={k}
                                    color={active ? modalStatusMeta[k].color : 'default'}
                                    style={{ cursor: 'pointer', fontWeight: active ? 600 : 400 }}
                                    onClick={() => setEmpFilter(k)}
                                  >
                                    {modalStatusMeta[k].label} ({cnt}人)
                                  </Tag>
                                );
                              },
                            )}
                          </Space>
                          <Space size={6}>
                            <Button
                              size="small"
                              type="primary"
                              disabled={list.length === 0}
                              onClick={() =>
                                void handleCopyEmpIds(list, ' ', modalStatusMeta[empFilter].label)
                              }
                            >
                              📋 复制空格分隔 ({list.length})
                            </Button>
                            <Button
                              size="small"
                              disabled={list.length === 0}
                              onClick={() =>
                                void handleCopyEmpIds(list, '\n', modalStatusMeta[empFilter].label)
                              }
                            >
                              📄 复制按行分隔
                            </Button>
                          </Space>
                        </div>
                        {list.length === 0 ? (
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            当前筛选「{modalStatusMeta[empFilter].label}」暂无涉及员工编号
                            {unassigned > 0 ? `（另有 ${unassigned} 单暂未填写员工）` : ''}
                          </Text>
                        ) : (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 110, overflowY: 'auto' }}>
                            {list.map((emp) => (
                              <Tooltip
                                key={emp.employeeId}
                                title={`点击复制 ${emp.employeeId}${
                                  emp.sampleTaskIds.length > 0
                                    ? ` · 示例单号：${emp.sampleTaskIds.join(', ')}`
                                    : ''
                                }`}
                              >
                                <Tag
                                  color={modalStatusMeta[empFilter].color}
                                  style={{ cursor: 'pointer', margin: 0 }}
                                  onClick={() => {
                                    void IPC.send('writeToClipboard', emp.employeeId);
                                    message.success(`已复制 ${emp.employeeId}`);
                                  }}
                                >
                                  {emp.employeeId}
                                  {emp.count > 1 ? ` ×${emp.count}` : ''}
                                </Tag>
                              </Tooltip>
                            ))}
                            {unassigned > 0 && (
                              <Text type="secondary" style={{ fontSize: 11, alignSelf: 'center' }}>
                                （另有 {unassigned} 单未填人名）
                              </Text>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                  }}
                >
                  <Text strong style={{ display: 'block', marginBottom: 10 }}>
                    ⚙️ 提醒与外观偏好
                  </Text>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
                    {([
                      { key: 'idleColor', label: '无提醒时', color: petState?.settings?.idleColor || 'blue' },
                      { key: 'alertColor', label: '有未读提醒或待授权时', color: petState?.settings?.alertColor || 'blue' },
                    ] as const).map(({ key, label, color }) => (
                      <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 12, flex: '1 1 280px', padding: '6px 12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10 }}>
                        <img src={petImages[color]} alt={`${label}宠物预览`} style={{ width: 104, height: 82, objectFit: 'contain', flexShrink: 0 }} />
                        <Space direction="vertical" size={6}>
                          <Text>{label}</Text>
                          <Select aria-label={`${label}的宠物颜色`} style={{ width: 130 }} options={petColorOptions}
                            value={color}
                            onChange={(nextColor: DesktopPetColor) => void updatePetSettings({ [key]: nextColor })} />
                        </Space>
                      </div>
                    ))}
                  </div>
                  <Row gutter={[16, 12]} align="middle">
                    <Col span={24}>
                      <Space wrap>
                        <Text>左侧提醒小窗显示方式：</Text>
                        <Select
                          style={{ width: 320 }}
                          options={petBubbleModeOptions}
                          value={petState?.settings?.bubbleMode || 'on_alert'}
                          onChange={(nextMode: DesktopPetBubbleMode) =>
                            void updatePetSettings({ bubbleMode: nextMode })
                          }
                        />
                      </Space>
                    </Col>
                    <Col span={8}>
                      <Space>
                        <Switch
                          checked={Boolean(petState?.settings?.autoOpenOnLaunch)}
                          onChange={(checked) =>
                            void updatePetSettings({ autoOpenOnLaunch: checked })
                          }
                        />
                        <Text>启动软件时自动显示小宠</Text>
                      </Space>
                    </Col>
                    <Col span={8}>
                      <Space>
                        <Switch
                          checked={Boolean(petState?.settings?.soundEnabled)}
                          onChange={(checked) => void updatePetSettings({ soundEnabled: checked })}
                        />
                        <Text>提示音 Chime</Text>
                      </Space>
                    </Col>
                    <Col span={8}>
                      <Space>
                        <Switch
                          checked={Boolean(petState?.settings?.nativeNotificationEnabled)}
                          onChange={(checked) =>
                            void updatePetSettings({ nativeNotificationEnabled: checked })
                          }
                        />
                        <Text>系统桌面通知</Text>
                      </Space>
                    </Col>
                  </Row>
                </div>

                <div>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 8,
                    }}
                  >
                    <Text strong>
                      🔔 最近提醒队列（未读{' '}
                      {petState?.alerts?.filter((a) => !a.acknowledged).length || 0} 条）
                    </Text>
                    <Button
                      size="small"
                      disabled={!petState?.alerts?.length}
                      onClick={() => void IPC.send('petAckAlerts')}
                    >
                      ✓ 全部标为已读
                    </Button>
                  </div>
                  {(petState?.alerts || []).length === 0 ? (
                    <Alert type="success" showIcon message="当前暂无未处理提醒，桌面小宠值班中" />
                  ) : (
                    <Space direction="vertical" size={6} style={{ width: '100%' }}>
                      {petState!.alerts.slice(0, 8).map((al) => (
                        <div
                          key={al.id}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            padding: '8px 10px',
                            borderRadius: 6,
                            border: '1px solid #e2e8f0',
                            background: al.acknowledged ? '#f8fafc' : '#fff7ed',
                          }}
                        >
                          <div>
                            <Space size={6}>
                              <Tag
                                color={
                                  al.severity === 'urgent'
                                    ? 'red'
                                    : al.severity === 'success'
                                      ? 'green'
                                      : 'blue'
                                }
                              >
                                {al.severity}
                              </Tag>
                              <Text strong>{al.title}</Text>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                {formatTs(al.at)}
                              </Text>
                            </Space>
                            <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>
                              {al.detail}
                            </div>
                          </div>
                          {al.workerKey && (
                            <Button
                              size="small"
                              onClick={() => void handleFocusWorker(al.workerKey)}
                            >
                              切窗
                            </Button>
                          )}
                        </div>
                      ))}
                    </Space>
                  )}
                </div>
              </Space>
            ),
          },
          {
            key: 'reports',
            label: `📋 总管汇报给负责人${
              (authState?.unreadReportCount || 0) > 0
                ? ` (${authState?.unreadReportCount} 未读)`
                : (authState?.reports?.length || 0) > 0
                  ? ` (${authState?.reports?.length})`
                  : ''
            }`,
            children: (
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 10,
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: 8,
                  }}
                >
                  <Space wrap>
                    <Text strong>分页：{authState?.config?.reportTabName || '25-总管汇报给负责人'}</Text>
                    <Tag color={(authState?.unreadReportCount || 0) > 0 ? 'gold' : 'green'}>
                      未读 {authState?.unreadReportCount || 0} / 总计 {authState?.reports?.length || 0}
                    </Tag>
                  </Space>
                  <Space wrap>
                    <Button loading={scanning} onClick={() => void handleScanNow(false)}>
                      🔄 立即刷新汇报
                    </Button>
                    {(authState?.unreadReportCount || 0) > 0 && (
                      <Button
                        type="primary"
                        onClick={() =>
                          void IPC.sendWithoutErrorPopup('authSheetMarkReportsRead', {}).then((st) =>
                            setAuthState(st),
                          )
                        }
                      >
                        ✓ 全部标为已读
                      </Button>
                    )}
                  </Space>
                </div>

                {(authState?.reports || []).length === 0 ? (
                  <Alert
                    type="info"
                    showIcon
                    message="暂未读取到总管汇报记录"
                    description="请点击上方「立即刷新汇报」，等待同步共享工作总表「25-总管汇报给负责人」分页。"
                  />
                ) : (
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    {authState!.reports.map((rep) => (
                      <div
                        key={rep.reportKey}
                        style={{
                          padding: '12px 14px',
                          borderRadius: 8,
                          border: rep.read ? '1px solid #e2e8f0' : '1px solid #f59e0b',
                          background: rep.read ? '#ffffff' : '#fffbeb',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: 12,
                            marginBottom: 8,
                          }}
                        >
                          <div>
                            <Space wrap size={6}>
                              <Tag color="blue">{rep.reportId}</Tag>
                              <Tag color={rep.read ? 'default' : 'gold'}>
                                {rep.read ? '已读' : '未读新汇报'}
                              </Tag>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                {rep.reportedAt || `第${rep.rowIndex}行`}
                              </Text>
                            </Space>
                            <div style={{ fontSize: 14, fontWeight: 600, marginTop: 4 }}>
                              {rep.title}
                            </div>
                          </div>
                          <Space>
                            <Button
                              size="small"
                              onClick={() => {
                                void navigator.clipboard
                                  .writeText(
                                    `【${rep.reportId}｜${rep.reportedAt}】${rep.title}\n\n${rep.fullContent}`,
                                  )
                                  .then(() => message.success(`已复制 ${rep.reportId} 全文`));
                              }}
                            >
                              📋 复制全文
                            </Button>
                            {!rep.read && (
                              <Button
                                size="small"
                                type="primary"
                                onClick={() =>
                                  void IPC.sendWithoutErrorPopup('authSheetMarkReportsRead', {
                                    reportKey: rep.reportKey,
                                  }).then((st) => setAuthState(st))
                                }
                              >
                                ✓ 标为已读
                              </Button>
                            )}
                          </Space>
                        </div>

                        {rep.progressSummary && (
                          <div style={{ fontSize: 12, color: '#334155', marginBottom: 4 }}>
                            <Text strong>关键进度：</Text>
                            {rep.progressSummary}
                          </div>
                        )}
                        {rep.actionItems && (
                          <div style={{ fontSize: 12, color: '#92400e', marginBottom: 8 }}>
                            <Text strong>待办/裁定：</Text>
                            {rep.actionItems}
                          </div>
                        )}
                        <pre
                          style={{
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            fontFamily: 'inherit',
                            fontSize: 12.5,
                            lineHeight: 1.6,
                            padding: '10px 12px',
                            borderRadius: 6,
                            background: '#f8fafc',
                            border: '1px solid #e2e8f0',
                            color: '#0f172a',
                            userSelect: 'text',
                          }}
                        >
                          {rep.fullContent}
                        </pre>
                        {rep.ownerReply && (
                          <div
                            style={{
                              marginTop: 8,
                              padding: '6px 10px',
                              borderRadius: 6,
                              background: '#eff6ff',
                              border: '1px solid #bfdbfe',
                              fontSize: 12,
                              color: '#1e3a8a',
                            }}
                          >
                            <Text strong>负责人回复与指示（G列）：</Text>
                            {rep.ownerReply}
                          </div>
                        )}
                      </div>
                    ))}
                  </Space>
                )}
              </Space>
            ),
          },
        ]}
      />
    </Modal>
  );
};
