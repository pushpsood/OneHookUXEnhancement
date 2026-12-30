import { mediaProcessor, stateDependencies } from './computeDependencies';
import { externalWorkers } from './computeMode';
import { mediaPublisher } from './attachments/mediaQueue';
import { monitor } from './telemetry';
import { memberOutput } from './agent/memberOutput';
import { AzureReviewQueue } from './feedback/queue';
import { startFeedback } from './feedback/runtime';
import { AzureChatModel, ModelRouter } from './agent/model';
import { RecommendationPlanner, type Retrieve } from './agent/recommendations';
import { createOneHookApiClient } from './oneHookApiClient';
import { MemberMemory } from './agent/memory';
import { ActionStore } from './agent/actions';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlobTurnJournal } from './agent/turnJournal';
import { productGuide } from './knowledge/product';
import dotenv from 'dotenv';
import { AzureOpenAI, OpenAI } from 'openai';
import { DefaultAzureCredential, getBearerTokenProvider } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { loadContextualFeatureConfig } from './contextConfig';
import type { ContextualServices } from './contextRoutes';
import { createApp } from './app';
import { hybridEnabled,rollbackStores,gammaStores,sessionEraser,fileKeys } from './state/runtime';
import { PlaintextChatSessionStore,type ChatSessionStoreOptions } from './plaintextChatSessionStore';
import { OneHookDataClient, type RequestSigner } from './oneHookDataClient';
import { disabledSuggestionRecorder } from './matchingSuggestionClient';
import { MatchingStatusClient } from './matchingStatusClient';
import { SigV4RequestSigner } from './sigv4Signer';
import { SQSClient } from '@aws-sdk/client-sqs';
import {
  SqsErasureQueue,
  UxErasureWorker,
  createUserDataEraser, withErasureAdmission,
  loadUxErasureConfig,
} from './uxErasureWorker';
import { ProHandoverWorker, ProRenewalScheduler } from './pro/proHandoverWorker';
import { AttachmentStore } from './attachments/attachmentStore';
import { AttachmentProcessingQueue } from './attachments/attachmentProcessor';
import { AttachmentUsageLedger } from './attachments/attachmentUsage';
import { createMessageCertificateVerifier } from './messageCertificates';

dotenv.config();
const external = externalWorkers(process.env);
const credential = new DefaultAzureCredential();
const revisionFile = join(__dirname, 'revision');
const revision = existsSync(revisionFile) ? readFileSync(revisionFile, 'utf8').trim() : '';
const telemetry = monitor('api', revision, credential);

const corsAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

// OpenAI Setup
const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
const apiVersion = "2024-02-15-preview"; // adjust as needed
const deployment = process.env.AZURE_OPENAI_DEPLOYMENT || "gpt-4o";
if (!process.env.AZURE_OPENAI_DEPLOYMENT) {
  console.warn('[WARN] AZURE_OPENAI_DEPLOYMENT not set, defaulting to "gpt-4o"');
}

const scope = "https://cognitiveservices.azure.com/.default";
const azureADTokenProvider = getBearerTokenProvider(credential, scope);

const client = new AzureOpenAI({ 
  endpoint, 
  azureADTokenProvider, 
  apiVersion, 
  deployment 
});

// Optional alternate Azure deployments on the same endpoint. No additional
// model is required to run the service and no member data leaves this account.
// The older public-chat API version cannot enforce the member turn schema.
const memberDeployment = (name: string) => new AzureChatModel(new AzureOpenAI({
  endpoint, azureADTokenProvider, apiVersion: '2024-10-21', deployment: name,
}), name, memberOutput);
const alternate = (name?: string) => name && name !== deployment ? memberDeployment(name) : undefined;
// v1 avoids binding the newer text deployments to a legacy preview API.
const advisor = process.env.ONEHOOK_ADVISOR_MODEL;
const quick = process.env.ONEHOOK_QUICK_MODEL;
const routed = process.env.ONEHOOK_STAGE === 'gamma' && !!(advisor || quick);
if (routed && (advisor !== 'gpt-6.2-sol' || quick !== 'gpt-6-luna' || !endpoint)) {
  throw Error('Incomplete gamma text model configuration');
}
const textClient = routed ? new OpenAI({
  baseURL: endpoint!.replace(/\/$/, '') + '/openai/v1', apiKey: azureADTokenProvider, maxRetries: 0,
}) : undefined;
const memberModel = textClient
  ? new ModelRouter(new AzureChatModel(textClient, advisor!, memberOutput),
    new AzureChatModel(textClient, quick!, memberOutput), undefined, true)
  : new ModelRouter(memberDeployment(deployment),
  alternate(process.env.AZURE_OPENAI_FAST_DEPLOYMENT), alternate(process.env.AZURE_OPENAI_FALLBACK_DEPLOYMENT));

