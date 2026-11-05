import type { Page, Frame, BrowserContext } from 'playwright-core';
import { execFile } from 'child_process';

const OPTIONAL_HOSTS = ['accounts.google.com', 'myaccount.google.com', 'gds.google.com'];
// 账号语言可能是任意语种，跳过按钮和补充资料提示都需要多语言匹配。
const OPTIONAL_TEXT = new RegExp([
  // 中文
  '住址', '家庭地址', '居住地址', '添加辅助', '添加輔助', '辅助(?:邮箱|电子邮件|电话|手机)', '輔助(?:電子郵件|電話)',
  '(?:恢复|备用|找回)(?:邮箱|电子邮件|电话|手机)', '新增備援', '備援(?:電子郵件|電話)', '简化登录', '簡化登入',
  // English
  'home address', 'recovery (?:phone|email)', 'add (?:a )?recovery', 'simplify your sign-in',
  // 其他语言：辅助邮箱/电话、住址
  '再設定用の(?:メール|電話)', '自宅住所', '복구 (?:이메일|전화)', '집 주소',
  '(?:correo|teléfono) de recuperación', 'dirección (?:de casa|particular)',
  '(?:e-mail|telefone) de recuperação', 'endereço residencial',
  '(?:adresse e-mail|numéro de téléphone) de récupération', 'adresse (?:personnelle|du domicile)',
  'Wiederherstellungs(?:-E-Mail|telefonnummer|nummer)', 'Privatadresse',
  '(?:email|numero di telefono) di recupero', 'indirizzo di casa',
  'резервн(?:ый|ую|ого) (?:адрес|номер|электронн)', 'домашний адрес',
  '(?:email|số điện thoại) khôi phục', 'địa chỉ nhà',
  '(?:email|nomor telepon) pemulihan', 'alamat rumah',
  'kurtarma (?:e-postası|telefonu)', 'ev adresi',
].join('|'), 'i');
const SKIP_WORDS = [
  // 中文
  '跳过', '跳過', '略過', '暂不', '暫不', '暂时不要', '暫時不要', '以后再说', '以後再說', '稍后再说', '稍後再說', '稍后', '稍後',
  '不用了', '不，谢谢', '不，謝謝', '以后提醒我', '以後提醒我', '取消',
  // English
  'Skip', 'Not now', 'No thanks', 'No, thanks', 'Remind me later', 'Maybe later', 'Cancel',
  // 日本語 / 한국어
  'スキップ', '後で', '今はしない', 'キャンセル', '後で通知', '건너뛰기', '나중에', '나중에 하기', '취소',
  // Español / Português
  'Omitir', 'Saltar', 'Ahora no', 'No, gracias', 'Cancelar', 'Recordármelo más tarde',
  'Pular', 'Ignorar', 'Agora não', 'Não, obrigado', 'Lembrar mais tarde', 'Mais tarde',
  // Français / Deutsch / Italiano / Nederlands / Polski
  'Ignorer', 'Passer', 'Pas maintenant', 'Non merci', 'Annuler', 'Plus tard', 'Me le rappeler plus tard',
  'Überspringen', 'Nicht jetzt', 'Nein danke', 'Abbrechen', 'Später', 'Später erinnern',
  'Salta', 'Non ora', 'No grazie', 'Annulla', 'Ricordamelo più tardi',
  'Overslaan', 'Niet nu', 'Nee, bedankt', 'Annuleren', 'Pomiń', 'Nie teraz', 'Anuluj',
  // Русский / Українська
  'Пропустить', 'Не сейчас', 'Нет, спасибо', 'Отмена', 'Напомнить позже', 'Пропустити', 'Не зараз', 'Скасувати',
  // Tiếng Việt / Bahasa / Türkçe / ไทย / العربية / हिन्दी
  'Bỏ qua', 'Để sau', 'Không phải bây giờ', 'Hủy', 'Lewati', 'Lain kali', 'Nanti saja', 'Tidak sekarang', 'Batal', 'Langkau',
  'Atla', 'Şimdi değil', 'İptal', 'ข้าม', 'ไว้ทีหลัง', 'ไม่ใช่ตอนนี้', 'ยกเลิก', 'تخطي', 'ليس الآن', 'إلغاء',
  'छोड़ें', 'अभी नहीं', 'रद्द करें',
];
const SKIP_NAME = new RegExp(
  `^\\s*(?:${SKIP_WORDS.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*$`,
  'i',
);
const navigatingFrames = new WeakSet<Frame>();

/** 登录完成后才会出现的资料补充页，没有跳过按钮时可以直接离开。 */
function isPostLoginOptionalPage(parsed: URL): boolean {
  if (parsed.hostname === 'gds.google.com') return true;
  return parsed.hostname === 'myaccount.google.com' &&
    /^\/(?:u\/\d+\/)?(?:interstitials|signinoptions\/recovery-options-collection|recovery-options-collection)(?:\/|$)/.test(parsed.pathname);
}

export async function dismissGoogleOptionalPrompt(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await dismissOptionalPromptInFrame(frame)) return true;
  }
  return false;
}

/** 立即点击当前可见的“跳过/以后再说”类按钮，不做等待。 */
export async function clickGoogleSkipButton(page: Page): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await clickSkipInFrame(frame)) return true;
  }
  return false;
}

async function clickSkipInFrame(frame: Frame): Promise<boolean> {
  const candidates = frame.getByRole('button', { name: SKIP_NAME })
    .or(frame.getByRole('link', { name: SKIP_NAME }));
  const count = await candidates.count().catch(() => 0);
  for (let index = 0; index < count; index++) {
    const button = candidates.nth(index);
    if (!await button.isVisible().catch(() => false) || !await button.isEnabled().catch(() => false)) continue;
    try { await button.click({ timeout: 1500 }); return true; } catch { return false; }
  }
  return false;
}

