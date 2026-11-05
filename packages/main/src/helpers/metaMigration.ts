import { app, nativeImage } from 'electron';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { lowDb } from '@main/lowdb';

const MIGRATION_KEY = 'performanceMigrations.inlineNoteImagesV1';
const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const MAX_IMAGE_DIMENSION = 1600;
const INLINE_IMAGE_RE = /src=(["'])(data:image\/(?:png|jpe?g|webp);base64,[^"']+)\1/gi;

function optimizeInlineImages(note: string): { note: string; optimized: number } {
  let optimized = 0;
  const next = note.replace(INLINE_IMAGE_RE, (match, quote: string, dataUrl: string) => {
    if (dataUrl.length <= MAX_INLINE_IMAGE_BYTES) return match;
    try {
      const image = nativeImage.createFromDataURL(dataUrl);
      if (image.isEmpty()) return match;
      const size = image.getSize();
      const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(size.width, size.height));
      const resized = scale < 1
        ? image.resize({
          width: Math.max(1, Math.round(size.width * scale)),
          height: Math.max(1, Math.round(size.height * scale)),
          quality: 'good',
        })
        : image;
      const compressed = `data:image/jpeg;base64,${resized.toJPEG(82).toString('base64')}`;
      if (compressed.length >= dataUrl.length) return match;
      optimized += 1;
      return `src=${quote}${compressed}${quote}`;
    } catch {
      return match;
    }
  });
  return { note: next, optimized };
}

export function optimizeOversizedInlineNoteImages(): { optimized: number; savedBytes: number } {
  if (lowDb.get(MIGRATION_KEY).value()) return { optimized: 0, savedBytes: 0 };

  const accountMeta = (lowDb.get('accountMeta').value() as Record<string, any>) || {};
  const nextMeta = { ...accountMeta };
  let optimized = 0;
  let savedBytes = 0;

  for (const [id, meta] of Object.entries(accountMeta)) {
    if (typeof meta?.note !== 'string' || !meta.note.includes('data:image/')) continue;
    const before = meta.note;
    const result = optimizeInlineImages(before);
    if (result.optimized > 0) {
      nextMeta[id] = { ...meta, note: result.note };
      optimized += result.optimized;
      savedBytes += before.length - result.note.length;
    }
  }

  if (optimized > 0) {
    const dbPath = join(app.getPath('userData'), 'lowdb', 'db.json');
    const backupPath = join(app.getPath('userData'), 'lowdb', 'db.backup-before-inline-image-v1.json');
    if (existsSync(dbPath) && !existsSync(backupPath)) copyFileSync(dbPath, backupPath);
    lowDb.set('accountMeta', nextMeta).set(MIGRATION_KEY, true).write();
  } else {
    lowDb.set(MIGRATION_KEY, true).write();
  }

  return { optimized, savedBytes };
}
