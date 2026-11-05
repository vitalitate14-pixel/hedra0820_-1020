import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { Popover, Button, Tooltip, Modal, Input, message } from 'antd';
import { Icon } from '@iconify/react';

/* ========== Types ========== */
export type BadgePreset = {
  id: string;
  icon: string;
  label: string;
  color: string;
};

export type ThumbnailItem = {
  id: string;
  data: string;   // base64
  label?: string;
};

/* ========== Default Presets ========== */
const DEFAULT_PRESETS: BadgePreset[] = [
  { id: 'bp_food',       icon: 'mdi:palette',      label: '美食封面',     color: '#8b5cf6' },
  { id: 'bp_flower',     icon: 'mdi:palette',      label: '鲜花封面',     color: '#ec4899' },
  { id: 'bp_knit_w',     icon: 'mdi:palette',      label: '白色针织封面', color: '#3b82f6' },
  { id: 'bp_food_w',     icon: 'mdi:palette',      label: '白色美食封面', color: '#10b981' },
  { id: 'bp_knit_c',     icon: 'mdi:palette',      label: '纯色针织封面', color: '#f59e0b' },
  { id: 'bp_people_ext', icon: 'mdi:account-box',  label: '人物扩展',     color: '#6366f1' },
];

const STORAGE_KEY = '__NV_BADGE_PRESETS__';

/* ========== Constants ========== */
const AUTO_COLORS = [
  '#8b5cf6', '#3b82f6', '#f59e0b', '#10b981', '#ec4899',
  '#6366f1', '#ef4444', '#0ea5e9', '#14b8a6', '#a855f7',
  '#64748b', '#78716c', '#f97316', '#84cc16', '#06b6d4',
];

/* ========== Hooks ========== */
export function useBadgePresets() {
  const [presets, setPresetsState] = useState<BadgePreset[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length) {
          const hasOld = parsed.some(p => ['bp_video', 'bp_social', 'bp_shop', 'bp_dev'].includes(p.id));
          if (!hasOld) return parsed;
        }
      }
    } catch { }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_PRESETS)); } catch { }
    return DEFAULT_PRESETS;
  });

  const setPresets = useCallback((next: BadgePreset[]) => {
    setPresetsState(next);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { }
  }, []);

  const resetPresets = useCallback(() => {
    setPresets(DEFAULT_PRESETS);
  }, [setPresets]);

  const presetsMap = useMemo(() => {
    const m: Record<string, BadgePreset> = {};
    for (const p of presets) m[p.id] = p;
    return m;
  }, [presets]);

  /** Quick-add a text label as a new preset, returns its id */
  const addPreset = useCallback((label: string, icon = 'mdi:label', color?: string): string => {
    const id = 'bp_custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const autoColor = color || AUTO_COLORS[Math.floor(Math.random() * AUTO_COLORS.length)];
    const newPreset: BadgePreset = { id, icon, label: label.trim(), color: autoColor };
    setPresetsState(prev => {
      const next = [...prev, newPreset];
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch { }
      return next;
    });
    return id;
  }, []);

  return { presets, setPresets, resetPresets, presetsMap, addPreset };
}

/* ========== Image utils ========== */
function generateId() {
  return 'th_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function compressImage(file: File | Blob, maxSize = 120): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let w = img.width, h = img.height;
        if (w > h) { h = Math.round(h * maxSize / w); w = maxSize; }
        else { w = Math.round(w * maxSize / h); h = maxSize; }
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('no canvas ctx')); return; }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = reject;
      img.src = reader.result as string;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export async function processFiles(files: FileList | File[]): Promise<ThumbnailItem[]> {
  const items: ThumbnailItem[] = [];
  for (const file of Array.from(files)) {
    if (!file.type.startsWith('image/')) continue;
    try {
      const data = await compressImage(file);
      items.push({ id: generateId(), data });
    } catch { }
  }
  return items;
}

