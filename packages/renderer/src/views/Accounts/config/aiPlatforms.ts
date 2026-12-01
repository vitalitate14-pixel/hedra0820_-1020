export type RunIconSource =
  | { type: 'iconify'; name: string; color?: string }
  | { type: 'image'; src: string; alt: string };

export interface AiPlatformItem {
  id: string;
  name: string;
  /** 底部快捷栏的简短展示名 */
  shortName: string;
  note: string;
  icon: RunIconSource;
  googleRunType?: string;
  emailRunType?: string;
  defaultPinned?: boolean;
}

const flowIconUrl = new URL('../../../assets/icons/Flow.ico', import.meta.url).href;
const runninghubIconUrl = new URL('../../../assets/icons/runninghub.ico', import.meta.url).href;
const chatgptIconUrl = new URL('../../../assets/icons/chatgpt.png', import.meta.url).href;
const dreaminaIconUrl = new URL('../../../assets/icons/dreamina.ico', import.meta.url).href;
const hedraIconUrl = new URL('../../../assets/icons/hedra.ico', import.meta.url).href;
const heygenIconUrl = new URL('../../../assets/icons/heygen.ico', import.meta.url).href;
const hailuoIconUrl = new URL('../../../assets/icons/hailuo.jpg', import.meta.url).href;
const grokIconUrl = new URL('../../../assets/icons/grok.jpg', import.meta.url).href;
const klingIconUrl = new URL('../../../assets/icons/kling.ico', import.meta.url).href;
const minimaxAudioIconUrl = new URL('../../../assets/icons/minimax_audio.ico', import.meta.url).href;
const elevenlabsIconUrl = new URL('../../../assets/icons/elevenlabs.ico', import.meta.url).href;
const viduIconUrl = new URL('../../../assets/icons/vidu.png', import.meta.url).href;
const pixverseIconUrl = new URL('../../../assets/icons/pixverse.png', import.meta.url).href;
const byteplusIconUrl = new URL('../../../assets/icons/byteplus.png', import.meta.url).href;
const runwayIconUrl = new URL('../../../assets/icons/runway.ico', import.meta.url).href;
const colossyanIconUrl = new URL('../../../assets/icons/colossyan.png', import.meta.url).href;
const leonardoIconUrl = new URL('../../../assets/icons/leonardo.ico', import.meta.url).href;

