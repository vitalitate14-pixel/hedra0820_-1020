import { useEffect, useState } from 'react';
import { Switch, Space, Typography, message, Select } from 'antd';

export default function BatchLoginSettings() {
  const [loading, setLoading] = useState(true);
  const [autoCloseOnSuccess, setAutoCloseOnSuccess] = useState(false);
  const [delaySec, setDelaySec] = useState(5);
  const [enableNoteWidget, setEnableNoteWidget] = useState(true);
  const [allowManualGoogleRecaptcha, setAllowManualGoogleRecaptcha] = useState(false);
  const [backgroundLogin, setBackgroundLogin] = useState(true);

  useEffect(() => {
    let mounted = true;
    window.db.Settings.getSettings()
      .then((settings: any) => {
        if (!mounted) return;
        setAutoCloseOnSuccess(!!settings?.autoCloseBrowserOnSuccess);
        setDelaySec(Number(settings?.autoCloseBrowserOnSuccessDelaySec) === 10 ? 10 : 5);
        setEnableNoteWidget(settings?.enableNoteWidget !== false);
        setAllowManualGoogleRecaptcha(!!settings?.allowManualGoogleRecaptcha);
        setBackgroundLogin(settings?.backgroundLogin !== false);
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
      <Space align="center">
        <Switch
          checked={enableNoteWidget}
          loading={loading}
          onChange={handleToggleNoteWidget}
        />
        <Typography.Text>打开浏览器时自动弹出置顶备注悬浮窗</Typography.Text>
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
