import type { Page, Frame, BrowserContext } from 'playwright-core';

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

// 注意：绝不能自动点击 Chrome 右上角原生菜单/气泡中的「以 XX 的身份继续」！
// 网页端 Google/Gmail/Muse/Flow/Hedra 登录依靠网页 Cookie 即可，而点击 Chrome 原生「以 XX 的身份继续」会拉起
// Chrome 浏览器云同步模态子窗口（SigninViewController，448×392 圆角白框），在独立隔离配置目录中极易白屏卡死无法关闭。
export function watchChromeContinuePrompt(_pid: number | undefined): () => void {
  return () => {};
}
