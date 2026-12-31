export interface ImageCompressionOptions {
  enabled: boolean;
  quality: number;
  maxSize: number;
  preferJpeg?: boolean;
}

export interface ImageCompressionRuntime {
  createCanvas: () => HTMLCanvasElement;
  decodeImage: (file: Blob) => Promise<ImageBitmap>;
  supportsNativeWebp?: () => boolean;
}

let cachedNativeWebpSupport: boolean | null = null;

/** Resets the cached WebP encoding probe (intended for unit tests). */
export function resetNativeWebpSupportCache(): void {
  cachedNativeWebpSupport = null;
}

/** Probes whether the current engine can natively encode WebP via canvas. */
export function supportsNativeWebpEncode(createCanvas: () => HTMLCanvasElement): boolean {
  if (cachedNativeWebpSupport !== null) return cachedNativeWebpSupport;
  try {
    const canvas = createCanvas();
    canvas.width = 1;
    canvas.height = 1;
    const dataUrl = canvas.toDataURL('image/webp');
    cachedNativeWebpSupport = dataUrl.startsWith('data:image/webp');
  } catch {
    cachedNativeWebpSupport = false;
  }
  return cachedNativeWebpSupport;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise<Blob | null>(resolve => {
    canvas.toBlob(resolve, type, quality);
  });
}

/**
 * Downscales and re-encodes an image using native canvas encoding:
 * prefers WebP where natively supported, and uses direct JPEG otherwise
 * (e.g. iOS/Safari, which cannot natively encode WebP).
 */
export async function compressImageFile(
  file: File,
  options: ImageCompressionOptions,
  runtime: ImageCompressionRuntime,
): Promise<Blob> {
  if (!options.enabled || file.type === 'image/gif') return file;

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await runtime.decodeImage(file);
    const decoded = bitmap;
    let { width, height } = decoded;
    const maxSize = options.maxSize;
    if (maxSize > 0 && (width > maxSize || height > maxSize)) {
      const scale = maxSize / Math.max(width, height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    const tryWebp = !options.preferJpeg && (
      runtime.supportsNativeWebp
        ? runtime.supportsNativeWebp()
        : supportsNativeWebpEncode(runtime.createCanvas)
    );
    const canvas = runtime.createCanvas();
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    const hasPossibleAlpha = file.type === 'image/png' || file.type === 'image/webp';
    const draw = (fillWhite: boolean): void => {
      if (fillWhite) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(decoded, 0, 0, width, height);
    };

    let blob: Blob | null = null;
    if (tryWebp) {
      draw(false);
      const candidate = await canvasToBlob(canvas, 'image/webp', options.quality);
      if (candidate && candidate.type === 'image/webp') {
        blob = candidate;
      } else {
        if (hasPossibleAlpha) draw(true);
        const jpeg = await canvasToBlob(canvas, 'image/jpeg', options.quality);
        if (jpeg && (!jpeg.type || jpeg.type === 'image/jpeg')) {
          blob = jpeg;
        }
      }
    } else {
      draw(hasPossibleAlpha);
      const jpeg = await canvasToBlob(canvas, 'image/jpeg', options.quality);
      if (jpeg && (!jpeg.type || jpeg.type === 'image/jpeg')) {
        blob = jpeg;
      }
    }

    if (!blob || blob.size >= file.size) return file;
    return blob;
  } catch (err) {
    console.error('[Spark Memo] image compression failed, using original', err);
    return file;
  } finally {
    bitmap?.close?.();
  }
}
