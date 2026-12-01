import { memo, useEffect, useState } from 'react';
import { Input, Space, Button, message, Modal } from 'antd';
import { IPC } from '@renderer/IPC';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
}

const STATUS_LABELS: Record<string, string> = {
  success: '已清理',
  skipped: '无需清理',
  failed: '失败',
  partial_failed: '部分占用跳过',
};

const BaseDataPath = memo(() => {
  const [path, setPath] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();

  useEffect(() => {
    IPC.send('getBaseDataPath')
      .then(res => setPath(res || ''))
      .catch(() => { });
  }, []);

  const handleCleanCache = () => {
    Modal.confirm({
      title: '确认一键清理所有账号浏览器缓存？',
      width: 480,
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          <div>仅清理以下 <strong>100% 纯临时缓存/日志目录</strong>：</div>
          <div style={{ color: '#475569', fontSize: 12, margin: '4px 0 8px' }}>
            <code>Cache</code>、<code>Code Cache</code>、<code>GPUCache</code>、<code>GPUPersistentCache</code>、<code>Crashpad</code>、<code>optimization_guide_model_store</code>
          </div>
          <div style={{ color: '#15803d', fontWeight: 500 }}>
            ✓ 绝不触碰账号密码、Cookie、网站登录状态、书签与已安装插件。
          </div>
          <div style={{ color: '#64748b', fontSize: 12, marginTop: 4 }}>
            提示：正在打开中的浏览器窗口会因文件占用自动跳过，建议先关闭窗口以释放最大空间。
          </div>
        </div>
      ),
      okText: '开始清理',
      cancelText: '取消',
      onOk: async () => {
        setCleaning(true);
        try {
          const res = await IPC.send('cleanAllAccounts', { clearAll: true });
          const parts = Object.entries(STATUS_LABELS)
            .map(([key, label]) => {
              const count = res?.statistics?.[key];
              return count ? `${label} ${count} 个` : '';
            })
            .filter(Boolean);
          parts.push(`共释放 ${formatBytes(res?.size || 0)}`);

          Modal.info({
            title: '缓存清理完成',
            width: 460,
            content: (
              <div style={{ fontSize: 13, lineHeight: 1.7 }}>
                <div>共扫描 {res?.scannedCount || 0} 个账号目录：{parts.join('，')}</div>
                {res?.failedNames && res.failedNames.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <div style={{ color: '#d97706', fontSize: 12 }}>
                      以下目录部分文件被占用跳过（通常是因为对应浏览器正开着）：
                    </div>
                    <div
                      style={{
                        marginTop: 4,
                        maxHeight: 140,
                        overflowY: 'auto',
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: '#f8fafc',
                        border: '1px solid #e2e8f0',
                        fontSize: 12,
                        fontFamily: 'monospace',
                      }}
                    >
                      {res.failedNames.map((name) => (
                        <div key={name}>{name}</div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ),
          });
        } catch (e: any) {
          messageApi.error('清理缓存失败：' + (e?.message || String(e)));
        } finally {
          setCleaning(false);
        }
      },
    });
  };

  return (
    <>
      {contextHolder}
      <Space direction="vertical" style={{ width: '100%' }} size={10}>
        <Space.Compact style={{ width: '100%' }}>
          <Input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="选择或输入基础数据存储路径"
          />
          <Button
            className="btn-plain btn-compact"
            onClick={async () => {
              const r = await IPC.send('pickBaseDataPath');
              if (r?.ok) { setPath(r.path); messageApi.success('已选择：' + r.path); }
              else if (!r?.canceled) { messageApi.error(r?.error || '选择失败'); }
            }}
          >
            选择文件夹
          </Button>
          <Button
            type="primary"
            className="btn-compact"
            onClick={async () => {
              const r = await IPC.send('setBaseDataPath', { path });
              if (r?.ok) messageApi.success('已保存');
              else messageApi.error(r?.error || '保存失败');
            }}
          >
            保存路径
          </Button>
        </Space.Compact>

        <Space align="center" wrap>
          <Button
            className="btn-plain btn-compact"
            loading={cleaning}
            onClick={handleCleanCache}
          >
            一键清理所有账号缓存
          </Button>
          <span className="text-subtle" style={{ fontSize: 12 }}>
            仅删临时缓存/日志/模型包，不删账号密码、Cookie、登录态与插件
          </span>
        </Space>
      </Space>
    </>
  );
});

export default BaseDataPath;