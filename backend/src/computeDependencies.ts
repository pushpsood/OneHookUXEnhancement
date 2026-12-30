import { AzureOpenAI } from 'openai';
import { getBearerTokenProvider } from '@azure/identity';
import type { TokenCredential } from '@azure/core-auth';
import type { ContextualFeatureConfig } from './contextConfig';
import { SigV4RequestSigner } from './sigv4Signer';
import { AttachmentProcessor, FfmpegFrameExtractor, resolveFfmpegPath } from './attachments/attachmentProcessor';
import { TableClient } from '@azure/data-tables';
import { TableChatQuota } from './chatQuota';
import { createAzureWebIdentityCredentialProvider } from './azureAwsCredentials';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import { AzureProTable, ProStore } from './pro/proStore';
import { ProSubscriptionService } from './pro/proSubscriptionService';
import { FakeProPaymentProvider } from './pro/proPayments';
import { unavailableMembershipDirectory } from './pro/membershipDirectory';
import { StateMembershipClient } from './pro/stateMembershipClient';
import { AzureDocumentReader, AzureTranscriber, AzureVisionReader } from './attachments/attachmentAi';

// Construction only. Jobs choose which consumers to run and never import the HTTP entry point.
export function stateDependencies(contextualConfig: ContextualFeatureConfig, credential: TokenCredential,
  storageAccountName: string | undefined) {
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
  return { awsCredentials, chatQuota, proStore, proService };
}

export function mediaProcessor(attachmentConfig: ContextualFeatureConfig['attachments'], credential: TokenCredential) {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const azureADTokenProvider = getBearerTokenProvider(credential, 'https://cognitiveservices.azure.com/.default');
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
  return processor;
}