export const AI_PLATFORMS: AiPlatformItem[] = [
  // 默认外显 5 个：Flow · RH · Dola · GPT · 即梦
  {
    id: 'flow',
    name: 'Flow',
    shortName: 'Flow',
    note: 'Google Flow 视频',
    icon: { type: 'image', src: flowIconUrl, alt: 'Flow' },
    googleRunType: 'flow',
    defaultPinned: true,
  },
  {
    id: 'runninghub',
    name: 'RunningHub',
    shortName: 'RH',
    note: '谷歌自动领积分 / 邮箱注册',
    icon: { type: 'image', src: runninghubIconUrl, alt: 'RunningHub' },
    googleRunType: 'runninghub_G',
    emailRunType: 'runninghub',
    defaultPinned: true,
  },
  {
    id: 'dola',
    name: 'Dola',
    shortName: 'Dola',
    note: 'Seedance 2.5 / 2.0',
    icon: { type: 'iconify', name: 'mdi:movie-open-star-outline', color: '#7c3aed' },
    googleRunType: 'dola_G',
    defaultPinned: true,
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    shortName: 'GPT',
    note: 'OpenAI 账号登录/注册',
    icon: { type: 'image', src: chatgptIconUrl, alt: 'ChatGPT' },
    googleRunType: 'chatgpt_G',
    emailRunType: 'chatgpt',
    defaultPinned: true,
  },
  {
    id: 'dreamina',
    name: '即梦 Dreamina',
    shortName: '即梦',
    note: '即梦国际版',
    icon: { type: 'image', src: dreaminaIconUrl, alt: 'Dreamina' },
    googleRunType: 'dreamina_G',
    emailRunType: 'dreamina',
    defaultPinned: true,
  },
  // 其余 13 个 AI 平台
  {
    id: 'hedra',
    name: 'Hedra',
    shortName: 'Hedra',
    note: '谷歌 / 子邮箱注册',
    icon: { type: 'image', src: hedraIconUrl, alt: 'Hedra' },
    googleRunType: 'google',
    emailRunType: 'email',
  },
  {
    id: 'heygen',
    name: 'HeyGen',
    shortName: 'HeyGen',
    note: '邮箱支持 Outlook 自动收码',
    icon: { type: 'image', src: heygenIconUrl, alt: 'HeyGen' },
    googleRunType: 'heygen',
    emailRunType: 'heygen_email',
  },
  {
    id: 'hailuo',
    name: 'Hailuo 海螺',
    shortName: '海螺',
    note: '海螺国际版',
    icon: { type: 'image', src: hailuoIconUrl, alt: 'Hailuo' },
    googleRunType: 'hailuo_G',
  },
  {
    id: 'grok',
    name: 'Grok',
    shortName: 'Grok',
    note: 'x.ai 邮箱注册 / 谷歌登录',
    icon: { type: 'image', src: grokIconUrl, alt: 'Grok' },
    googleRunType: 'grok_G',
    emailRunType: 'grok',
  },
  {
    id: 'kling',
    name: 'Kling 可灵',
    shortName: 'Kling',
    note: '可灵国际版（自动填问卷）',
    icon: { type: 'image', src: klingIconUrl, alt: 'Kling' },
    googleRunType: 'kling_G',
  },
  {
    id: 'minimax_audio',
    name: 'MiniMax Audio',
    shortName: 'MiniMax',
    note: 'MiniMax 语音平台',
    icon: { type: 'image', src: minimaxAudioIconUrl, alt: 'MiniMax Audio' },
    googleRunType: 'minimax_audio_G',
  },
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    shortName: 'ElevenLabs',
    note: '自动过 Onboarding',
    icon: { type: 'image', src: elevenlabsIconUrl, alt: 'ElevenLabs' },
    googleRunType: 'elevenlabs_G',
    emailRunType: 'elevenlabs',
  },
  {
    id: 'vidu',
    name: 'Vidu',
    shortName: 'Vidu',
    note: '生数视频（自动关弹窗）',
    icon: { type: 'image', src: viduIconUrl, alt: 'Vidu' },
    googleRunType: 'vidu_G',
    emailRunType: 'vidu',
  },
  {
    id: 'pixverse',
    name: 'PixVerse',
    shortName: 'PixVerse',
    note: '支持邮箱注册/登录',
    icon: { type: 'image', src: pixverseIconUrl, alt: 'PixVerse' },
    googleRunType: 'pixverse_G',
    emailRunType: 'pixverse',
  },
  {
    id: 'byteplus',
    name: 'BytePlus',
    shortName: 'BytePlus',
    note: 'Seedance 1.5 Pro',
    icon: { type: 'image', src: byteplusIconUrl, alt: 'BytePlus' },
    googleRunType: 'byteplus_G',
    emailRunType: 'byteplus',
  },
  {
    id: 'runway',
    name: 'Runway',
    shortName: 'Runway',
    note: '支持邮箱注册/登录',
    icon: { type: 'image', src: runwayIconUrl, alt: 'Runway' },
    googleRunType: 'runway_G',
    emailRunType: 'runway',
  },
  {
    id: 'colossyan',
    name: 'Colossyan',
    shortName: 'Colossyan',
    note: '自动填姓名与引导',
    icon: { type: 'image', src: colossyanIconUrl, alt: 'Colossyan' },
    googleRunType: 'colossyan_G',
    emailRunType: 'colossyan',
  },
  {
    id: 'leonardo',
    name: 'Leonardo',
    shortName: 'Leonardo',
    note: '生图与放大器',
    icon: { type: 'image', src: leonardoIconUrl, alt: 'Leonardo' },
    googleRunType: 'leonardo_G',
    emailRunType: 'leonardo',
  },
];

