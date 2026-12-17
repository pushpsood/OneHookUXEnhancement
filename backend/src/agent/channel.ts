import { recordStatus } from '../telemetry';
import { guardDelivery } from './guardrails';
import type { Request, Response } from 'express';

export type Progress = (phase: 'accepted' | 'context' | 'tools' | 'drafting' | 'saving') => void;

// JSON remains the default for every Smithy client, including Accept: */*.
// Progress has no member data. The only text sent is the validated final answer.
export function turnChannel(req: Request, res: Response) {
  const stream = req.get('Accept')?.toLowerCase().trim() === 'text/event-stream';
  const start = performance.now();
  res.vary('Accept');
  res.set('Cache-Control', 'private, no-store, no-transform');
  const emit = (name: string, data: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
  const progress: Progress = phase => {
    if (!stream || res.destroyed) return;
    if (!res.headersSent) {
      res.set('Content-Type', 'text/event-stream; charset=utf-8');
      res.set('X-Accel-Buffering', 'no');
    }
    emit('progress', { phase, elapsedMs: Math.round(performance.now() - start) });
  };
  progress('accepted');
  return {
    progress,
    success(value: unknown) {
      const body = guardDelivery(value);
      if (stream) {
        emit('result', body);
        res.end();
      } else {
        res.setHeader('Server-Timing', 'turn;dur=' + Math.round(performance.now() - start));
        res.json(body);
      }
    },
    failure(status: number, body: { error: string; requestId?: string; remainingMessages?: number }) {
      recordStatus(status);
      if (stream) {
        emit('failure', { status, ...body });
        res.end();
      } else res.status(status).json(body);
    },
  };
}
