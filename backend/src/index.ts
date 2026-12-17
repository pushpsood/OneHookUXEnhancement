import { monitor } from './telemetry';
import { memberOutput } from './agent/memberOutput';
import { AzureReviewQueue } from './feedback/queue';
import { startFeedback } from './feedback/runtime';
import { AzureChatModel, ModelRouter } from './agent/model';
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
import { PlaintextChatSessionStore } from './plaintextChatSessionStore';
import { OneHookDataClient, type RequestSigner } from './oneHookDataClient';
import { MatchingSuggestionClient } from './matchingSuggestionClient';
import { MatchingStatusClient } from './matchingStatusClient';
import { TableClient } from '@azure/data-tables';
import { TableChatQuota } from './chatQuota';
import { SigV4RequestSigner } from './sigv4Signer';
import { createAzureWebIdentityCredentialProvider } from './azureAwsCredentials';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import {
  SqsErasureQueue,
  UxErasureWorker,
  createUserDataEraser,
  loadUxErasureConfig,
} from './uxErasureWorker';
import { AzureProTable, ProStore } from './proStore';
import { ProSubscriptionService } from './proSubscriptionService';
import { FakeProPaymentProvider } from './proPayments';
import { unavailableMembershipDirectory } from './membershipDirectory';
import { StateMembershipClient } from './stateMembershipClient';
import { ProHandoverWorker, ProRenewalScheduler } from './proHandoverWorker';
import { AttachmentStore } from './attachmentStore';
import { AttachmentProcessingQueue, AttachmentProcessor, FfmpegFrameExtractor, resolveFfmpegPath } from './attachmentProcessor';
import { AttachmentUsageLedger } from './attachmentUsage';
import { AzureDocumentReader, AzureTranscriber, AzureVisionReader } from './attachmentAi';
import { createMessageCertificateVerifier } from './messageCertificates';

dotenv.config();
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

// AWS credentials for every OneHook AWS call (SigV4 routes and the erasure queue).
// Cross-cloud: exchange the Azure managed-identity token for OneHook-MrOneHook-<stage>-Role credentials via
// STS AssumeRoleWithWebIdentity. No long-lived AWS keys live on the App Service. Without a role ARN and
// audience, the ambient AWS provider chain (env/web-identity file/instance role) is used.
const awsCredentials: AwsCredentialIdentityProvider = contextualConfig.oneHookDataApiAwsRoleArn
  && contextualConfig.oneHookDataApiAwsWebIdentityAudience
  ? createAzureWebIdentityCredentialProvider({
      credential,
      audience: contextualConfig.oneHookDataApiAwsWebIdentityAudience,
      roleArn: contextualConfig.oneHookDataApiAwsRoleArn,
      region: contextualConfig.oneHookDataApiAwsRegion,
    })
  : fromNodeProviderChain();

// Free-tier daily message counters (the quota ledger), shared by the chat route and account erasure.
const chatQuota = contextualConfig.chatQuotaTableName && storageAccountName
  ? new TableChatQuota(new TableClient(
      `https://${storageAccountName}.table.core.windows.net`, contextualConfig.chatQuotaTableName, credential))
  : undefined;

// Mr OneHook Pro: subscriptions, ledger, notices and the attachment allowance (one Azure Table). Built
// whenever the table is configured, so existing subscriptions are honoured even while purchases are off.
const proStore = contextualConfig.pro.tableName && storageAccountName
  ? new ProStore(new AzureProTable(new TableClient(
      `https://${storageAccountName}.table.core.windows.net`, contextualConfig.pro.tableName, credential)))
  : undefined;
