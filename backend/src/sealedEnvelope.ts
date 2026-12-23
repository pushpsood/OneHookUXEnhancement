import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { ContainerClient } from '@azure/storage-blob';

/** Bind encrypted internal work to its own purpose. Never include the plaintext in telemetry. */
export class SealedEnvelope {
  constructor(private readonly key: Buffer) {}
  seal(binding: string, data: object) {
    return this.sealBytes(binding,Buffer.from(JSON.stringify(data))).toString('base64url');
  }
  sealBytes(binding:string, data:Uint8Array) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(binding));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }
  open(binding: string, token: string) {
    const raw = Buffer.from(token, 'base64url');
    if (token !== raw.toString('base64url')) throw new Error('Invalid encoding');
    return JSON.parse(this.openBytes(binding,raw).toString('utf8'));
  }
  openBytes(binding:string,raw:Buffer) {
    const cipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(binding));
    cipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]);
  }
}


export async function envelopeKey(container: ContainerClient, path: 'feedback-keys/v1' | 'media-keys/v1', create: boolean) {
  const blob = container.getBlockBlobClient(path);
  if (create && !await blob.exists()) {
    try { await blob.uploadData(randomBytes(32), { conditions: { ifNoneMatch: '*' } }); }
    catch (error) {
      if (![409,412].includes((error as {statusCode:number}).statusCode)) throw error;
    }
  }
  const key = await blob.downloadToBuffer();
  if (key.length !== 32) throw new Error('Bad receipt key');
  return key;
}
