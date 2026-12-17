export type ScreenEdge = 'left' | 'right' | 'top' | 'bottom';

export type FileDropRoute = 'install' | 'addmedia' | 'filesApp';

const INSTALLABLE_EXTS = new Set(['app', 'ipa']);
const MEDIA_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'heic',
  'heif',
  'tiff',
  'bmp',
  'webp',
  'mov',
  'mp4',
  'm4v',
  'vcf',
]);

/** Maps displayed fraction (0..1, 0..1) into source image pixel coordinates, undoing viewRotation. */
export function toImageCoords(
  dx: number,
  dy: number,
  imgWidth: number,
  imgHeight: number,
  viewRotation: number,
): { x: number; y: number } {
  const rot = ((viewRotation % 4) + 4) % 4;
  let rx: number;
  let ry: number;
  if (rot === 1) {
    rx = dy;
    ry = 1 - dx;
  } else if (rot === 2) {
    rx = 1 - dx;
    ry = 1 - dy;
  } else if (rot === 3) {
    rx = 1 - dy;
    ry = dx;
  } else {
    rx = dx;
    ry = dy;
  }
  const cx = Math.min(1, Math.max(0, rx));
  const cy = Math.min(1, Math.max(0, ry));
  return {
    x: Math.trunc(cx * (imgWidth - 1)),
    y: Math.trunc(cy * (imgHeight - 1)),
  };
}

/** Detects whether a source image coordinate starts near a simulator screen edge. */
export function edgeFor(x: number, y: number, w: number, h: number): ScreenEdge | undefined {
  if (x < w * 0.03) return 'left';
  if (x > w * 0.97) return 'right';
  if (y > h * 0.93) return 'bottom';
  if (y < h * 0.07) return 'top';
  return undefined;
}

/** Sanitizes a simulator/file name so it cannot traverse directories or break filenames. */
export function sanitizeFileName(name: string, fallback = 'device'): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Classifies a dropped file by extension to match Simulator.app & Baguette Android Studio behavior. */
export function routeDroppedFile(fileName: string): FileDropRoute {
  const dot = fileName.lastIndexOf('.');
  const ext = dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
  if (INSTALLABLE_EXTS.has(ext)) return 'install';
  if (MEDIA_EXTS.has(ext)) return 'addmedia';
  return 'filesApp';
}