// Blob Storage Setup
const storageAccountName = process.env.AZURE_STORAGE_ACCOUNT;
const containerName = process.env.AZURE_STORAGE_CONTAINER || 'codecontext';
let blobServiceClient: BlobServiceClient | undefined;
if (storageAccountName) {
  blobServiceClient = new BlobServiceClient(
    `https://${storageAccountName}.blob.core.windows.net`,
    credential
  );
}

const productContext = productGuide(async () => {
  if (!blobServiceClient) throw new Error('Storage unavailable');
  const guide = blobServiceClient.getContainerClient(containerName).getBlobClient('CRUX.md');
  const data = await guide.downloadToBuffer(0, undefined, { abortSignal: AbortSignal.timeout(1500) });
  return data.toString('utf8');
});

// Authenticated product/connection context is isolated from anonymous chat and disabled by default.
const contextualConfig = loadContextualFeatureConfig();

const { awsCredentials, chatQuota, proStore, proService } =
  stateDependencies(contextualConfig, credential, storageAccountName);

let contextualServices: ContextualServices | undefined;
if (contextualConfig.ready && blobServiceClient) {
  const sessionContainer = blobServiceClient.getContainerClient(contextualConfig.sessionContainerName);
  const attachmentStore = new AttachmentStore(sessionContainer,undefined,fileKeys(credential));
  // A deleted or expired session takes the files sent in it along.
  const options:ChatSessionStoreOptions={
    onSessionDeleted: async (subject, ids) => {
      for (const id of ids) await attachmentStore.delete(subject, id);
    },
  };
  const rollback=hybridEnabled()&&process.env.ONEHOOK_GAMMA_HYBRID==='encrypted-blob-v1'
    ? rollbackStores(sessionContainer,credential,options):undefined;
  const hybrid=hybridEnabled()&&!rollback?gammaStores(sessionContainer,credential,options):undefined;
  if(hybrid){
    const warm=async()=>{
      try{if(await hybrid.warm())return;}
      catch{console.error('Gamma state warmup failed');}
      setTimeout(warm,300_000).unref();
    };
    void warm();
    const sweep=async()=>{
      try{await hybrid.sweep((pk,ids)=>attachmentStore.deleteSavedByPartition(pk,ids));}
      catch{console.error('Gamma retention check failed');}
      finally{setTimeout(sweep,15*60_000).unref();}
    };
    setTimeout(sweep,30_000).unref();
  }
  const sessionStore=hybrid?.sessions??rollback?.sessions??new PlaintextChatSessionStore(sessionContainer,options);
  if (contextualConfig.sessionStorageEnabled && !contextualConfig.sessionStorageReady) {
    console.warn('[WARN] Chat session storage is enabled but unavailable:', contextualConfig.sessionMissing.join(', '));
  }
  // The OneHook AWS routes are AWS_IAM only, so every call is SigV4-signed.
  const dataApiSigner: RequestSigner = new SigV4RequestSigner(
    contextualConfig.oneHookDataApiAwsRegion,
    contextualConfig.oneHookDataApiAwsService,
    awsCredentials,
  );
  const dataClient = OneHookDataClient.withSigner(
    contextualConfig.oneHookDataApiUrl,
    dataApiSigner,
    contextualConfig.dataApiTimeoutMs,
  );
  // Match messages and match-chat files arrive only as Chat message certificates. The verifying keys come
  // from MESSAGE_CERTIFICATE_JWKS, else from Chat's IAM-only key route (same signer; cached 10 minutes).
  const certificates = createMessageCertificateVerifier(
    { jwks: contextualConfig.messageCertificateJwks, chatApiUrl: contextualConfig.oneHookChatApiUrl },
    { signer: dataApiSigner, timeoutMs: contextualConfig.dataApiTimeoutMs },
  );
  if (certificates.problem) {
    console.warn('[WARN] Message certificates cannot be verified (match messages and files are refused with 503):', certificates.problem);
  }
  // Only the internal profile read is wired for chat. State remains available for account questions.
  const recommendationsEnabled = Boolean(contextualConfig.oneHookMatchingApiUrl);
  if (!recommendationsEnabled) {
    console.warn('[WARN] OneHook recommendations are off (needs ONEHOOK_MATCHING_API_URL)');
  }
  // Free-tier daily message counters (Azure Table Storage, managed identity). Missing config means free
  // members get 503 (never unlimited); paid members are unaffected.
  if (!chatQuota) console.warn('[WARN] AZURE_CHAT_QUOTA_TABLE is not set; free members cannot chat');
  // Attachments: vision (the chat deployment, image input), transcription and Document Intelligence.
  let attachments: ContextualServices['attachments'];
  const attachmentConfig = contextualConfig.attachments;
  if (attachmentConfig.missing.length > 0) console.warn('[WARN] Chat attachments are off:', attachmentConfig.missing.join(', '));
  if (attachmentConfig.ready && proStore) {
    const processor = mediaProcessor(attachmentConfig, credential);
    const usage = new AttachmentUsageLedger(proStore, attachmentConfig);
    attachments = { store: attachmentStore, processor, usage, queue: external.has('media')
      ? mediaPublisher(storageAccountName!, sessionContainer, credential)
      : new AttachmentProcessingQueue(attachmentStore, processor, usage) };
  }
  const feedback = contextualConfig.stage === 'gamma' && process.env.FEEDBACK_QUEUE_ACCOUNT
    ? startFeedback(sessionContainer, new AzureReviewQueue(process.env.FEEDBACK_QUEUE_ACCOUNT, credential), hybrid?.protect) : undefined;
  const matchingStatus = new MatchingStatusClient(contextualConfig.oneHookDataApiUrl, dataApiSigner, contextualConfig.dataApiTimeoutMs);
  const retrieve: Retrieve | undefined = recommendationsEnabled ? (() => {
    const matchingApi = createOneHookApiClient({
      baseUrl: contextualConfig.oneHookMatchingApiUrl, signer: dataApiSigner, timeoutMs: contextualConfig.dataApiTimeoutMs,
    });
    return (input, signal) => matchingApi.recommendProfilesInternal(input, signal);
  })() : undefined;
  contextualServices = {
    recommendations: new RecommendationPlanner(textClient ? new AzureChatModel(textClient, quick!) : memberModel,
      textClient ? new AzureChatModel(textClient, advisor!) : memberModel, retrieve, Date.now, subject => matchingStatus.get(subject)),
    client,
    deployment,
    model: memberModel,
    ...(feedback && { feedback, desk: feedback }),
    dataClient,
    ...(proService ? { pro: proService } : {}),
    ...(attachments ? { attachments } : {}),
    ...(chatQuota ? { chatQuota } : {}),
    suggestionRecorder: { ...disabledSuggestionRecorder, mode: subject => matchingStatus.get(subject) },
    sessionStore,
    memory: new MemberMemory(hybrid?.cells??rollback?.cells??sessionContainer),
    actions: new ActionStore(hybrid?.cells??rollback?.cells??sessionContainer),
    journal: new BlobTurnJournal(hybrid?.cells??rollback?.cells??sessionContainer),
    productContextProvider: productContext,
    messageCertificates: certificates.verifier,
  };
} else if (contextualConfig.enabled) {
  console.warn('[WARN] Contextual AI is enabled but unavailable because required settings are missing:', contextualConfig.missing.join(', '));
}

