import { parentPort, workerData } from 'node:worker_threads';
import { heicToJpeg } from './heicImage';

/** Worker thread of {@link import('./heicImage').HeicJpegConverter}: one HEIC in, one JPEG (or an error name) out. */
const { bytes } = workerData as { bytes: Uint8Array };
heicToJpeg(bytes).then(
  (jpeg) => parentPort?.postMessage({ jpeg }, [jpeg.buffer as ArrayBuffer]),
  (error: unknown) => parentPort?.postMessage({ error: error instanceof Error ? error.name : 'UnknownError' }),
);
