import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// This scope is private to a single answer, separate from telemetry. Never put
// messages, prompts, model completions, tool payloads, URLs or identifiers here.
const file = join(__dirname, '..', 'revision');
const build = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
export interface Execution {
  version: 1;
  revision: string;
  plan: string;
  route: string;
  handoff?: string;
  task?: string;
  action?: string;
  context?: {
    profile: boolean;
    connection: boolean;
    excerpts: number;
    files: number;
    sessionMessages: number;
    canSaveDiscover: boolean;
  };
  guidance?: string;
  observations?: { name: string; text: string }[];
  forecast?: { localHour: number; rainMm: number; degreesC: number };
  promptLimit?: number;
  guard?: 'filtered' | 'plan' | 'repair';
  history: { available: number; supplied: number; omitted: number };
  memory: 'skipped' | 'unavailable' | 'empty' | 'loaded';
  preferences?: { interests: string[]; goal?: string; style?: string };
  match?: {
    topics: string[];
    preferred: string[];
    avoided: string[];
    height?: string;
    excluded: number;
    learning: boolean;
    consulted: string[];
    selected: string;
    ranking?: { eligible: number; order: number[]; selected: number[]; differences: number[] };
    feedback: string;
    clarification: boolean;
    weights: [string, number][];
  };
  models: { model: string; limit: number; effort: string; format: string; result: 'error' | 'ok' }[];
  tools: { name: string; result: string; count?: number }[];
  restricted?: boolean;
}
const scope = new AsyncLocalStorage<Execution>();
export function withExecution<T>(plan: string, run: () => T) {
  return scope.run(
    {
      version: 1,
      revision: /^[0-9a-f]{40}$/.test(build) ? build : 'local',
      plan,
      route: 'local',
      history: { available: 0, supplied: 0, omitted: 0 },
      memory: 'skipped',
      models: [],
      tools: [],
    },
    run,
  );
}
export const execution = () => scope.getStore();
export function observed(name: string, result: string, count?: number) {
  const turn = execution();
  if (
    turn &&
    turn.tools.length < 32 &&
    /^[a-z][a-zA-Z.]{0,39}$/.test(name) &&
    /^[a-zA-Z_]{1,38}$/.test(result)
  )
    turn.tools.push({ name, result, ...(count !== undefined && { count }) });
}

export function modelAttempt(deployment: string, limit: number, effort: string, format: string) {
  const turn = execution();
  if (!turn || turn.models.length >= 12) return;
  const attempt: Execution['models'][number] = {
    model: ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'].includes(deployment) ? deployment : 'other',
    limit,
    effort,
    format,
    result: 'error',
  };
  turn.models.push(attempt);
  return () => {
    attempt.result = 'ok';
  };
}