export const AI_EXTRA_RUN_CONFIG = {
  heygen_email: {
    label: 'HeyGen - 邮箱登录',
    shortLabel: 'HeyGen·邮箱',
    tooltip: 'HeyGen 普通邮箱登录（Outlook 自动先登邮箱收码）',
    icon: { type: 'image', src: heygenIconUrl, alt: 'HeyGen' } as RunIconSource,
  },
  runninghub: {
    label: 'RunningHub - 邮箱注册/登录',
    shortLabel: 'RH·邮箱',
    tooltip: 'RunningHub 普通邮箱注册或密码登录',
    icon: { type: 'image', src: runninghubIconUrl, alt: 'RunningHub' } as RunIconSource,
  },
  grok: {
    label: 'Grok - 邮箱注册/登录',
    shortLabel: 'Grok·邮箱',
    tooltip: 'Grok (x.ai) 普通邮箱注册/登录',
    icon: { type: 'image', src: grokIconUrl, alt: 'Grok' } as RunIconSource,
  },
  grok_G: {
    label: 'Grok - 谷歌登录',
    shortLabel: 'Grok·谷歌',
    tooltip: 'Grok (x.ai) 谷歌账号一键登录',
    icon: { type: 'image', src: grokIconUrl, alt: 'Grok' } as RunIconSource,
  },
  kling_G: {
    label: 'Kling 可灵 - 谷歌登录',
    shortLabel: 'Kling·谷歌',
    tooltip: 'Kling 可灵国际版谷歌登录（自动处理首次问卷）',
    icon: { type: 'image', src: klingIconUrl, alt: 'Kling' } as RunIconSource,
  },
  minimax_audio_G: {
    label: 'MiniMax Audio - 谷歌登录',
    shortLabel: 'MiniMax·谷歌',
    tooltip: 'MiniMax Audio 谷歌登录',
    icon: { type: 'image', src: minimaxAudioIconUrl, alt: 'MiniMax Audio' } as RunIconSource,
  },
  elevenlabs: {
    label: 'ElevenLabs - 邮箱注册/登录',
    shortLabel: 'EL·邮箱',
    tooltip: 'ElevenLabs 普通邮箱注册/登录',
    icon: { type: 'image', src: elevenlabsIconUrl, alt: 'ElevenLabs' } as RunIconSource,
  },
  elevenlabs_G: {
    label: 'ElevenLabs - 谷歌登录',
    shortLabel: 'EL·谷歌',
    tooltip: 'ElevenLabs 谷歌登录（自动处理引导）',
    icon: { type: 'image', src: elevenlabsIconUrl, alt: 'ElevenLabs' } as RunIconSource,
  },
  vidu: {
    label: 'Vidu - 邮箱登录',
    shortLabel: 'Vidu·邮箱',
    tooltip: 'Vidu 普通邮箱验证码登录',
    icon: { type: 'image', src: viduIconUrl, alt: 'Vidu' } as RunIconSource,
  },
  vidu_G: {
    label: 'Vidu - 谷歌登录',
    shortLabel: 'Vidu·谷歌',
    tooltip: 'Vidu 谷歌登录',
    icon: { type: 'image', src: viduIconUrl, alt: 'Vidu' } as RunIconSource,
  },
  pixverse: {
    label: 'PixVerse - 邮箱注册/登录',
    shortLabel: 'PV·邮箱',
    tooltip: 'PixVerse 普通邮箱登录/未注册自动转注册',
    icon: { type: 'image', src: pixverseIconUrl, alt: 'PixVerse' } as RunIconSource,
  },
  pixverse_G: {
    label: 'PixVerse - 谷歌登录',
    shortLabel: 'PV·谷歌',
    tooltip: 'PixVerse 谷歌登录',
    icon: { type: 'image', src: pixverseIconUrl, alt: 'PixVerse' } as RunIconSource,
  },
  byteplus: {
    label: 'BytePlus - 邮箱登录',
    shortLabel: 'BP·邮箱',
    tooltip: 'BytePlus (Seedance 1.5 Pro) 普通邮箱登录',
    icon: { type: 'image', src: byteplusIconUrl, alt: 'BytePlus' } as RunIconSource,
  },
  byteplus_G: {
    label: 'BytePlus - 谷歌登录',
    shortLabel: 'BP·谷歌',
    tooltip: 'BytePlus (Seedance 1.5 Pro) 谷歌登录',
    icon: { type: 'image', src: byteplusIconUrl, alt: 'BytePlus' } as RunIconSource,
  },
  runway: {
    label: 'Runway - 邮箱注册/登录',
    shortLabel: 'Runway·邮箱',
    tooltip: 'Runway 普通邮箱登录/未注册自动转注册',
    icon: { type: 'image', src: runwayIconUrl, alt: 'Runway' } as RunIconSource,
  },
  runway_G: {
    label: 'Runway - 谷歌登录',
    shortLabel: 'Runway·谷歌',
    tooltip: 'Runway 谷歌登录',
    icon: { type: 'image', src: runwayIconUrl, alt: 'Runway' } as RunIconSource,
  },
  colossyan: {
    label: 'Colossyan - 邮箱注册/登录',
    shortLabel: 'CS·邮箱',
    tooltip: 'Colossyan 普通邮箱登录/注册',
    icon: { type: 'image', src: colossyanIconUrl, alt: 'Colossyan' } as RunIconSource,
  },
  colossyan_G: {
    label: 'Colossyan - 谷歌登录',
    shortLabel: 'CS·谷歌',
    tooltip: 'Colossyan 谷歌登录',
    icon: { type: 'image', src: colossyanIconUrl, alt: 'Colossyan' } as RunIconSource,
  },
  chatgpt: {
    label: 'ChatGPT - 邮箱注册/登录',
    shortLabel: 'GPT·邮箱',
    tooltip: 'ChatGPT 普通邮箱密码/验证码登录',
    icon: { type: 'image', src: chatgptIconUrl, alt: 'ChatGPT' } as RunIconSource,
  },
  chatgpt_G: {
    label: 'ChatGPT - 谷歌登录',
    shortLabel: 'GPT·谷歌',
    tooltip: 'ChatGPT 谷歌账号一键登录',
    icon: { type: 'image', src: chatgptIconUrl, alt: 'ChatGPT' } as RunIconSource,
  },
  leonardo: {
    label: 'Leonardo - 邮箱注册/登录',
    shortLabel: 'LN·邮箱',
    tooltip: 'Leonardo 普通邮箱登录/注册',
    icon: { type: 'image', src: leonardoIconUrl, alt: 'Leonardo' } as RunIconSource,
  },
  leonardo_G: {
    label: 'Leonardo - 谷歌登录',
    shortLabel: 'LN·谷歌',
    tooltip: 'Leonardo 谷歌登录',
    icon: { type: 'image', src: leonardoIconUrl, alt: 'Leonardo' } as RunIconSource,
  },
} as const;

