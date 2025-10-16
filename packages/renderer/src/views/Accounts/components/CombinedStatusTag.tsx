import React from 'react';

type AccountStatus = 'waiting' | 'running' | 'waiting_for_action' | 'error' | 'success';

interface CombinedStatusTagProps {
  status: AccountStatus;
  label: string;
  opened: boolean;
}

const CombinedStatusTagComponent: React.FC<CombinedStatusTagProps> = ({ status, label, opened }) => {
  const text = `${label || status} · ${opened ? '✅已打开✅' : '未打开'}`;
  let cls = 'status-tag status-default';

  if (status === 'success' && opened) cls = 'status-tag status-success-open';
  else if (status === 'success') cls = 'status-tag status-success';
  else if (status === 'error') cls = 'status-tag status-error';
  else if (status === 'running') cls = 'status-tag status-running';
  else if (status === 'waiting_for_action') cls = 'status-tag status-waiting';

  return (
    <span className={cls} title="账号运行状态">
      {text}
    </span>
  );
};

const CombinedStatusTag = React.memo(
  CombinedStatusTagComponent,
  (prev, next) =>
    prev.status === next.status &&
    prev.label === next.label &&
    prev.opened === next.opened,
);

CombinedStatusTag.displayName = 'CombinedStatusTag';

export default CombinedStatusTag;