/* ========== BadgeStrip (inline, for table rows) ========== */
export const BadgeStrip = React.memo(({
  badges, thumbnails, presetsMap, onEdit,
}: {
  badges?: string[];
  thumbnails?: ThumbnailItem[];
  presetsMap: Record<string, BadgePreset>;
  onEdit: () => void;
}) => {
  const items = (badges || []).map(id => presetsMap[id]).filter(Boolean);
  const thumbs = thumbnails || [];
  const hasContent = items.length > 0 || thumbs.length > 0;

  return (
    <div className="nv-badge-strip">
      {/* Thumbnails */}
      {thumbs.map(t => (
        <Tooltip
          key={t.id}
          placement="top"
          title={
            <div style={{ padding: '2px', textAlign: 'center' }}>
              <img src={t.data} style={{ maxWidth: 160, maxHeight: 160, borderRadius: 4, display: 'block' }} alt="" />
              {t.label && <div style={{ marginTop: 4, fontSize: 11, color: 'rgba(255,255,255,0.85)' }}>{t.label}</div>}
            </div>
          }
        >
          <img src={t.data} className="nv-badge-thumb" alt="" />
        </Tooltip>
      ))}
      {/* Badge pills */}
      {items.map(p => (
        <Tooltip key={p.id} title={p.label}>
          <span className="nv-badge-pill" style={{ backgroundColor: p.color + '18', color: p.color, borderColor: p.color + '40' }}>
            <Icon icon={p.icon} width={12} />
            <span className="nv-badge-pill-text">{p.label}</span>
          </span>
        </Tooltip>
      ))}
      {/* Add button */}
      <Tooltip title={hasContent ? '编辑标识' : '添加用途标识'}>
        <button className="nv-badge-add-btn" onClick={onEdit}>
          <Icon icon={hasContent ? 'mdi:pencil-outline' : 'mdi:plus'} width={13} />
        </button>
      </Tooltip>
    </div>
  );
});