export const DEFAULT_PINNED_PLATFORM_IDS = AI_PLATFORMS.filter((p) => p.defaultPinned).map((p) => p.id);

const PINNED_STORAGE_KEY = 'hedra_pinned_ai_platforms_v1';

export function loadPinnedPlatformIds(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return DEFAULT_PINNED_PLATFORM_IDS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_PINNED_PLATFORM_IDS;
    const valid = new Set(AI_PLATFORMS.map((p) => p.id));
    const filtered = parsed.filter((id): id is string => typeof id === 'string' && valid.has(id));
    return filtered.length ? filtered : DEFAULT_PINNED_PLATFORM_IDS;
  } catch {
    return DEFAULT_PINNED_PLATFORM_IDS;
  }
}

export function savePinnedPlatformIds(ids: string[]): void {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
  } catch {}
}

/** 属于 Google OAuth 授权登录的任务类型（用于防误触检查） */
export const GOOGLE_AUTH_RUN_TYPES = new Set<string>(
  AI_PLATFORMS.map((p) => p.googleRunType).filter((x): x is string => Boolean(x)),
);

export function findPlatformByRunType(runType: string): AiPlatformItem | undefined {
  return AI_PLATFORMS.find((p) => p.googleRunType === runType || p.emailRunType === runType);
}

export function getEmailKind(email?: string): 'gmail' | 'outlook' | 'other' {
  const e = String(email || '').trim().toLowerCase();
  if (e.endsWith('@gmail.com') || e.endsWith('@googlemail.com')) return 'gmail';
  if (e.endsWith('@outlook.com') || e.endsWith('@hotmail.com') || e.endsWith('@live.com')) return 'outlook';
  return 'other';
}
