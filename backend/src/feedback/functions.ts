import { monitor, job, span } from '../telemetry';
import { app } from '@azure/functions';
import { getBearerTokenProvider, ManagedIdentityCredential } from '@azure/identity';
import { QueueClient } from '@azure/storage-queue';
import { ContainerClient } from '@azure/storage-blob';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AzureOpenAI } from 'openai';
import { AzureChatModel } from '../agent/model';
import { BlobInbox } from './inbox';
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
  const deployment = required('AZURE_OPENAI_DEPLOYMENT');
  const client = new AzureOpenAI({
    endpoint: required('AZURE_OPENAI_ENDPOINT'), deployment, apiVersion: '2024-02-15-preview',
    azureADTokenProvider: getBearerTokenProvider(credential, 'https://cognitiveservices.azure.com/.default'),
  });
  const agent = new FeedbackAgent(new AzureChatModel(client, deployment));
  const engineering = new QueueClient('https://ohreviewgammaag8rob.queue.core.windows.net/review-events', credential);
  return new FeedbackWorker(new BlobInbox(container), keys, agent,
    new AzureReviewQueue(required('FEEDBACK_QUEUE_ACCOUNT'), credential), Date.now, revision, async ref => {
      await engineering.sendMessage(JSON.stringify({ kind:'intake', ref }), { abortSignal: AbortSignal.timeout(4000) });
    });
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
    catch {
      // Do not echo SDK errors, event contents, member references or notes into logs.
      context.error('Feedback delivery failed', { dequeueCount: count });
      throw Error('Feedback delivery failed');
    } finally { await telemetry?.flush(); }
  },
});

app.timer('recoverFeedback', {
  schedule: '0 */5 * * * *', useMonitor: true,
  handler: async () => {
    try { await job('feedback.recover', async () => (await worker()).recover()); }
    catch { throw Error('Feedback recovery failed'); }
    finally { await telemetry?.flush(); }
  },
});
