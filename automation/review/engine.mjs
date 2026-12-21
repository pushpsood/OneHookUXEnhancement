import { assessProof, investigate } from './research.mjs';
import { proved } from './candidate-proof.mjs';
import { randomUUID } from 'node:crypto';
import { Budget, pause, recover, resume, note } from './investigation.mjs';
import { screen } from './workflow.mjs';
import { watched } from './lifecycle.mjs';
import { replayGap } from './replay-plan.mjs';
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
    s.binding.pr && s.binding.branch && 'branch-' + s.binding.branch.slice(6),
    s.head && 'sha-' + s.head,
    s.merge && 'sha-' + s.merge,
    ...[
      s.proofRun,
      s.validationRun,
      s.baselineJob?.run,
      s.replayJob?.run,
      s.research?.control?.run,
      s.research?.probe?.run,
      s.research?.verification?.run,
    ]
      .filter(Boolean)
      .map((n) => 'run-' + n),
  ];
  return values.filter(Boolean);
}

// Only an explicit operator reconcile can revisit a legacy manual case.
export function reopenEvidence(s, latest) {
  if (
    !s?.finished ||
    s.last !== 'investigate' ||
    s.report.action !== 'investigate' ||
    latest?.action !== 'investigate' ||
    !latest.replayOnly ||
    latest.key !== s.report.key ||
    s.investigation ||
    s.head ||
    s.binding.pr ||
    s.resolved ||
    s.needs?.length
  )
    return false;
  s.report = latest;
  s.finished = false;
  return true;
}

function gapFor(s) {
  const c = s.report;
  if (
    s.plan ||
    s.head ||
    s.baselineJob ||
    s.baseline ||
    s.binding.pr ||
    s.proposal ||
    s.merge ||
    s.resolved ||
    s.related ||
    s.needs?.length ||
    c.connected ||
    !c.diagnosis ||
    c.scope !== 'Mr. OneHook' ||
    !(c.action === 'fix' || c.replayOnly) ||
    ['memory', 'files', 'commonGround'].includes(c.scenario)
  )
    return;
  return replayGap(c);
}

// An operator can refresh the explanation on an old, never-run case. Keep
// the ledger, ignore superseded rows and never consume queued guidance.
export function refreshEvidence(s, row) {
  if (
    !s.finished ||
    !['unconfirmed', 'paused'].includes(s.last) ||
    (s.paused && s.investigation?.reason !== 'baseline') ||
    row?.c?.key !== s.report.key ||
    row.data.guidance
  )
    return false;
  const gap = gapFor(s);
  if (!gap) return false;
  s.evidenceGap = gap;
  s.paused = s.finished = false;
  return true;
}

// Reopen once, with the lease held. Guidance never authorizes a write.
// A second experiment on another release is allowed only for a proven miss.
export async function revisit(s, row, io) {
  const c = row?.c;
  if (
    !s.finished ||
    !c ||
    c.key !== s.report.key ||
    c.ref !== s.report.ref ||
    c.action !== s.report.action ||
    row.data.guidance ||
    row.data.ticket?.helpful !== false ||
    row.data.ticket?.scope !== 'personal' ||
    row.data.ticket?.status !== 'open' ||
    row.data.ticket?.engineering?.caseKey !== c.key ||
    io.fixture ||
    s.done ||
    s.reverted ||
    s.prepared ||
    !gapFor(s)
  )
    return false;
  if (!s.research && s.last === 'needs evidence' && !s.paused) {
    s.report = c;
    s.evidenceGap = gapFor(s);
    if (!s.evidenceGap) return false;
  } else {
    const r = s.research;
    if (
      s.last !== 'paused' ||
      !s.paused ||
      s.investigation?.reason !== 'evidence' ||
      r?.outcome !== 'reproduced' ||
      !r.probePassed ||
      r.before ||
      r.verification
    )
      return false;
    const revision = await io.currentRevision();
    if (revision === r.revision) return false;
    r.before = { revision: r.revision, run: r.probe.run, digest: r.probe.digest };
    r.revision = revision;
    delete r.outcome;
    s.paused = false;
  }
  s.finished = false;
  s.last = 'Investigating';
  return true;
}

export async function advance(s, api) {
  const c = s.report;
  if (s.reverted || s.done || s.adminClosure) return;
  if (s.monitor) {
    if (!(await api.valid())) return;
    if ((await api.recurred?.()) || Date.now() >= s.monitor.until) {
      const reason = Date.now() >= s.monitor.until ? 'review_due' : 'recurrence';
      delete s.monitor;
      delete s.nextReview;
      s.last = pause(s, reason);
      s.finished = true;
      await api.save();
      await api.reflect();
      await api.board();
    } else {
      s.nextReview = Math.min(s.monitor.until, Date.now() + 86400000);
      await api.save();
    }
    return;
  }
  if (watched(s) && s.finished && !s.paused && ['closed', 'blocked'].includes(s.last)) {
    s.finished = false;
    s.needsReview = true;
  }
  if (
    s.finished &&
    !['unconfirmed', 'paused', 'gamma replay failed', 'manual revision needed'].includes(s.last)
  )
    return;
  if (!s.resolved && !(await api.valid())) {
    s.last = 'superseded';
    if (s.board) await api.board();
    s.finished = true;
    await api.save();
    return;
  }
  if (s.finished && !s.paused) pause(s, 'legacy');
  if (s.paused) {
    const command = await api.guidance?.();
    if (resume(s, command)) await api.save();
    else if (s.finished && !command) {
      if (!watched(s)) return;
      const io = await api.adapters();
      await screen(io, s, await io.snapshot(), true);
      await api.save();
      if (s.paused) return;
    }
  }
  if (!s.board) await api.board();
  let outcome = s.paused ? 'paused' : c.action;
  try {
    const gap = s.evidenceGap || (!s.paused && !s.investigation && gapFor(s));
    if (gap && !s.paused) {
      s.evidenceGap = gap;
      outcome =
        api.research && gapFor(s) && !['harness', 'timeline', 'history'].includes(gap)
          ? await investigate(s, { ...api.research(), valid: api.valid })
          : 'needs evidence';
    } else if (!s.paused && c.action === 'investigate' && c.replayOnly && !s.needs?.length) {
      const io = api.evidence();
      const result = await io.baseline();
      if (result === null) outcome = 'reproducing in gamma';
      else if (result) {
        if (api.research) await assessProof(s, { ...api.research(), valid: api.valid });
        outcome = pause(s, 'confirmed');
      } else outcome = await recover(s, (await io.failureKind?.('baseline')) ?? 'baseline', io);
    } else if (!s.paused && c.action === 'fix' && !s.needs?.length) {
      const parent = await api.related();
      if (parent) {
        s.related = parent.board;
        outcome = 'related';
        if (parent.resolved && parent.merge && parent.release) {
          const replay = await api.replayDuplicate(parent);
          outcome = replay === false ? 'gamma replay failed' : 'awaiting gamma replay';
          const proof = { revision: parent.merge, replay, release: parent.release };
          s.binding.pr = parent.binding.pr;
          s.binding.base = parent.binding.base;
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
        if (
          !s.resolved &&
          s.prepared &&
          s.head === s.prepared.from &&
          s.prepared.proof === s.proofRun &&
          proved(s, s.prepared.to, s.prepared.base) &&
          (await io.snapshot()).pr.head.sha === s.prepared.to
        ) {
          delete s.pendingComments;
          s.head = s.prepared.to;
          delete s.validationRun;
          if (s.prepared.base) s.binding.base = s.prepared.base;
          delete s.proof;
        }
        const ready = s.resolved ? true : await io.baseline();
        outcome = ready === null ? 'reproducing in gamma' : ready ? await route(c, s, io) : 'baseline failed';
        const failed = {
          'candidate failed': 'candidate',
          'regression unproven': 'reproduction',
          unconfirmed: 'draft',
          'baseline failed': 'baseline',
          'gamma replay failed': 'verification',
          'validation failed': 'validation',
          'regression verification failed': 'validation',
          'manual revision needed': 'revision',
        }[outcome];
        if (failed) {
          const reason = (await io.failureKind?.(failed)) ?? failed;
          outcome = await recover(s, reason, io);
        }
      }
    }
    if (s.related && outcome === 'gamma replay failed') outcome = pause(s, 'verification');
  } catch (error) {
    if (s.resolved) throw error;
    if (error instanceof Budget) outcome = pause(s, 'budget');
    else if (
      / status (408|429|5\d\d)\b/.test(error.message) ||
      ['TimeoutError', 'AbortError'].includes(error.name) ||
      ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.cause?.code)
    ) {
      outcome = await recover(s, 'infrastructure', { save: api.save, classify: api.classify });
    } else throw error;
  }
  if (s.needs?.length) {
    c.scope = s.needs.join(', ');
    outcome = 'handoff';
  }
  if (s.investigation && outcome !== s.last && !s.paused)
    note(s, 'phase', { code: outcome.replaceAll(' ', '_').toLowerCase() });
  if (watched(s) && !s.resolved) {
    if (s.last !== outcome || !s.phaseSince || s.phaseHead !== s.head) {
      s.phaseSince = Date.now();
      s.phaseHead = s.head;
      delete s.reminder;
    }
    const urgent = [
      'manual merge needs investigation',
      'merge evidence missing',
      'branch changed',
      'branch deleted',
      'merge conflict',
      'gamma deployment failed',
      'gamma revision changed',
      'merge changed',
      'PR identity changed',
    ].includes(outcome);
    const stale =
      [
        'waiting',
        'waiting for review',
        'validation pending',
        'awaiting gamma replay',
        'awaiting gamma verification',
        'repository checks blocked',
        'draft',
      ].includes(outcome) && Date.now() - s.phaseSince >= 86400000;
    if (urgent || stale) s.reminder ??= { operation: randomUUID(), tries: 0 };
  }
  s.last = outcome;
  await api.save();
  if (!s.resolved && !(await api.reflect())) s.last = 'superseded';
  await api.board();
  if (s.last === 'paused') {
    s.finished = true;
    await api.save();
    return;
  }
  s.finished =
    !!s.done ||
    ['handoff', 'investigate', 'needs evidence', 'closed', 'unconfirmed', 'superseded', 'blocked'].includes(
      s.last,
    );
  await api.save();
}
