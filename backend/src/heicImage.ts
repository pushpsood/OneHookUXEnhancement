import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

/**
 * HEIC photos for the vision model. The apps upload a match-chat photo's original bytes (its certificate
 * fixes the file's SHA-256, so they cannot convert it on the device), and iPhones take HEIC. The vision model
 * reads PNG, JPEG, GIF and WebP only, so a HEIC image is decoded here (libheif compiled to WebAssembly,
 * `heic-decode`; no native code) and re-encoded as a JPEG of at most {@link MAX_JPEG_SIDE} pixels a side.
 *
 * The decode runs in a worker thread with a time limit: a large photo does not block the server, and an
 * image that claims more than {@link MAX_HEIC_PIXELS} pixels is refused before anything is allocated.
 */
export const MAX_HEIC_PIXELS = 50_000_000;
/** The vision model scales images to fit 2048 x 2048, so nothing larger is sent. */
export const MAX_JPEG_SIDE = 2048;
const JPEG_QUALITY = 85;

export interface ImageConverter {
  /** JPEG bytes of the image's primary picture. Throws for anything it cannot read. */
  toJpeg(bytes: Uint8Array): Promise<Uint8Array>;
}

interface HeifImage {
  width: number;
  height: number;
  decode(): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
}
type HeicDecodeAll = (input: { buffer: Uint8Array }) => Promise<HeifImage[] & { dispose(): void }>;
type JpegEncode = (image: { width: number; height: number; data: Uint8Array }, quality: number) => { data: Buffer };

/** Box-filter downscale of RGBA pixels so that neither side exceeds `maxSide`. */
export function downscaleRgba(data: Uint8Array, width: number, height: number, maxSide: number): { data: Uint8Array; width: number; height: number } {
  const factor = Math.max(width, height) / maxSide;
  if (factor <= 1) return { data, width, height };
  const outWidth = Math.max(1, Math.round(width / factor));
  const outHeight = Math.max(1, Math.round(height / factor));
  const out = new Uint8Array(outWidth * outHeight * 4);
  for (let y = 0; y < outHeight; y += 1) {
    const y0 = Math.floor((y * height) / outHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / outHeight));
    for (let x = 0; x < outWidth; x += 1) {
      const x0 = Math.floor((x * width) / outWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / outWidth));
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        let p = (sy * width + x0) * 4;
        for (let sx = x0; sx < x1; sx += 1, p += 4) {
          r += data[p]!; g += data[p + 1]!; b += data[p + 2]!; a += data[p + 3]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * outWidth + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n);
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

/** The conversion itself, in the calling thread (the worker runs this). */
export async function heicToJpeg(bytes: Uint8Array): Promise<Uint8Array> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const decodeAll = (require('heic-decode') as { all: HeicDecodeAll }).all;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const encode = (require('jpeg-js') as { encode: JpegEncode }).encode;
  const images = await decodeAll({ buffer: bytes });
  try {
    const primary = images[0];
    if (!primary) throw new Error('No image in the HEIC file');
    if (!(primary.width > 0 && primary.height > 0) || primary.width * primary.height > MAX_HEIC_PIXELS) {
      throw new Error('HEIC image dimensions out of range');
    }
    const decoded = await primary.decode();
    const pixels = new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
    const scaled = downscaleRgba(pixels, decoded.width, decoded.height, MAX_JPEG_SIDE);
    return new Uint8Array(encode(scaled, JPEG_QUALITY).data);
  } finally {
    images.dispose();
  }
}

/** {@link heicToJpeg} in a worker thread, terminated after `timeoutMs`. */
export class HeicJpegConverter implements ImageConverter {
  constructor(private readonly timeoutMs = 30_000) {}

  async toJpeg(bytes: Uint8Array): Promise<Uint8Array> {
    const script = join(__dirname, 'heicWorker.js');
    // Running from TypeScript sources (ts-node) there is no compiled worker: convert in this thread.
    if (!existsSync(script)) return heicToJpeg(bytes);
    const worker = new Worker(script, { workerData: { bytes }, env: {} });
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('HEIC conversion timed out')), this.timeoutMs);
        worker.once('message', (message: { jpeg?: Uint8Array; error?: string }) => {
          clearTimeout(timer);
          if (message.jpeg) resolve(new Uint8Array(message.jpeg));
          else reject(new Error(`HEIC conversion failed: ${message.error ?? 'unknown'}`));
        });
        worker.once('error', (error) => { clearTimeout(timer); reject(error); });
        worker.once('exit', (code) => { clearTimeout(timer); reject(new Error(`HEIC worker exited (${code})`)); });
      });
    } finally {
      await worker.terminate();
    }
  }
}
