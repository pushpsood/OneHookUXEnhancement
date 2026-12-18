import { randomUUID } from 'node:crypto';
import { route } from './cases.mjs';

// One case per rating version, independent of PR numbers and branch names.
export function initial(c, cfg) {
  const { repo, bot, reviewers } = cfg.binding;
  if (repo !== 1326883329 || bot !== 370386274 || !reviewers?.length) throw Error('Untrusted repository');
  return {
    report: c,
    binding: {
      id: c.id,
      operation: randomUUID(),
      repo,
      bot,
      reviewers,
      branch: 'codex/mr-feedback-' + c.key.slice(0, 20),
      scenario: c.scenario,
    },
    last: 'Investigating',
  };
}

export function links(s) {
  // A linked ticket owns only its API run. The parent continues to own
  // GitHub, deployment and baseline callbacks for the shared fix.
  if (s.related) return s.replayJob?.run ? ['run-' + s.replayJob.run] : [];
  const values = [
    s.binding.pr && 'pr-' + s.binding.pr,
    s.head && 'sha-' + s.head,
    s.merge && 'sha-' + s.merge,
    ...[s.proofRun, s.validationRun, s.baselineJob?.run, s.replayJob?.run]
      .filter(Boolean)
      .map((n) => 'run-' + n),
  ];
  return values.filter(Boolean);
}

export async function advance(s, api) {
  const c = s.report;
  if (s.finished) return;
  if (!s.resolved && !(await api.valid())) {
    s.last = 'superseded';
    if (s.board) await api.board();
    s.finished = true;
    await api.save();
    return;
  }
  if (!s.board) await api.board();
  let outcome = c.action;
  if (c.action === 'fix' && !s.needs?.length) {
    const parent = await api.related();
    if (parent) {
      s.related = parent.board;
      outcome = 'related';
      if (parent.resolved && parent.merge && parent.release) {
        const replay = await api.replayDuplicate(parent);
        outcome = replay === false ? 'gamma replay failed' : 'awaiting gamma replay';
        const proof = { revision: parent.merge, replay, release: parent.release };
        s.binding.pr = parent.binding.pr;
        if (replay && (await api.resolveDuplicate(proof))) {
          Object.assign(s, {
            resolved: true,
            done: true,
            merge: parent.merge,
            replay,
            release: parent.release,
          });
          outcome = 'verified duplicate';
        }
      }
    } else {
      // Recovery may promote a report after an earlier investigation ended
      // without a fix. Its new investigation then owns its own links.
      delete s.related;
      const io = await api.adapters();
      if (s.prepared && s.head === s.prepared.from && (await io.snapshot()).pr.head.sha === s.prepared.to) {
        s.head = s.prepared.to;
        if (s.prepared.base) s.binding.base = s.prepared.base;
        delete s.proof;
      }
      const ready = s.resolved ? true : await io.baseline();
      outcome = ready === null ? 'reproducing in gamma' : ready ? await route(c, s, io) : 'unconfirmed';
    }
  }
  if (s.needs?.length) {
    c.scope = s.needs.join(', ');
    outcome = 'handoff';
  }
  s.last = outcome;
  if (!s.resolved && !(await api.reflect())) s.last = 'superseded';
  await api.board();
  s.finished =
    !!s.done || ['handoff', 'investigate', 'closed', 'unconfirmed', 'superseded', 'blocked'].includes(s.last);
  await api.save();
}
