import dayjs from 'dayjs';

export function formatVerifiedDate(lastVerifiedTimestamp?: number): string {
  const ts = Number(lastVerifiedTimestamp || 0);
  if (!ts) return '';
  return dayjs(ts).format('YYYY-MM-DD');
}

export function getAccountStatusLabel(status: string, lastVerifiedTimestamp?: number, logs?: string): string {
  if (status === 'success') {
    const verifiedDate = formatVerifiedDate(lastVerifiedTimestamp);
    return verifiedDate ? `可用-${verifiedDate}` : '未验证';
  }

  if (status === 'waiting' || status === 'running') return '验证中';
  if (status === 'waiting_for_action') return '待处理';
  if (status === 'error') {
    if (/少密码/.test(logs || '')) return '少密码';
    if (/账号已注销/.test(logs || '')) return '账号已注销';
    if (/密码错误|账号或者密码错误|密码.{0,60}(?:更改|不正确)|wrong password|password was changed/i.test(logs || '')) return '密码错误';
    if (/人机验证|人機驗證|reCAPTCHA/i.test(logs || '')) return '人机验证';
    if (/需要二维码验证|二维码验证|扫描二维码|扫码验证|scan.*qr/i.test(logs || '')) return '需要二维码验证';
    if (/手机验证|手机上确认|手机号|短信验证|phone verification/i.test(logs || '')) return '需要手机验证';
    return '登录失败';
  }
  return status || '等待中';
}

export function getAccountStatusTooltip(status: string, lastVerifiedTimestamp?: number, logs?: string): string | undefined {
  if (status === 'error') return logs || '登录失败';
  if (status !== 'success') return undefined;
  const ts = Number(lastVerifiedTimestamp || 0);
  if (!ts) return '尚无重新验证时间';
  return `最近验证时间：${dayjs(ts).format('YYYY-MM-DD HH:mm:ss')}`;
}