// Every route (MrOneHookService), middleware and error handler; see app.ts.
const app = createApp({
  revision,
  encryptedState: Boolean(contextualServices && hybridEnabled() && process.env.ONEHOOK_GAMMA_HYBRID==='v1'),
  ...(telemetry && { tracer: telemetry.tracer }),
  corsAllowedOrigins,
  contextualConfig,
  ...(contextualServices ? { contextualServices } : {}),
  publicChat: { client: textClient ?? client, deployment: textClient ? quick! : deployment, productContextProvider: productContext },
});

// Mr OneHook account deletion: consume UserDeleted from OneHook-Matching-<stage>-UxErasure and delete the member's
// AI sessions and quota ledger (design §8.6). Independent of CONTEXTUAL_AI_ENABLED: data written while the
// feature was on must still be erased. Off when UX_ERASURE_QUEUE_URL is empty. Without the session
// container it stays off rather than acknowledge deletions it cannot carry out.
const erasureConfig = loadUxErasureConfig();
let erasureWorker: UxErasureWorker | undefined;
if (erasureConfig.problems.length > 0) {
  console.warn('[WARN] Account erasure worker is off:', erasureConfig.problems.join(', '));
} else if (!external.has('erasure') && erasureConfig.configured) {
  if (!blobServiceClient || !contextualConfig.sessionContainerName) {
    console.warn('[WARN] Account erasure worker is off: needs AZURE_STORAGE_ACCOUNT and AZURE_SESSION_CONTAINER');
  } else {
    if (!chatQuota) console.warn('[WARN] AZURE_CHAT_QUOTA_TABLE is not set; account erasure skips the quota ledger');
    erasureWorker = new UxErasureWorker({
      queue: new SqsErasureQueue(
        new SQSClient({ region: erasureConfig.region, credentials: awsCredentials }),
        erasureConfig.queueUrl,
      ),
      eraser: withErasureAdmission(erasureConfig.queueUrl, awsCredentials, createUserDataEraser(
        sessionEraser(blobServiceClient.getContainerClient(contextualConfig.sessionContainerName),credential),
        chatQuota,
        {
          attachments: new AttachmentStore(blobServiceClient.getContainerClient(contextualConfig.sessionContainerName)),
          ...(proService ? { pro: proService } : {}),
        },
      )),
      concurrency: erasureConfig.concurrency,
    });
    erasureWorker.start();
  }
}

