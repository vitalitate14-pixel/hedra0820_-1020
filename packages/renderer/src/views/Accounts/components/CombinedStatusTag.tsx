import React from 'react';
import dayjs from 'dayjs';
import { Tooltip } from 'antd';
import { getAccountStatusTooltip } from '../utils/statusDisplay';

type AccountStatus = 'waiting' | 'running' | 'waiting_for_action' | 'error' | 'success';

interface CombinedStatusTagProps {
  status: AccountStatus;
  label: string;
  logs?: string;
  lastVerifiedTimestamp?: number;
  opened: boolean;
  currentGroup: string;
  lastOpenTimeByGroup?: Record<string, number>;
  runningGroups?: string[];
  showRunStatus?: boolean;
  showOpenStatus?: boolean;
  showLastRunTime?: boolean;
}

const CombinedStatusTagComponent: React.FC<CombinedStatusTagProps> = ({
  status,
  label,
  logs,
  lastVerifiedTimestamp,
  opened,
  currentGroup,
  lastOpenTimeByGroup,
  runningGroups,
  showRunStatus = true,
  showOpenStatus = true,
  showLastRunTime = true
}) => {
  let statusCls = 'status-tag status-default';

  if (status === 'success') statusCls = 'status-tag status-success';
  else if (status === 'error') statusCls = 'status-tag status-error';
  else if (status === 'running') statusCls = 'status-tag status-running';
  else if (status === 'waiting_for_action') statusCls = 'status-tag status-waiting';

  // 获取当前分组的最后打开时间
  const groupOpenTime = lastOpenTimeByGroup?.[currentGroup];

  // 判断是否是"本组正在运行"
  let isCurrentlyRunningInThisGroup = false;

  if (runningGroups && runningGroups.length > 0) {
    // 优先使用 runningGroups (支持多组同时显示运行)
    isCurrentlyRunningInThisGroup = opened && runningGroups.includes(currentGroup);
  } else {
    // 降级策略：如果 runningGroups 数据缺失 (旧数据/同步延迟)，使用时间判断
    // 缺点：只能显示最近一次打开的分组为运行中
    const allTimes = lastOpenTimeByGroup ? Object.values(lastOpenTimeByGroup) : [];
    const maxOpenTime = allTimes.length ? Math.max(...allTimes) : 0;
    isCurrentlyRunningInThisGroup = opened && !!groupOpenTime && (groupOpenTime === maxOpenTime);
  }

  // 生成运行状态文本
  let runStatusText = '';
  if (opened) {
    if (isCurrentlyRunningInThisGroup) {
      runStatusText = '本组正在运行';
    } else if (groupOpenTime) {
      runStatusText = `本组上次运行: ${dayjs(groupOpenTime).fromNow()}`;
    } else {
      runStatusText = '本组上次运行: 从未';
    }
  } else {
    if (groupOpenTime) {
      runStatusText = `上次运行: ${dayjs(groupOpenTime).fromNow()}`;
    } else {
      runStatusText = '上次运行: 从未';
    }
  }

  const otherRunningGroups = (runningGroups || []).filter((g) => g && g !== currentGroup);
  const runStatusTooltip = isCurrentlyRunningInThisGroup
    ? (otherRunningGroups.length ? `同时运行分组：${otherRunningGroups.join('、')}` : '无其他分组运行')
    : undefined;
  const statusTooltip = getAccountStatusTooltip(status, lastVerifiedTimestamp, logs);

  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
      {/* 1. 状态标签 */}
      {showRunStatus && (
        <Tooltip title={statusTooltip}>
          <span className={statusCls} title="账号运行状态" style={{
            minWidth: '64px',
            textAlign: 'center',
            display: 'inline-block'
          }}>
            {label || status}
          </span>
        </Tooltip>
      )}

      {/* 2. 全局打开状态 */}
      {showOpenStatus && (
        <span style={{
          fontSize: '12px',
          color: opened ? '#52c41a' : '#666',
          whiteSpace: 'nowrap',
          border: '1px solid',
          borderColor: opened ? '#52c41a' : '#d9d9d9',
          borderRadius: '4px',
          padding: '2px 8px',
          backgroundColor: opened ? '#f6ffed' : '#fafafa',
          minWidth: '60px',
          textAlign: 'center',
          display: 'inline-block'
        }}>
          {opened ? '已打开' : '未打开'}
        </span>
      )}

      {/* 3. 本组运行时间 */}
      {showLastRunTime && (
        <Tooltip title={runStatusTooltip}>
          <span style={{
            fontSize: '12px',
            color: isCurrentlyRunningInThisGroup ? '#52c41a' : '#666',
            whiteSpace: 'nowrap',
            border: '1px solid',
            borderColor: isCurrentlyRunningInThisGroup ? '#52c41a' : '#d9d9d9',
            borderRadius: '4px',
            padding: '2px 8px',
            backgroundColor: isCurrentlyRunningInThisGroup ? '#f6ffed' : '#fafafa',
            minWidth: '140px',
            textAlign: 'center',
            display: 'inline-block'
          }}>
            {runStatusText}
          </span>
        </Tooltip>
      )}
    </span>
  );
};

const CombinedStatusTag = React.memo(
  CombinedStatusTagComponent,
  (prev, next) =>
    prev.status === next.status &&
    prev.label === next.label &&
    prev.logs === next.logs &&
    prev.lastVerifiedTimestamp === next.lastVerifiedTimestamp &&
    prev.opened === next.opened &&
    prev.currentGroup === next.currentGroup &&
    JSON.stringify(prev.lastOpenTimeByGroup) === JSON.stringify(next.lastOpenTimeByGroup) &&
    JSON.stringify(prev.runningGroups) === JSON.stringify(next.runningGroups) &&
    prev.showRunStatus === next.showRunStatus &&
    prev.showOpenStatus === next.showOpenStatus &&
    prev.showLastRunTime === next.showLastRunTime
);

CombinedStatusTag.displayName = 'CombinedStatusTag';

export default CombinedStatusTag;