if (contextualConfig.pro.missing.length > 0) console.warn('[WARN] Mr OneHook Pro:', contextualConfig.pro.missing.join(', '));
// The fake provider moves no money (config refuses it in prod). No real provider is wired yet.
const paymentProvider = contextualConfig.pro.paymentProvider === 'fake' ? new FakeProPaymentProvider() : undefined;
// What Mr OneHook Pro reads from State (IAM-only, SigV4 with the federated role). Without a State URL every
// renewal, refund, kept-Pro and handover waits (fails closed) instead of guessing.
const membershipDirectory = contextualConfig.oneHookDataApiUrl
  ? new StateMembershipClient(
      contextualConfig.oneHookDataApiUrl,
      new SigV4RequestSigner(contextualConfig.oneHookDataApiAwsRegion, contextualConfig.oneHookDataApiAwsService, awsCredentials),
      contextualConfig.dataApiTimeoutMs,
    )
  : unavailableMembershipDirectory;
const proService = proStore
  ? new ProSubscriptionService({
      store: proStore,
      ...(paymentProvider ? { provider: paymentProvider } : {}),
      directory: membershipDirectory,
      prices: contextualConfig.pro.prices,
      currency: contextualConfig.pro.currency,
    })
  : undefined;

let contextualServices: ContextualServices | undefined;
if (contextualConfig.ready && blobServiceClient) {
  const sessionContainer = blobServiceClient.getContainerClient(contextualConfig.sessionContainerName);
  const attachmentStore = new AttachmentStore(sessionContainer);
  // A deleted or expired session takes the files sent in it along.
  const sessionStore = new PlaintextChatSessionStore(sessionContainer, {
    onSessionDeleted: async (subject, ids) => {
      for (const id of ids) await attachmentStore.delete(subject, id);
    },
  });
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
  // Suggestions go to Matching's IAM-only route, so they need the SigV4 signer (federated AWS role).
  // Each one is recorded only after State confirms the member's matching is ON (same State API and signer
  // as the AI-context route).
  const suggestionsEnabled = Boolean(contextualConfig.oneHookMatchingApiUrl);
  if (!suggestionsEnabled) {
    console.warn('[WARN] OneHook suggestions are off (needs ONEHOOK_MATCHING_API_URL)');
  }
  // Free-tier daily message counters (Azure Table Storage, managed identity). Missing config means free
  // members get 503 (never unlimited); paid members are unaffected.
  if (!chatQuota) console.warn('[WARN] AZURE_CHAT_QUOTA_TABLE is not set; free members cannot chat');
  // Attachments: vision (the chat deployment, image input), transcription and Document Intelligence.
  let attachments: ContextualServices['attachments'];
  const attachmentConfig = contextualConfig.attachments;
  if (attachmentConfig.missing.length > 0) console.warn('[WARN] Chat attachments are off:', attachmentConfig.missing.join(', '));
  if (attachmentConfig.ready && proStore) {
    const visionClient = new AzureOpenAI({
      endpoint, azureADTokenProvider, deployment: attachmentConfig.visionDeployment,
      apiVersion: process.env.AZURE_OPENAI_VISION_API_VERSION?.trim() || '2024-10-21',
    });
    const transcriber = attachmentConfig.transcriptionDeployment && attachmentConfig.transcriptionEndpoint
      ? new AzureTranscriber(new AzureOpenAI({
          endpoint: attachmentConfig.transcriptionEndpoint, azureADTokenProvider, deployment: attachmentConfig.transcriptionDeployment,
          apiVersion: process.env.AZURE_OPENAI_TRANSCRIPTION_API_VERSION?.trim() || '2025-04-01-preview',
        }), attachmentConfig.transcriptionDeployment)
      : undefined;
    if (!transcriber) console.warn('[WARN] Audio and video attachments are off (needs AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT)');
    const documents = attachmentConfig.documentIntelligenceEndpoint
      ? new AzureDocumentReader(attachmentConfig.documentIntelligenceEndpoint, credential)
      : undefined;
    if (!documents) console.warn('[WARN] PDF and Office attachments are off (needs AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT)');
    const ffmpegPath = resolveFfmpegPath(attachmentConfig.ffmpegPath);
    if (!ffmpegPath) console.warn('[WARN] Video frames are off (no ffmpeg); only the sound of videos is read');
    const processor = new AttachmentProcessor({
      vision: new AzureVisionReader(visionClient, attachmentConfig.visionDeployment),
      ...(transcriber ? { transcriber } : {}),
      ...(documents ? { documents } : {}),
      ...(ffmpegPath ? { frames: new FfmpegFrameExtractor(ffmpegPath) } : {}),
    }, attachmentConfig.rates, attachmentConfig.maxDocumentPages);
    const usage = new AttachmentUsageLedger(proStore, attachmentConfig);
    attachments = { store: attachmentStore, processor, usage, queue: new AttachmentProcessingQueue(attachmentStore, processor, usage) };
  }
  const feedback = contextualConfig.stage === 'gamma' && process.env.FEEDBACK_QUEUE_ACCOUNT
    ? startFeedback(sessionContainer, new AzureReviewQueue(process.env.FEEDBACK_QUEUE_ACCOUNT, credential)) : undefined;
  contextualServices = {
    client,
    deployment,
    model: memberModel,
    ...(feedback && { feedback, desk: feedback }),
    dataClient,
    ...(proService ? { pro: proService } : {}),
    ...(attachments ? { attachments } : {}),
    ...(chatQuota ? { chatQuota } : {}),
    ...(suggestionsEnabled
      ? {
          suggestionRecorder: new MatchingSuggestionClient(
            contextualConfig.oneHookMatchingApiUrl,
            dataApiSigner,
            contextualConfig.dataApiTimeoutMs,
            new MatchingStatusClient(contextualConfig.oneHookDataApiUrl, dataApiSigner, contextualConfig.dataApiTimeoutMs),
          ),
        }
      : {}),
    sessionStore,
    memory: new MemberMemory(sessionContainer),
    actions: new ActionStore(sessionContainer),
    journal: new BlobTurnJournal(sessionContainer),
    productContextProvider: productContext,
    messageCertificates: certificates.verifier,
  };
} else if (contextualConfig.enabled) {
  console.warn('[WARN] Contextual AI is enabled but unavailable because required settings are missing:', contextualConfig.missing.join(', '));
}

// Every route (MrOneHookService), middleware and error handler; see app.ts.
const app = createApp({
  revision,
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
} else if (erasureConfig.configured) {
  if (!blobServiceClient || !contextualConfig.sessionContainerName) {
    console.warn('[WARN] Account erasure worker is off: needs AZURE_STORAGE_ACCOUNT and AZURE_SESSION_CONTAINER');
  } else {
    if (!chatQuota) console.warn('[WARN] AZURE_CHAT_QUOTA_TABLE is not set; account erasure skips the quota ledger');
    erasureWorker = new UxErasureWorker({
      queue: new SqsErasureQueue(
        new SQSClient({ region: erasureConfig.region, credentials: awsCredentials }),
        erasureConfig.queueUrl,
      ),
      eraser: createUserDataEraser(
        new PlaintextChatSessionStore(blobServiceClient.getContainerClient(contextualConfig.sessionContainerName)),
        chatQuota,
        {
          attachments: new AttachmentStore(blobServiceClient.getContainerClient(contextualConfig.sessionContainerName)),
          ...(proService ? { pro: proService } : {}),
        },
      ),
      concurrency: erasureConfig.concurrency,
    });
    erasureWorker.start();
  }
}

// Mr OneHook Pro background work: the renewal/refund job (every instance; due rows are leased) and the
// membership's Pro handover events. Both need State (fail closed until its operations exist).
let renewalScheduler: ProRenewalScheduler | undefined;
let handoverWorker: ProHandoverWorker | undefined;
if (proService && contextualConfig.ready) {
  renewalScheduler = new ProRenewalScheduler(proService, contextualConfig.pro.renewalIntervalMs);
  renewalScheduler.start();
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