// Mr OneHook Pro background work: the renewal/refund job (every instance; due rows are leased) and the
// membership's Pro handover events. Both need State (fail closed until its operations exist).
let renewalScheduler: ProRenewalScheduler | undefined;
let handoverWorker: ProHandoverWorker | undefined;
if (!external.has('renewals') && proService && contextualConfig.ready) {
  renewalScheduler = new ProRenewalScheduler(proService, contextualConfig.pro.renewalIntervalMs);
  renewalScheduler.start();
}
if (!external.has('handover') && proService && contextualConfig.ready) {
  const handoverQueue = loadUxErasureConfig({ UX_ERASURE_QUEUE_URL: contextualConfig.pro.entitlementQueueUrl });
  if (handoverQueue.problems.length > 0) {
    console.warn('[WARN] Mr OneHook Pro handover worker is off: MR_ONEHOOK_ENTITLEMENT_QUEUE_URL is not an SQS queue URL');
  } else if (handoverQueue.configured) {
    handoverWorker = new ProHandoverWorker(
      new SqsErasureQueue(new SQSClient({ region: handoverQueue.region, credentials: awsCredentials }), handoverQueue.queueUrl),
      proService,
    );
    handoverWorker.start();
  }
}

const PORT = process.env.PORT || 8080;
const server = app.listen(PORT, () => {
  console.log(`Chatbot Backend running on port ${PORT}`);
});

// App Service sends SIGTERM on stop, restart and deploy: stop taking queue messages, let in-flight
// erasures finish (unfinished ones are redelivered), then stop the HTTP server.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`Received ${signal}; shutting down`);
  setTimeout(() => process.exit(0), 40_000).unref();
  await Promise.all([erasureWorker?.stop(30_000), handoverWorker?.stop(30_000), renewalScheduler?.stop()]);
  server.close(async () => {
    await telemetry?.flush();
    process.exit(0);
  });
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });
