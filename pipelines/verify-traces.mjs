// Query synthetic request IDs and aggregate successful scheduler runs on this revision.
// Do not log credentials, arbitrary KQL rows, HTTP error bodies or workspace contents.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const { BUILD_SOURCEVERSION: revision, TEST_RESULTS: results, DEPLOY_STAGE: stage } = process.env;
assert.ok(stage === 'gamma' && results && /^[0-9a-f]{40}$/.test(revision));
const ids = readFileSync(join(results, 'gamma-traces.txt'), 'utf8').trim().split(/\s+/);
assert.ok(ids.length <= 512 && ids.every(id => /^[a-f0-9]{32}$/.test(id)));
const az = (...args) => execFileSync('az', [...args, '--only-show-errors', '-o', 'tsv'], { encoding: 'utf8' }).trim();
const workspace = az('resource', 'show', '-g', 'onehook-chatbot-rg', '-n', 'mr-onehook-traces-gamma-ag8rob',
  '--resource-type', 'Microsoft.OperationalInsights/workspaces', '--api-version', '2023-09-01', '--query', 'properties.customerId');
assert.match(workspace, /^[a-f0-9-]{36}$/i);
const token = az('account', 'get-access-token', '--resource', 'https://api.loganalytics.io', '--query', 'accessToken');
const query = `MrOneHookTrace_CL
| where Revision == "${revision}" and TraceId in (${ids.map(id => '"' + id + '"').join(',')})
| summarize publicReject=countif(Operation == "api.public" and Status == 400 and Outcome == "rejected"),
    member=countif(Operation == "api.member" and Status == 200 and Outcome == "ok"),
    visitor=countif(Operation == "api.public" and Status == 200 and Outcome == "ok"),
    sol=countif(Service == "api" and Operation == "model.sol" and Outcome == "ok"),
    luna=countif(Service == "api" and Operation == "model.luna" and Outcome == "ok"),
    reviewer=countif(Service == "feedback" and Operation == "model.luna" and Outcome == "ok"),
    probe=countif(Service == "feedback" and Operation == "feedback.ci" and Outcome == "ok"),
    engineering=countif(Operation in ("feedback.review","feedback.dispatch","feedback.diagnose")),
    enqueue=make_set_if(SpanId, Operation == "feedback.enqueue" and Outcome == "ok"),
    delivery=make_set_if(ParentId, Service == "feedback" and Operation == "feedback.deliver" and Outcome in ("ok","degraded"))
    by TraceId
| summarize rejected=sum(publicReject), drafted=countif(member > 0 and sol > 0),
    quick=countif(member > 0 and luna > 0), homepage=countif(visitor > 0 and luna > 0), triage=countif(reviewer > 0 and probe == 1 and array_length(set_intersect(enqueue, delivery)) > 0),
    leaked=sum(engineering), enqueued=sum(array_length(enqueue)),
    linked=countif(array_length(set_intersect(enqueue, delivery)) > 0)
| extend scheduled = toscalar(MrOneHookTrace_CL
| where Revision == "${revision}" and TimeGenerated > ago(15m)
| where Outcome == "ok" and (
    (Service == "erasure" and Operation == "erasure.poll") or
    (Service == "handover" and Operation == "pro.poll") or
    (Service == "renewals" and Operation == "pro.renew"))
| distinct Service | count)`;
// Azure can acknowledge ingestion several minutes before the rows are queryable.
let counts;
for (let attempt = 0; attempt < 49; attempt++) {
  if (attempt) await delay(10000);
  const res = await fetch('https://api.loganalytics.azure.com/v1/workspaces/' + workspace + '/query', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, timespan: 'PT1H' }),
  }).catch(() => null);
  if (!res || res.status === 429 || res.status >= 500) continue;
  assert.ok(res.ok, 'Gamma Monitor query returned HTTP ' + res.status);
  const [rejected, drafted, quick, homepage, triage, leaked, enqueued, linked, scheduled] = (await res.json()).tables[0].rows[0];
  counts = { rejected, drafted, quick, homepage, triage, leaked, enqueued, linked, scheduled };
  // The paired journey includes one icebreaker and three independent short invitations.
  if (rejected && drafted && quick >= 4 && homepage && triage && leaked === 0 && enqueued === 1 && linked && scheduled === 3) {
    console.log('Verified public rejection, Sol advice, Luna homepage, icebreaker and three short drafts, isolated classifier probe, exactly one queued review across both ratings without engineering dispatch and all three independent schedules.');
    process.exit(0);
  }
}
throw Error('Gamma trace verification incomplete after waiting for ingestion. Counts ' + JSON.stringify(counts));
