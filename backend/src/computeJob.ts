import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { SQSClient } from '@aws-sdk/client-sqs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AttachmentStore } from './attachments/attachmentStore';
import { AttachmentProcessingQueue } from './attachments/attachmentProcessor';
import { AttachmentUsageLedger } from './attachments/attachmentUsage';
import { loadContextualFeatureConfig } from './contextConfig';
import { sessionEraser,fileKeys } from './state/runtime';
import { mediaProcessor, stateDependencies } from './computeDependencies';
import { drainBatches, workerRole } from './computeMode';
import { deliverMedia, mediaClient, mediaKey, receiveMedia } from './attachments/mediaQueue';
import { withErasureAdmission, SqsErasureQueue, UxErasureWorker, createUserDataEraser, loadUxErasureConfig } from './uxErasureWorker';
import { ProHandoverWorker } from './pro/proHandoverWorker';
import { job, monitor } from './telemetry';

// Each execution is finite. No HTTP listener, polling daemon or embedded scheduler.
async function main() {
  const role = workerRole(process.env);
  const credential = new DefaultAzureCredential();
  const revision = readFileSync(join(__dirname, 'revision'), 'utf8').trim();
  const telemetry = monitor(role, revision, credential);
  try {
    const config = loadContextualFeatureConfig();
    const account = process.env.AZURE_STORAGE_ACCOUNT!;
    const { awsCredentials, chatQuota, proStore, proService } = stateDependencies(config, credential, account);
    if (!proStore || !proService) throw Error('Pro storage required');
    const container = new BlobServiceClient('https://' + account + '.blob.core.windows.net', credential)
      .getContainerClient(config.sessionContainerName);
    if (role === 'media') {
      const store = new AttachmentStore(container,undefined,fileKeys(credential));
      const processor = new AttachmentProcessingQueue(store, mediaProcessor(config.attachments, credential),
        new AttachmentUsageLedger(proStore, config.attachments), 1);
      return await receiveMedia(mediaClient(account, credential), mediaClient(account, credential, true),
        async text => deliverMedia(text, await mediaKey(container, false), store, processor));
    }
    if (role === 'renewals') {
      if (!config.oneHookDataApiUrl) throw Error('State required for renewals');
      await job('pro.renew', () => proService.runDue());
      return;
    }
    const queueUrl = role === 'erasure' ? process.env.UX_ERASURE_QUEUE_URL : config.pro.entitlementQueueUrl;
    const expected = role === 'erasure' ? 'UxErasure' : 'MrOneHookEntitlements';
    const sqs = loadUxErasureConfig({ UX_ERASURE_QUEUE_URL:queueUrl });
    const accountId = config.oneHookDataApiAwsRoleArn.split(':')[4];
    if (!sqs.configured || sqs.problems.length || sqs.queueUrl !==
        'https://sqs.ap-south-1.amazonaws.com/' + accountId + '/OneHook-Matching-gamma-' + expected)
      throw Error('Expected gamma SQS queue');
    const queue = new SqsErasureQueue(new SQSClient({region:sqs.region, credentials:awsCredentials}), sqs.queueUrl, 1);
    if (role === 'erasure' && !chatQuota) throw Error('Erasure requires quota storage');
    if (role === 'handover' && !config.oneHookDataApiUrl) throw Error('State required for handover');
    const worker = role === 'erasure' ? new UxErasureWorker({
      queue, concurrency:sqs.concurrency,
      eraser:withErasureAdmission(sqs.queueUrl, awsCredentials, createUserDataEraser(sessionEraser(container,credential), chatQuota,
        { attachments:new AttachmentStore(container), pro:proService })),
    }) : new ProHandoverWorker(queue, proService);
    const stop = new AbortController();
    const cancel = () => { stop.abort(); void worker.stop(); };
    process.once('SIGTERM', cancel);
    try {
      await job(role === 'erasure' ? 'erasure.poll' : 'pro.poll',
        () => drainBatches(() => worker.pollOnce(), () => stop.signal.aborted, role === 'erasure' ? 2 : 4));
    } finally { process.off('SIGTERM', cancel); }
  } finally { await telemetry?.flush(); }
}

if (require.main === module) {
  main().catch(() => {
    // Neither an SDK exception nor a queue payload belongs on stdout.
    console.error('Isolated gamma job failed');
    process.exitCode = 1;
  });
}