/* ========== BadgeSelector (Popover content) ========== */
export function BadgeSelector({
  selectedBadges,
  thumbnails,
  presets,
  presetsMap,
  onToggleBadge,
  onAddThumbnails,
  onRemoveThumbnail,
  onManagePresets,
  onClose,
  onQuickAddPreset,
  inline,
}: {
  selectedBadges: string[];
  thumbnails: ThumbnailItem[];
  presets: BadgePreset[];
  presetsMap: Record<string, BadgePreset>;
  onToggleBadge: (id: string) => void;
  onAddThumbnails: (items: ThumbnailItem[]) => void;
  onRemoveThumbnail: (id: string) => void;
  onManagePresets: () => void;
  onClose?: () => void;
  onQuickAddPreset?: (label: string) => string;
  inline?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const pasteZoneRef = useRef<HTMLDivElement>(null);
  const [msg, msgCtx] = message.useMessage();
  const [quickLabel, setQuickLabel] = useState('');
  const [pageNum, setPageNum] = useState('');

  // Clipboard paste handler
  const handlePaste = useCallback(async (e: React.ClipboardEvent | ClipboardEvent) => {
    const clipData = (e as any).clipboardData || (window as any).clipboardData;
    if (!clipData) return;
    const items: DataTransferItem[] = Array.from(clipData.items || []);
    const imageItems = items.filter(i => i.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    const files = imageItems.map(i => i.getAsFile()).filter(Boolean) as File[];
    if (!files.length) return;
    const newThumbs = await processFiles(files);
    if (newThumbs.length) {
      onAddThumbnails(newThumbs);
      msg.success(`已添加 ${newThumbs.length} 张图片`);
    }
  }, [onAddThumbnails, msg]);

  // File picker
  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length) return;
    const newThumbs = await processFiles(files);
    if (newThumbs.length) {
      onAddThumbnails(newThumbs);
      msg.success(`已添加 ${newThumbs.length} 张图片`);
    }
    if (fileRef.current) fileRef.current.value = '';
  }, [onAddThumbnails, msg]);

  // Quick add custom text label
  const handleQuickAdd = useCallback(() => {
    const label = quickLabel.trim();
    if (!label) return;
    // Check if label already exists
    const existing = presets.find(p => p.label === label);
    if (existing) {
      // Just toggle it on
      if (!selectedBadges.includes(existing.id)) onToggleBadge(existing.id);
      setQuickLabel('');
      return;
    }
    if (onQuickAddPreset) {
      const newId = onQuickAddPreset(label);
      // Auto-select the new preset
      setTimeout(() => onToggleBadge(newId), 50);
    }
    setQuickLabel('');
  }, [quickLabel, presets, selectedBadges, onToggleBadge, onQuickAddPreset]);

  // Page number generator
  const handleAddPageNum = useCallback(() => {
    const num = parseInt(pageNum);
    if (!num || num < 1 || num > 1000) { msg.warning('请输入 1-1000 的数字'); return; }
    const label = `专页-${String(num).padStart(3, '0')}`;
    const existing = presets.find(p => p.label === label);
    if (existing) {
      if (!selectedBadges.includes(existing.id)) onToggleBadge(existing.id);
      setPageNum('');
      return;
    }
    if (onQuickAddPreset) {
      const newId = onQuickAddPreset(label);
      setTimeout(() => onToggleBadge(newId), 50);
    }
    setPageNum('');
  }, [pageNum, presets, selectedBadges, onToggleBadge, onQuickAddPreset, msg]);

  const selected = new Set(selectedBadges);

  return (
    <div className={`nv-badge-selector ${inline ? 'nv-badge-selector--inline' : ''}`} onPaste={handlePaste as any} ref={pasteZoneRef} tabIndex={-1}>
      {msgCtx}
      {!inline && <div className="nv-badge-selector-title">选择用途标识</div>}

      {/* Quick custom label input */}
      <div className="nv-badge-quick-input">
        <Input
          size="small"
          placeholder="输入自定义标签，回车添加（如：美食封面）"
          value={quickLabel}
          onChange={e => setQuickLabel(e.target.value)}
          onPressEnter={handleQuickAdd}
          maxLength={20}
          suffix={
            <Button type="link" size="small" style={{ padding: 0, height: 20 }}
              disabled={!quickLabel.trim()}
              onClick={handleQuickAdd}>
              <Icon icon="mdi:plus" width={16} />
            </Button>
          }
        />
      </div>

      {/* Page number generator */}
      <div className="nv-badge-page-gen">
        <span className="nv-badge-page-prefix">专页-</span>
        <Input
          size="small"
          placeholder="001"
          value={pageNum}
          onChange={e => setPageNum(e.target.value.replace(/\D/g, ''))}
          onPressEnter={handleAddPageNum}
          style={{ width: 70 }}
          maxLength={4}
        />
        <Button size="small" type="primary" ghost
          disabled={!pageNum}
          onClick={handleAddPageNum}
          icon={<Icon icon="mdi:plus" width={14} />}>
          添加编号
        </Button>
      </div>

      <div className="nv-badge-grid">
        {presets.map(p => (
          <button
            key={p.id}
            className={`nv-badge-card ${selected.has(p.id) ? 'nv-badge-card--sel' : ''}`}
            style={{ '--badge-color': p.color } as React.CSSProperties}
            onClick={() => onToggleBadge(p.id)}
          >
            <Icon icon={p.icon} width={20} />
            <span>{p.label}</span>
            {selected.has(p.id) && <Icon icon="mdi:check-circle" width={14} className="nv-badge-card-check" />}
          </button>
        ))}
      </div>

      {/* Thumbnails section */}
      {!inline && (
        <div className="nv-badge-thumb-section">
          <div className="nv-badge-thumb-header">
            <span>📎 缩略图附件</span>
            <span className="nv-badge-thumb-hint">（支持 Ctrl+V 粘贴图片）</span>
          </div>
          {thumbnails.length > 0 && (
            <div className="nv-badge-thumb-grid">
              {thumbnails.map(t => (
                <Tooltip
                  key={t.id}
                  placement="top"
                  title={
                    <div style={{ padding: '2px', textAlign: 'center' }}>
                      <img src={t.data} style={{ maxWidth: 160, maxHeight: 160, borderRadius: 4, display: 'block' }} alt="" />
                      {t.label && <div style={{ marginTop: 4, fontSize: 11, color: 'rgba(255,255,255,0.85)' }}>{t.label}</div>}
                    </div>
                  }
                >
                  <div className="nv-badge-thumb-item">
                    <img src={t.data} alt={t.label || ''} />
                    <button className="nv-badge-thumb-remove" onClick={() => onRemoveThumbnail(t.id)}>
                      <Icon icon="mdi:close" width={10} />
                    </button>
                  </div>
                </Tooltip>
              ))}
            </div>
          )}
          <div className="nv-badge-thumb-actions">
            <Button
              size="small"
              icon={<Icon icon="mdi:image-plus" width={14} />}
              onClick={() => fileRef.current?.click()}
            >
              选择图片
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
          </div>
        </div>
      )}

      <div className="nv-badge-selector-footer">
        <Button type="link" size="small" icon={<Icon icon="mdi:cog-outline" width={14} />} onClick={onManagePresets}>
          管理预设
        </Button>
      </div>
    </div>
  );
}