async function dismissOptionalPromptInFrame(page: Frame): Promise<boolean> {
  const url = page.url();
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (!OPTIONAL_HOSTS.includes(parsed.hostname)) return false;
  // 验证身份和输入验证码页面不属于可选资料补充。
  if (parsed.pathname.includes('/challenge/')) return false;
  const postLogin = isPostLoginOptionalPage(parsed);
  if (!postLogin && !parsed.pathname.includes('/speedbump')) {
    const text = await page.locator('body').innerText({ timeout: 1000 }).catch(() => '');
    if (!OPTIONAL_TEXT.test(text)) return false;
  }
  if (await clickSkipInFrame(page)) return true;
  if (!postLogin || page.parentFrame() || navigatingFrames.has(page)) return false;

  // 按钮文案/布局经常变化；这些页面都在登录完成后出现，直接回到 continue 地址即可跳过。
  let target = 'https://myaccount.google.com/';
  try {
    const next = new URL(parsed.searchParams.get('continue') || '');
    if (next.protocol === 'https:' && /(?:^|\.)google\.com$/.test(next.hostname) &&
        next.hostname !== 'gds.google.com' && !isPostLoginOptionalPage(next)) {
      target = next.href;
    }
  } catch { /* 使用账号中心 */ }
  navigatingFrames.add(page);
  try {
    await page.goto(target, { waitUntil: 'commit', timeout: 15_000 });
    return true;
  } catch {
    return false;
  } finally {
    navigatingFrames.delete(page);
  }
}

// 补充资料可能在登录完成后或另一个标签页内出现，持续检查整个浏览器会话。
export function watchGoogleOptionalPrompts(context: BrowserContext): () => void {
  let busy = false;
  let stopped = false;
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      for (const page of context.pages()) {
        if (stopped) break;
        if (!page.isClosed()) await dismissGoogleOptionalPrompt(page).catch(() => false);
      }
    } finally { busy = false; }
  }, 1000);
  timer.unref();
  const stop = () => { stopped = true; clearInterval(timer); };
  context.once('close', stop);
  return stop;
}

// Chrome 的账号弹窗（“定制您的专属 Chrome / 以 XX 的身份继续”）属于原生 UI，网页 DOM 无法点击。
// 只检查本次启动的进程，并跳过网页内容区域，否则遍历整页无障碍树会非常慢并超时。
const CHROME_CONTINUE_LABELS = [
  '的身份继续', '的身分繼續', '身份繼續', 'Continue as ', 'として続行', '(으)로 계속', '으로 계속', '로 계속',
  'Continuar como', 'Continuer en tant que', 'Weiter als', 'Continua come', 'Doorgaan als',
  'Продолжить как', 'Tiếp tục với tư cách', 'Lanjutkan sebagai', 'olarak devam',
];

export function watchChromeContinuePrompt(pid: number | undefined): () => void {
  if (process.platform !== 'darwin' || !pid) return () => {};
  let busy = false;
  let stopped = false;
  const labelCondition = CHROME_CONTINUE_LABELS
    .map(label => `t contains "${label.replace(/"/g, '\\"')}"`)
    .join(' or ');
  const script = `
on isContinueButton(el)
  set t to ""
  tell application "System Events"
    try
      set t to t & (name of el as text)
    end try
    try
      set t to t & " " & (description of el as text)
    end try
    try
      set t to t & " " & (title of el as text)
    end try
  end tell
  if ${labelCondition} then return true
  return false
end isContinueButton

on findButton(el, depth)
  if depth > 12 then return false
  tell application "System Events"
    try
      set r to role of el
    on error
      return false
    end try
    if r is "AXWebArea" then return false
    if r is "AXButton" then
      if my isContinueButton(el) then
        click el
        return true
      end if
      return false
    end if
    try
      set kids to UI elements of el
    on error
      return false
    end try
  end tell
  repeat with k in kids
    if my findButton(k, depth + 1) then return true
  end repeat
  return false
end findButton

tell application "System Events"
  set matches to every process whose unix id is ${pid}
  if (count of matches) is 0 then return "noproc"
  set targets to {}
  repeat with w in (windows of item 1 of matches)
    set sr to ""
    set ww to 0
    try
      set sr to subrole of w
    end try
    try
      set winSize to size of w
      set ww to item 1 of winSize
    end try
    set wn to ""
    try
      set wn to name of w as text
    end try
    -- 弹窗是独立的小窗口；浏览器主窗口（标题含“ - Google Chrome”）内容很多，遍历会超时。
    set isBrowserWindow to (wn contains " - Google Chrome" or wn contains " - Chromium")
    if sr is not "AXStandardWindow" or (ww < 720 and not isBrowserWindow) then set end of targets to contents of w
  end repeat
end tell
repeat with w in targets
  if my findButton(w, 0) then return "clicked"
end repeat
return ""`;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 10_000 }, (error, stdout) => {
      busy = false;
      if (String(stdout).trim() === 'clicked') {
        console.log('[Chrome账号弹窗] 已自动点击“以…身份继续”');
      }
      if (!error) return;
      // 只有未授予辅助功能权限时才停止，避免持续触发系统权限提示；超时等临时错误继续重试。
      if (/-1719|-25211|-1743|assistive|辅助|輔助|not allowed/i.test(error.message)) {
        stopped = true;
        clearInterval(timer);
        console.warn('[Chrome账号弹窗] 自动点击不可用，请在 系统设置→隐私与安全性→辅助功能 中允许本应用:', error.message);
      }
    });
  }, 2000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
