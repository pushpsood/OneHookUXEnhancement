import { monitor, job, span } from '../telemetry';
import { app } from '@azure/functions';
import { getBearerTokenProvider, ManagedIdentityCredential } from '@azure/identity';
import { QueueClient } from '@azure/storage-queue';
import { ContainerClient } from '@azure/storage-blob';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OpenAI } from 'openai';
import { DiagnosisAgent } from './diagnosis';
import { AzureChatModel } from '../agent/model';
import { BlobInbox, EvidenceIncident } from './inbox';
import { AzureReviewQueue, deliveryContext } from './queue';
import { receiptKey } from './receipt';
import { FeedbackAgent } from './reviewer';
import { FeedbackWorker } from './worker';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error('Missing worker configuration: ' + name);
  return value;
}

const revision = process.env.ONEHOOK_STAGE === 'gamma'
  ? readFileSync(join(__dirname, '../revision'), 'utf8').trim() : '';
const credential = new ManagedIdentityCredential({ clientId: process.env.ReviewQueue__clientId ?? '' });
const telemetry = monitor('feedback', revision, credential);

async function initialize() {
  if (required('ONEHOOK_STAGE') !== 'gamma') throw Error('Feedback is restricted to gamma');
  required('ReviewQueue__clientId');
  const container = new ContainerClient(required('FEEDBACK_CONTAINER_URL'), credential);
  const keys = await receiptKey(container, false);
  const deployment = required('ONEHOOK_TRIAGE_MODEL');
  if (deployment !== 'gpt-6-luna') throw Error('Unexpected triage model');
  const client = new OpenAI({
    baseURL: required('AZURE_OPENAI_ENDPOINT').replace(/\/$/, '') + '/openai/v1',
    apiKey: getBearerTokenProvider(credential, 'https://cognitiveservices.azure.com/.default'),
    maxRetries: 0,
  });
  const diagnosis = new DiagnosisAgent(new AzureChatModel(client, 'gpt-6.2-sol'), new AzureChatModel(client, 'gpt-6.3-astra'));
  const agent = new FeedbackAgent(new AzureChatModel(client, deployment));
  const engineering = new QueueClient('https://ohreviewgammaag8rob.queue.core.windows.net/review-events', credential);
  const queue = new AzureReviewQueue(required('FEEDBACK_QUEUE_ACCOUNT'), credential);
  return new FeedbackWorker(new BlobInbox(container, queue), keys, agent,
    queue, Date.now, revision, async (ref,kind='intake') => {
      await engineering.sendMessage(JSON.stringify({ kind, ref }), { abortSignal: AbortSignal.timeout(4000) });
    }, diagnosis, process.env.GAMMA_FEEDBACK_FIXTURES);
}

let active: Promise<FeedbackWorker> | undefined;
function worker() {
  return active ??= span('feedback.initialize', initialize).catch(() => {
    active = undefined;
    throw Error('Feedback worker bootstrap unavailable');
  });
}

app.storageQueue('reviewFeedback', {
  queueName: 'mr-feedback',
  connection: 'ReviewQueue',
  handler: async (message, context) => {
    const count = Number(context.triggerMetadata?.dequeueCount ?? context.triggerMetadata?.DequeueCount ?? 1);
    const { event, parent } = deliveryContext(message);
    try {
      await job('feedback.deliver', async () =>
        (await worker()).deliver(event, Number.isSafeInteger(count) ? count : 1), parent);
    }
    catch (error) {
      if (error instanceof EvidenceIncident) return;
      // Do not echo SDK errors, event contents, member references or notes into logs.
      context.error('Feedback delivery failed', { dequeueCount: count });
      throw Error('Feedback delivery failed');
    } finally { await telemetry?.flush(); }
  },
});

app.timer('recoverFeedback', {
  schedule: '0 * * * * *', useMonitor: true,
  handler: async () => {
    try { await job('feedback.recover', async () => (await worker()).recover()); }
    catch { throw Error('Feedback recovery failed'); }
    finally { await telemetry?.flush(); }
  },
});