/* ========== BadgePresetManager (Modal) ========== */
export function BadgePresetManager({
  open,
  presets,
  onSave,
  onReset,
  onClose,
}: {
  open: boolean;
  presets: BadgePreset[];
  onSave: (presets: BadgePreset[]) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<BadgePreset[]>([]);
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => { if (open) setDraft([...presets]); }, [open, presets]);

  const updateItem = (id: string, patch: Partial<BadgePreset>) => {
    setDraft(prev => prev.map(p => p.id === id ? { ...p, ...patch } : p));
  };

  const removeItem = (id: string) => {
    setDraft(prev => prev.filter(p => p.id !== id));
  };

  const addItem = () => {
    const newId = 'bp_custom_' + Date.now().toString(36);
    setDraft(prev => [...prev, { id: newId, icon: 'mdi:tag', label: '新标识', color: '#64748b' }]);
    setEditing(newId);
  };

  const ICON_OPTIONS = [
    'mdi:video', 'mdi:cellphone', 'mdi:cart', 'mdi:code-braces', 'mdi:palette',
    'mdi:email', 'mdi:music', 'mdi:office-building', 'mdi:gamepad-variant',
    'mdi:note-text', 'mdi:cloud', 'mdi:key', 'mdi:tag', 'mdi:star',
    'mdi:heart', 'mdi:camera', 'mdi:earth', 'mdi:book-open-variant',
    'mdi:rocket-launch', 'mdi:shield-check', 'mdi:account-group',
    'mdi:chart-bar', 'mdi:cog', 'mdi:gift', 'mdi:flask', 'mdi:school',
    'mdi:wallet', 'mdi:newspaper', 'mdi:microphone', 'mdi:robot',
  ];

  const COLOR_OPTIONS = [
    '#8b5cf6', '#3b82f6', '#f59e0b', '#10b981', '#ec4899',
    '#6366f1', '#ef4444', '#0ea5e9', '#14b8a6', '#a855f7',
    '#64748b', '#78716c', '#f97316', '#84cc16', '#06b6d4',
  ];

  return (
    <Modal
      open={open}
      title="管理用途预设"
      onCancel={onClose}
      onOk={() => { onSave(draft); onClose(); }}
      okText="保存"
      cancelText="取消"
      width={520}
      styles={{ body: { maxHeight: 480, overflow: 'auto' } }}
      footer={(_, { OkBtn, CancelBtn }) => (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Button type="link" size="small" danger onClick={() => { onReset(); onClose(); }}>
            恢复默认
          </Button>
          <div style={{ display: 'flex', gap: 8 }}>
            <CancelBtn />
            <OkBtn />
          </div>
        </div>
      )}
    >
      <div className="nv-badge-manager-list">
        {draft.map(p => (
          <div key={p.id} className="nv-badge-manager-item">
            {editing === p.id ? (
              <div className="nv-badge-manager-edit">
                <div className="nv-badge-manager-edit-row">
                  <span style={{ fontSize: 12, color: '#64748b', minWidth: 36 }}>图标</span>
                  <div className="nv-badge-icon-grid">
                    {ICON_OPTIONS.map(ic => (
                      <button
                        key={ic}
                        className={`nv-badge-icon-opt ${p.icon === ic ? 'nv-badge-icon-opt--sel' : ''}`}
                        style={p.icon === ic ? { color: p.color, borderColor: p.color } : {}}
                        onClick={() => updateItem(p.id, { icon: ic })}
                      >
                        <Icon icon={ic} width={16} />
                      </button>
                    ))}
                  </div>
                </div>
                <div className="nv-badge-manager-edit-row">
                  <span style={{ fontSize: 12, color: '#64748b', minWidth: 36 }}>名称</span>
                  <Input
                    size="small"
                    value={p.label}
                    onChange={e => updateItem(p.id, { label: e.target.value })}
                    style={{ width: 120 }}
                    maxLength={20}
                  />
                </div>
                <div className="nv-badge-manager-edit-row">
                  <span style={{ fontSize: 12, color: '#64748b', minWidth: 36 }}>颜色</span>
                  <div className="nv-badge-color-grid">
                    {COLOR_OPTIONS.map(c => (
                      <button
                        key={c}
                        className={`nv-badge-color-opt ${p.color === c ? 'nv-badge-color-opt--sel' : ''}`}
                        style={{ backgroundColor: c }}
                        onClick={() => updateItem(p.id, { color: c })}
                      />
                    ))}
                  </div>
                </div>
                <Button size="small" type="primary" onClick={() => setEditing(null)} style={{ marginTop: 4, alignSelf: 'flex-end' }}>
                  完成
                </Button>
              </div>
            ) : (
              <div className="nv-badge-manager-row">
                <span className="nv-badge-pill" style={{ backgroundColor: p.color + '18', color: p.color, borderColor: p.color + '40' }}>
                  <Icon icon={p.icon} width={14} />
                  <span>{p.label}</span>
                </span>
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                  <Tooltip title="编辑">
                    <Button type="text" size="small" icon={<Icon icon="mdi:pencil-outline" width={14} />}
                      onClick={() => setEditing(p.id)} style={{ width: 26, height: 26, padding: 0, minWidth: 26 }} />
                  </Tooltip>
                  <Tooltip title="删除">
                    <Button type="text" size="small" danger icon={<Icon icon="mdi:delete-outline" width={14} />}
                      onClick={() => removeItem(p.id)} style={{ width: 26, height: 26, padding: 0, minWidth: 26 }} />
                  </Tooltip>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      <Button type="dashed" block icon={<Icon icon="mdi:plus" width={14} />} onClick={addItem} style={{ marginTop: 8 }}>
        添加自定义预设
      </Button>
    </Modal>
  );
}

/* ========== BadgePanel (for DetailPanel) ========== */
export function BadgePanel({
  badges,
  thumbnails,
  presets,
  presetsMap,
  onSaveBadges,
  onSaveThumbnails,
}: {
  badges: string[];
  thumbnails: ThumbnailItem[];
  presets: BadgePreset[];
  presetsMap: Record<string, BadgePreset>;
  onSaveBadges: (badges: string[]) => void;
  onSaveThumbnails: (thumbnails: ThumbnailItem[]) => void;
}) {
  const items = badges.map(id => presetsMap[id]).filter(Boolean);
  const fileRef = useRef<HTMLInputElement>(null);
  const [msg, msgCtx] = message.useMessage();

  const handlePaste = useCallback(async (e: React.ClipboardEvent) => {
    const clipData = e.clipboardData;
    if (!clipData) return;
    const imageItems = Array.from(clipData.items).filter(i => i.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    const files = imageItems.map(i => i.getAsFile()).filter(Boolean) as File[];
    const newThumbs = await processFiles(files);
    if (newThumbs.length) {
      onSaveThumbnails([...thumbnails, ...newThumbs]);
      msg.success(`已添加 ${newThumbs.length} 张图片`);
    }
  }, [thumbnails, onSaveThumbnails, msg]);

  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files?.length) return;
    const newThumbs = await processFiles(files);
    if (newThumbs.length) {
      onSaveThumbnails([...thumbnails, ...newThumbs]);
      msg.success(`已添加 ${newThumbs.length} 张图片`);
    }
    if (fileRef.current) fileRef.current.value = '';
  }, [thumbnails, onSaveThumbnails, msg]);

  const removeBadge = (id: string) => {
    onSaveBadges(badges.filter(b => b !== id));
  };

  const removeThumb = (id: string) => {
    onSaveThumbnails(thumbnails.filter(t => t.id !== id));
  };

  return (
    <div className="nv-panel-badges" onPaste={handlePaste} tabIndex={-1}>
      {msgCtx}
      {/* Badges */}
      {items.length > 0 && (
        <div className="nv-panel-badge-list">
          {items.map(p => (
            <span key={p.id} className="nv-badge-pill nv-badge-pill--lg"
              style={{ backgroundColor: p.color + '18', color: p.color, borderColor: p.color + '40' }}>
              <Icon icon={p.icon} width={16} />
              <span>{p.label}</span>
              <button className="nv-badge-pill-remove" onClick={() => removeBadge(p.id)}>
                <Icon icon="mdi:close" width={10} />
              </button>
            </span>
          ))}
        </div>
      )}
      {/* Thumbnails */}
      {thumbnails.length > 0 && (
        <div className="nv-panel-thumb-grid">
          {thumbnails.map(t => (
            <Tooltip
              key={t.id}
              placement="top"
              title={
                <div style={{ padding: '2px', textAlign: 'center' }}>
                  <img src={t.data} style={{ maxWidth: 160, maxHeight: 160, borderRadius: 4, display: 'block' }} alt="" />
                  {t.label && <div style={{ marginTop: 4, fontSize: 11, color: 'rgba(255,255,255,0.85)' }}>{t.label}</div>}
                </div>
              }
            >
              <div className="nv-panel-thumb-item">
                <img src={t.data} alt={t.label || ''} />
                <button className="nv-badge-thumb-remove" onClick={() => removeThumb(t.id)}>
                  <Icon icon="mdi:close" width={10} />
                </button>
              </div>
            </Tooltip>
          ))}
        </div>
      )}
      {/* Add buttons */}
      <div style={{ display: 'flex', gap: 6, marginTop: items.length || thumbnails.length ? 8 : 0 }}>
        <Button
          size="small"
          icon={<Icon icon="mdi:image-plus" width={14} />}
          onClick={() => fileRef.current?.click()}
        >
          添加图片
        </Button>
        <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={handleFileChange} />
        <span style={{ fontSize: 11, color: '#94a3b8', alignSelf: 'center' }}>或 Ctrl+V 粘贴</span>
      </div>
      {!items.length && !thumbnails.length && (
        <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 4 }}>暂无标识，点击上方按钮添加</div>
      )}
    </div>
  );
}
