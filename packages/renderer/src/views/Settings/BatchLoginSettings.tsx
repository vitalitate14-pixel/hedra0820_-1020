import { useEffect, useState } from 'react';
import { Switch, Space, Typography, message, Select, Button, Tag, InputNumber } from 'antd';
import { useMiniSwitcher } from '@renderer/hooks/useMiniSwitcher';
import { IPC } from '@renderer/IPC';

interface FocusGuardStatus {
  supported: boolean;
  running: boolean;
  enabled: boolean;
  pausedUntil: number;
  protectedCount: number;
  interceptCount: number;
  rehideCount: number;
  allowCount: number;
  lastInterceptAt: number;
}

export default function BatchLoginSettings() {
  const miniSwitcher = useMiniSwitcher();
  const [loading, setLoading] = useState(true);
  const [autoCloseOnSuccess, setAutoCloseOnSuccess] = useState(false);
  const [delaySec, setDelaySec] = useState(5);
  const [maxConcurrentTasks, setMaxConcurrentTasks] = useState(2);
  const [enableNoteWidget, setEnableNoteWidget] = useState(true);
  const [allowManualGoogleRecaptcha, setAllowManualGoogleRecaptcha] = useState(false);
  const [backgroundLogin, setBackgroundLogin] = useState(true);
  const [focusGuardEnabled, setFocusGuardEnabled] = useState(true);
  const [guardStatus, setGuardStatus] = useState<FocusGuardStatus | null>(null);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      IPC.send('focusGuardStatus')
        .then((st) => { if (mounted) setGuardStatus(st); })
        .catch(() => { });
    };
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { mounted = false; clearInterval(timer); };
  }, []);

  useEffect(() => {
    let mounted = true;
    window.db.Settings.getSettings()
      .then((settings: any) => {
        if (!mounted) return;
        setAutoCloseOnSuccess(!!settings?.autoCloseBrowserOnSuccess);
        setDelaySec(Number(settings?.autoCloseBrowserOnSuccessDelaySec) === 10 ? 10 : 5);
        setMaxConcurrentTasks(Math.max(1, Math.min(20, Math.floor(Number(settings?.maxConcurrentTasks) || 2))));
        setEnableNoteWidget(settings?.enableNoteWidget !== false);
        setAllowManualGoogleRecaptcha(!!settings?.allowManualGoogleRecaptcha);
        setBackgroundLogin(settings?.backgroundLogin !== false);
        setFocusGuardEnabled(settings?.focusGuardEnabled !== false);
      })
      .catch(() => { })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => { mounted = false; };
  }, []);

  const handleToggle = async (checked: boolean) => {
    setAutoCloseOnSuccess(checked);
    try {
      await window.db.Settings.updateSettings({ autoCloseBrowserOnSuccess: checked } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(checked ? '已开启：登录成功自动关闭浏览器' : '已关闭：登录成功保留浏览器');
    } catch (error) {
      setAutoCloseOnSuccess((prev) => !prev);
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleToggleNoteWidget = async (checked: boolean) => {
    setEnableNoteWidget(checked);
    try {
      await window.db.Settings.updateSettings({ enableNoteWidget: checked } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(checked ? '已开启：打开浏览器时自动弹出置顶备注悬浮窗' : '已关闭：打开浏览器时不弹出备注悬浮窗');
    } catch (error) {
      setEnableNoteWidget((prev) => !prev);
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleDelayChange = async (value: number) => {
    setDelaySec(value);
    try {
      await window.db.Settings.updateSettings({ autoCloseBrowserOnSuccessDelaySec: value } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(`已设置：成功后 ${value} 秒自动关闭`);
    } catch (error) {
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleMaxConcurrentChange = async (value: number | null) => {
    const next = Math.max(1, Math.min(20, Math.floor(Number(value) || 2)));
    setMaxConcurrentTasks(next);
    try {
      await window.db.Settings.updateSettings({ maxConcurrentTasks: next } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(`已设置：批量任务同时最多运行 ${next} 个窗口（立即生效）`);
    } catch (error) {
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleManualGoogleRecaptchaToggle = async (checked: boolean) => {
    setAllowManualGoogleRecaptcha(checked);
    try {
      await window.db.Settings.updateSettings({ allowManualGoogleRecaptcha: checked } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(checked ? '已开启：人机验证时等待手动完成' : '已关闭：人机验证时直接判定失败');
    } catch (error) {
      setAllowManualGoogleRecaptcha((prev) => !prev);
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleBackgroundLoginToggle = async (checked: boolean) => {
    setBackgroundLogin(checked);
    try {
      await window.db.Settings.updateSettings({ backgroundLogin: checked } as any);
      try {
        window.dispatchEvent(new CustomEvent('APP_SETTINGS_UPDATED'));
      } catch { }
      message.success(checked ? '已开启：后台静默登录，不再抢占焦点' : '已关闭：登录时浏览器会切到前台');
    } catch (error) {
      setBackgroundLogin((prev) => !prev);
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handleFocusGuardToggle = async (checked: boolean) => {
    setFocusGuardEnabled(checked);
    try {
      await window.db.Settings.updateSettings({ focusGuardEnabled: checked } as any);
      message.success(checked ? '已开启：后台浏览器跳出来会被立即藏回去' : '已关闭焦点保护');
    } catch (error) {
      setFocusGuardEnabled((prev) => !prev);
      message.error((error as Error)?.message || '保存设置失败');
    }
  };

  const handlePauseGuard = async (minutes: number) => {
    try {
      const st = await IPC.send('focusGuardPause', minutes);
      setGuardStatus(st);
      message.success(minutes > 0 ? `已暂停焦点保护 ${minutes} 分钟` : '已恢复焦点保护');
    } catch (error) {
      message.error((error as Error)?.message || '操作失败');
    }
  };

  const pausedRemainMin = guardStatus?.pausedUntil
    ? Math.max(1, Math.ceil((guardStatus.pausedUntil - Date.now()) / 60000))
    : 0;

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space align="center">
        <Switch
          checked={backgroundLogin}
          loading={loading}
          onChange={handleBackgroundLoginToggle}
        />
        <Typography.Text>后台静默登录（不抢焦点，只有需要人工验证时才切到前台）</Typography.Text>
      </Space>
      {guardStatus?.supported !== false && (
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          <Space align="center" wrap>
            <Switch
              checked={focusGuardEnabled}
              loading={loading}
              onChange={handleFocusGuardToggle}
            />
            <Typography.Text>防止后台浏览器抢占焦点（后台运行的浏览器自己跳出来时，立即藏回去）</Typography.Text>
            {focusGuardEnabled && (
              pausedRemainMin > 0 ? (
                <Button size="small" type="primary" ghost onClick={() => handlePauseGuard(0)}>
                  已暂停（剩 {pausedRemainMin} 分钟）· 点击恢复
                </Button>
              ) : (
                <Button size="small" onClick={() => handlePauseGuard(10)}>
                  暂停保护 10 分钟
                </Button>
              )
            )}
          </Space>
          {focusGuardEnabled && guardStatus && (
            <Space size={6} wrap style={{ paddingLeft: 52 }}>
              <Tag color={guardStatus.running ? 'green' : 'red'}>{guardStatus.running ? '保护运行中' : '保护未运行'}</Tag>
              <Tag>正在保护 {guardStatus.protectedCount} 个后台浏览器</Tag>
              <Tag color="orange">已拦截抢焦点 {guardStatus.interceptCount} 次</Tag>
              <Tag color="blue">已藏回露出的窗口 {guardStatus.rehideCount} 次</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                在软件里点「切窗」、从 Dock 点 Chrome 图标或 Cmd+Tab 切过去的浏览器不受影响。
              </Typography.Text>
            </Space>
          )}
        </Space>
      )}
      <Space align="center">
        <Switch
          checked={enableNoteWidget}
          loading={loading}
          onChange={handleToggleNoteWidget}
        />
        <Typography.Text>打开浏览器时自动弹出置顶备注悬浮窗</Typography.Text>
      </Space>
      <Space align="center" wrap>
        <Switch
          checked={miniSwitcher.autoOpen}
          loading={loading}
          onChange={async (checked) => {
            await miniSwitcher.setAutoOpen(checked);
            message.success(checked ? '已开启：打开浏览器时自动弹出 Mini 悬浮窗' : '已关闭：默认不弹出 Mini 悬浮窗（可随时手动打开/关闭）');
          }}
        />
        <Typography.Text>打开浏览器时自动弹出 Mini 浏览器悬浮窗（默认关闭）</Typography.Text>
        <Button
          size="small"
          danger={miniSwitcher.open}
          onClick={() => miniSwitcher.toggleMini().catch((e) => message.error(String(e)))}
        >
          {miniSwitcher.open ? '✕ 手动关闭 Mini 窗' : '🌐 手动打开 Mini 窗'}
        </Button>
      </Space>
      <Space align="center">
        <Switch
          checked={allowManualGoogleRecaptcha}
          loading={loading}
          onChange={handleManualGoogleRecaptchaToggle}
        />
        <Typography.Text>Google 人机验证时保留浏览器，等待手动验证</Typography.Text>
      </Space>
      <Space align="center">
        <Typography.Text>批量任务同时运行窗口数（并发数）</Typography.Text>
        <InputNumber
          size="small"
          min={1}
          max={20}
          style={{ width: 84 }}
          value={maxConcurrentTasks}
          disabled={loading}
          onChange={handleMaxConcurrentChange}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          范围 1~20（默认 2），修改后立即生效；遇到人工验证时会自动暂停开新窗。
        </Typography.Text>
      </Space>
      <Space align="center">
        <Switch
          checked={autoCloseOnSuccess}
          loading={loading}
          onChange={handleToggle}
        />
        <Typography.Text>登录成功后自动关闭浏览器</Typography.Text>
      </Space>
      <Space align="center">
        <Typography.Text type="secondary">关闭延迟</Typography.Text>
        <Select
          size="small"
          style={{ width: 120 }}
          value={delaySec}
          disabled={!autoCloseOnSuccess || loading}
          options={[
            { label: '5 秒', value: 5 },
            { label: '10 秒', value: 10 },
          ]}
          onChange={handleDelayChange}
        />
      </Space>
      <Typography.Text type="secondary">
        成功必须进入目标页面后才算成功。开启后会在成功页停留 5 秒或 10 秒，再自动关闭。失败仍然会自动关闭。
      </Typography.Text>
    </Space>
  );
}
