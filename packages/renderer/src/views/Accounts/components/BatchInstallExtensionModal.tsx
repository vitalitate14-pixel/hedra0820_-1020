import React, { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Input, InputNumber, Modal, Progress, Space, Tag, Typography } from 'antd';
import { Icon } from '@iconify/react';
import type {
  BatchInstallExtensionProgress,
  BatchInstallExtensionSummary,
} from '@main/modules/ChromeExtensionBatchInstaller';

const STORAGE_PATH_KEY = 'hedra_batch_install_ext_path_v1';
const STORAGE_DIRECT_KEY = 'hedra_batch_install_ext_direct_v1';
const STORAGE_CONCURRENCY_KEY = 'hedra_batch_install_ext_concurrency_v1';
const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
const DEFAULT_EXT_PATH = IS_MAC ? '/Volumes/jw/代码/FlowCue插件/FlowCue/extension' : '';

interface BatchInstallExtensionModalProps {
  open: boolean;
  onClose: () => void;
  selectedIds: number[];
  IPC: any;
  msg: any;
  onFinished?: () => void;
}

export const BatchInstallExtensionModal: React.FC<BatchInstallExtensionModalProps> = ({
  open,
  onClose,
  selectedIds,
  IPC,
  msg,
  onFinished,
}) => {
  const [extensionPath, setExtensionPath] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_PATH_KEY) || DEFAULT_EXT_PATH;
    } catch {
      return DEFAULT_EXT_PATH;
    }
  });
  const [directConfirm, setDirectConfirm] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_DIRECT_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [concurrency, setConcurrency] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_CONCURRENCY_KEY));
      return Number.isInteger(saved) && saved >= 1 && saved <= 10 ? saved : 3;
    } catch {
      return 3;
    }
  });
  const [extMeta, setExtMeta] = useState<{ name?: string; version?: string }>({});
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<BatchInstallExtensionProgress | null>(null);
  const [summary, setSummary] = useState<BatchInstallExtensionSummary | null>(null);

  useEffect(() => {
    if (!open) return;
    let timer: any = null;
    const poll = async () => {
      try {
        const p = await IPC.send('getBatchInstallExtensionProgress');
        if (p) {
          setProgress(p);
          if (p.running) setRunning(true);
        }
      } catch {}
    };
    void poll();
    if (running) {
      timer = setInterval(poll, 800);
    }
    return () => {
      if (timer) clearInterval(timer);
    };
  }, [open, running, IPC]);

  const handlePathChange = (val: string) => {
    setExtensionPath(val);
    try {
      localStorage.setItem(STORAGE_PATH_KEY, val);
    } catch {}
  };

  const handleDirectChange = (checked: boolean) => {
    setDirectConfirm(checked);
    try {
      localStorage.setItem(STORAGE_DIRECT_KEY, checked ? '1' : '0');
    } catch {}
  };

  const handleConcurrencyChange = (val: number | null) => {
    const next = Math.max(1, Math.min(10, Number(val) || 3));
    setConcurrency(next);
    try {
      localStorage.setItem(STORAGE_CONCURRENCY_KEY, String(next));
    } catch {}
  };

  const handlePickDir = async () => {
    try {
      const res = await IPC.send('pickUnpackedExtensionDir', extensionPath);
      if (res?.canceled) return;
      if (res?.error) {
        msg.error(res.error);
        return;
      }
      if (res?.path) {
        handlePathChange(res.path);
        setExtMeta({ name: res.name, version: res.version });
        msg.success(`已选定插件：${res.name || res.path}${res.version ? ` v${res.version}` : ''}`);
      }
    } catch (e: any) {
      msg.error(`选择目录失败：${e?.message || e}`);
    }
  };

  const handleStart = async () => {
    if (!selectedIds.length) {
      msg.warning('请先在账号列表中勾选要安装插件的账号');
      return;
    }
    if (!directConfirm && !extensionPath.trim()) {
      msg.warning('请先选择插件目录（含 manifest.json）');
      return;
    }
    setSummary(null);
    setRunning(true);
    try {
      const res: BatchInstallExtensionSummary = await IPC.send('batchInstallUnpackedExtensionByIDs', selectedIds, {
        extensionPath: extensionPath.trim(),
        directConfirmDefaultDir: directConfirm,
        concurrency,
      });
      setSummary(res);
      const finalP = await IPC.send('getBatchInstallExtensionProgress').catch(() => null);
      if (finalP) setProgress(finalP);
      if (res.stopped) {
        msg.warning(`已停止：新安装 ${res.installed}，已装跳过 ${res.alreadyInstalled}，失败 ${res.failed}`);
      } else if (res.failed > 0) {
        msg.warning(`安装完成：新安装 ${res.installed}，已装跳过 ${res.alreadyInstalled}，失败 ${res.failed}`, 6);
      } else {
        msg.success(`全部完成：新安装 ${res.installed} 个，原本已装跳过 ${res.alreadyInstalled} 个`, 5);
      }
      onFinished?.();
    } catch (e: any) {
      msg.error(`批量安装插件失败：${e?.message || e}`);
    } finally {
      setRunning(false);
    }
  };

  const handleStop = async () => {
    try {
      await IPC.send('stopBatchInstallUnpackedExtension');
      msg.info('已发送停止指令，当前账号收尾后将停止');
    } catch {}
  };

  const pct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <Modal
      open={open}
      onCancel={() => {
        if (running) {
          msg.info('任务正在后台运行中，你可以随时重新点「批量装插件」查看进度或停止');
        }
        onClose();
      }}
      title={
        <Space size={8}>
          <Icon icon="mdi:puzzle-plus-outline" width={20} style={{ color: '#7c3aed' }} />
          <span>批量永久安装 Chrome 插件（已勾选 {selectedIds.length} 个账号）</span>
        </Space>
      }
      width={620}
      footer={
        <Space>
          {running ? (
            <Button danger icon={<Icon icon="mdi:stop-circle-outline" width={16} />} onClick={handleStop}>
              停止安装
            </Button>
          ) : (
            <Button onClick={onClose}>关闭</Button>
          )}
          <Button
            type="primary"
            loading={running}
            disabled={!selectedIds.length}
            icon={<Icon icon="mdi:play-circle-outline" width={16} />}
            onClick={handleStart}
          >
            {running ? '正在批量安装…' : `开始安装 (${selectedIds.length} 个账号)`}
          </Button>
        </Space>
      }
    >
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <Alert
          type="info"
          showIcon
          message="自动开启开发者模式 ＋ 原生加载已解压扩展（重启 Chrome 不掉），已装过该插件的账号自动秒跳过。"
          description="安装过程中会逐个拉起 Chrome 窗口并自动操作目录确认弹窗，运行期间请尽量不要操作鼠标键盘和剪贴板。"
        />

        <div>
          <div style={{ marginBottom: 6, fontWeight: 500 }}>
            插件目录（含 manifest.json）
            {extMeta.name && (
              <Tag color="purple" style={{ marginLeft: 8 }}>
                {extMeta.name}{extMeta.version ? ` v${extMeta.version}` : ''}
              </Tag>
            )}
          </div>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              value={extensionPath}
              onChange={(e) => handlePathChange(e.target.value)}
              disabled={running}
              placeholder={IS_MAC ? '例如：/Volumes/jw/代码/FlowCue插件/FlowCue/extension' : '例如：D:\\Extensions\\FlowCue\\extension'}
            />
            <Button disabled={running} onClick={handlePickDir} icon={<Icon icon="mdi:folder-open-outline" width={16} />}>
              选择目录
            </Button>
          </Space.Compact>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <Space size={8} align="center">
            <span style={{ fontWeight: 500 }}>同时打开窗口数（滑窗并发）：</span>
            <InputNumber
              min={1}
              max={10}
              value={concurrency}
              disabled={running}
              onChange={handleConcurrencyChange}
              style={{ width: 72 }}
            />
            <span style={{ fontSize: 12, color: '#64748b' }}>装好一个自动关窗补开下一个（推荐 3～5）</span>
          </Space>
        </div>

        <div>
          <Checkbox
            checked={directConfirm}
            disabled={running}
            onChange={(e) => handleDirectChange(e.target.checked)}
          >
            跳过粘贴路径，弹窗打开后直接点「选择」（仅当各账号弹窗默认目录已经是目标插件目录时勾选，速度更快）
          </Checkbox>
        </div>

        {(running || progress) && progress && (
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 13 }}>
              <span>
                进度：<strong>{progress.done} / {progress.total}</strong>
                {progress.running && (
                  <span style={{ color: '#64748b', marginLeft: 8 }}>
                    并发中 ({progress.activeEmails?.length || 0}/{progress.concurrency || concurrency})
                  </span>
                )}
              </span>
              <Space size={6}>
                <Tag color="success">新装 {progress.installed}</Tag>
                <Tag color="default">跳过 {progress.alreadyInstalled}</Tag>
                {progress.failed > 0 && <Tag color="error">失败 {progress.failed}</Tag>}
              </Space>
            </div>
            <Progress percent={pct} status={progress.running ? 'active' : progress.failed > 0 ? 'exception' : 'success'} />
            {progress.running && progress.activeEmails?.length > 0 && (
              <div style={{ marginTop: 6, fontSize: 12, color: '#475569' }}>
                正在处理：{progress.activeEmails.join(' ｜ ')}
              </div>
            )}
          </div>
        )}

        {summary && summary.errors.length > 0 && (
          <div style={{ maxHeight: 160, overflowY: 'auto', background: '#fff1f2', border: '1px solid #fecdd3', borderRadius: 8, padding: 10 }}>
            <div style={{ fontWeight: 600, color: '#be123c', marginBottom: 4 }}>失败明细（{summary.errors.length} 个）：</div>
            {summary.errors.map((err, idx) => (
              <div key={idx} style={{ fontSize: 12, color: '#881337', lineHeight: 1.6 }}>
                <Typography.Text code>{err.email}</Typography.Text>：{err.error}
              </div>
            ))}
          </div>
        )}
      </Space>
    </Modal>
  );
};
