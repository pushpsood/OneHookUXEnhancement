import { withExecution } from './feedback/execution';
import { recordError, recordStatus, span } from './telemetry';
import { portalAdmin, ReviewProblem, type AdminInbox } from './feedback/admin';
import { restoredPlans } from './agent/restoredPlans';
import { unsafeAssistant, withheld } from './agent/guardrails';
import { EvidenceIncident, InvalidVote, VoteLocked } from './feedback/inbox';
import { restoredFeedback } from './feedback/turn';
import { isPaidSubscriptionTier } from 'onehook-api-client/membership';
import { Router, type Request } from 'express';
import type { AzureOpenAI } from 'openai';
import { createJwtAuthenticator } from './auth';
import { FREE_DAILY_MESSAGES, QuotaUnavailableError } from './chatQuota';
import type { ContextualFeatureConfig, ChatSessionPlanPolicy } from './contextConfig';
import { ChatSessionAccessError, ChatSessionLimitError } from './plaintextChatSessionStore';
import { parseContextualChatInput, validCardEvents } from './contextTypes';
import { MessageCertificateError, MessageCertificateKeysUnavailableError } from './messageCertificates';
import type { ChatSessionDetail, MrOneHookPlan } from './generated/mrOneHookModels';
import { MatchContextAccessError, MatchContextUnavailableError } from './oneHookDataClient';
import { createPrincipalRateLimiter, pathParam, idempotencyKeyOf, requestIdFor, resolveEntitlement } from './memberRouting';
import { gammaDiscoveryReview } from './agent/discoveryReview';
import { CityForecast } from './knowledge/forecast';
import { OneHookAgent } from './agent/orchestrator';
import { turnChannel, type Progress } from './agent/channel';
import { MemberOutputError } from './agent/memberOutput';
import { AzureChatModel, type ChatModel } from './agent/model';
import { runTurn, type TurnServices } from './agent/runTurn';
import { TurnConflict } from './agent/turnJournal';
import { Refusal } from './agent/turnContext';
import { ProStoreUnavailableError } from './pro/proStore';
import type { ProSubscriptionService } from './pro/proSubscriptionService';
import { registerAttachmentRoutes, registerUnavailableAttachmentRoutes } from './attachments/attachmentRoutes';
import { registerProRoutes, registerUnavailableProRoutes } from './pro/proRoutes';

export interface ContextualServices extends TurnServices {
  client: AzureOpenAI;
  model?: ChatModel;
  desk?: AdminInbox;
  adminAuth?: typeof portalAdmin;
  deployment: string;
  productContextProvider: (query: string) => Promise<string>;
  pro?: ProSubscriptionService;
}

export function createContextualRouter(
  config: ContextualFeatureConfig,
  services?: ContextualServices,
): Router {
  const router = Router();
  const unavailableStatus = config.enabled ? 503 : 404;
  const unavailableError = config.enabled ? 'CONTEXT_NOT_CONFIGURED' : 'ENDPOINT_NOT_FOUND';

  router.post('/api/admin/mr-onehook/feedback', async (req, res): Promise<void> => {
    res.set('Cache-Control', 'no-store');
    if (!config.ready || !services?.desk) { res.status(404).json({ error: 'ENDPOINT_NOT_FOUND' }); return; }
    const authorization = req.get('Authorization');
    if (!authorization) { res.status(401).json({ error: 'AUTH_REQUIRED' }); return; }
    const actor = await (services.adminAuth ?? portalAdmin)(authorization).catch(() => undefined);
    if (!actor) { res.status(403).json({ error: 'ADMIN_REQUIRED' }); return; }
    try {
      res.json(await span('feedback.admin', () => services.desk!.review(req.body, actor)));
    } catch (error) {
      recordError(error);
      if(error instanceof EvidenceIncident)res.status(409).json({error:'FEEDBACK_EVIDENCE_UNAVAILABLE'});
      else if (error instanceof ReviewProblem) res.status(error.status).json({ error: 'INVALID_REVIEW' });
      else res.status(503).json({ error: 'REVIEW_UNAVAILABLE' });
    }
  });

  if (!config.ready || !services) {
    router.post('/api/member/product-connection-chat/recommendation-events', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    router.post('/api/member/product-connection-chat/feedback', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    router.post('/api/member/product-connection-chat', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    router.get('/api/member/product-connection-chat/sessions', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    router.get('/api/member/product-connection-chat/sessions/:sessionId', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    router.delete('/api/member/product-connection-chat/sessions/:sessionId', (_req, res) => {
      res.status(unavailableStatus).json({ error: unavailableError });
    });
    registerUnavailableAttachmentRoutes(router, unavailableStatus, unavailableError);
    registerUnavailableProRoutes(router, unavailableStatus, unavailableError);
    return router;
  }

  const authenticateUser = createJwtAuthenticator(config, config.authAudience);
  // One budget for every member route (chat, sessions, attachments, Pro): 20 requests per minute.
  const userRateLimit = createPrincipalRateLimiter((req) => req.auth?.subject, 20);
  const planOf = (req: Request) => resolveEntitlement(config, services.pro, req.auth!.subject, req.auth!.membership);
  const policyOf = (plan: MrOneHookPlan): ChatSessionPlanPolicy | undefined => config.sessionPlanPolicies[plan];

  // A receipt is scoped to the authenticated member. This route never calls a model,
  // consumes chat quota, writes a message or asks Matching to swipe.
  router.post('/api/member/product-connection-chat/recommendation-events', authenticateUser,
    createPrincipalRateLimiter(req => req.auth?.subject, 60), async (req, res): Promise<void> => {
      res.set('Cache-Control', 'no-store');
      const events: unknown = req.body?.events;
      if (!validCardEvents(events) || !events.length || Object.keys(req.body).length !== 1) {
        res.status(400).json({ error: 'INVALID_RECOMMENDATION_EVENTS' });
        return;
      }
      if (services.memory) {
        try {
          const applied = await services.memory.recordCardEvents(req.auth!.subject, events);
          res.json({ acknowledged: true, applied });
          return;
        } catch (error) { recordError(error); }
      }
      res.status(503).json({ error: 'MEMORY_UNAVAILABLE' });
    });

  // A vote has its own abuse limit. It never spends a chat turn or competes
  // with a member trying to delete their session immediately after voting.
  router.post('/api/member/product-connection-chat/feedback', authenticateUser,
    createPrincipalRateLimiter(req => req.auth?.subject, 20), async (req, res): Promise<void> => {
      if (!services.feedback) { res.status(404).json({ error: 'ENDPOINT_NOT_FOUND' }); return; }
      res.set('Cache-Control','no-store');
      await span('feedback.submit', async () => {
        try {
          const status = await services.feedback!.record(req.auth!.subject, req.body);
          res.json({ accepted: req.body.statusOnly !== true, ...status });
        } catch (error) {
          if(error instanceof EvidenceIncident){res.status(409).json({error:'FEEDBACK_EVIDENCE_UNAVAILABLE'});return;}
          if (error instanceof VoteLocked || error instanceof InvalidVote) {
            const locked = error instanceof VoteLocked;
            recordStatus(locked ? 409 : 400);
            res.status(locked ? 409 : 400).json(locked
              ? { error: error.code, rating: error.rating }
              : { error: 'INVALID_FEEDBACK' });
            return;
          }
          recordError(error);
          res.status(503).json({ error: 'FEEDBACK_UNAVAILABLE' });
        }
      });
    });

  const turnServices = config.stage === 'gamma' && config.authIssuer.includes('cognito-idp.')
    ? { ...services, reviewDiscovery: services.reviewDiscovery ?? gammaDiscoveryReview() } : services;
  const agent = new OneHookAgent(services.model ?? new AzureChatModel(services.client, services.deployment), services.productContextProvider,
    undefined, 12_000, config.stage === 'gamma' ? new CityForecast() : undefined);

  router.post(
    '/api/member/product-connection-chat',
    authenticateUser,
    userRateLimit,
    async (req, res): Promise<void> => {
      const requestId = requestIdFor(req);
      let input;
      try {
        input = parseContextualChatInput(
          req.body,
          config.maxInputCharacters,
          config.attachments.maxPerMessage,
        );
      } catch {
        res.status(400).json({ error: 'INVALID_CONTEXTUAL_CHAT_REQUEST', requestId });
        return;
      }
      const channel = turnChannel(req, res);
      let phase: 'plan' | 'turn' | 'delivery' | Parameters<Progress>[0] = 'plan';
      const progress: Progress = step => { phase = step; channel.progress(step); };
      try {
        const { plan } = await span('auth.plan', () => planOf(req));
        phase = 'turn';
        const result = await span('member.turn', () => withExecution(plan, () => runTurn(config, turnServices, agent, {
          // Profile search and saving use membership, independently of chat Pro.
          canSaveDiscover: isPaidSubscriptionTier(req.auth!.membership),
          progress, subject: req.auth!.subject, requestId, plan, input, retryable: !!idempotencyKeyOf(req),
          memberToken: (req.headers.authorization ?? '').slice('Bearer '.length).trim(),
        })));
        phase = 'delivery';
        channel.success(result);
      } catch (error: unknown) {
        recordError(error, error instanceof MatchContextUnavailableError ? 'match.context'
          : error instanceof QuotaUnavailableError ? 'quota' : error instanceof ProStoreUnavailableError ? 'entitlement'
          : error instanceof MessageCertificateKeysUnavailableError ? 'certificate' : undefined);
        // Fixed labels only. An SDK error message can include the prompt.
        const failure = error instanceof MemberOutputError ? 'output-' + error.reason
          : error instanceof MatchContextUnavailableError ? 'match-context'
          : error instanceof QuotaUnavailableError || error instanceof ProStoreUnavailableError ? 'entitlement'
          : error instanceof MessageCertificateKeysUnavailableError ? 'certificate-keys' : phase;
        if (config.stage === 'gamma' && !res.headersSent) res.set('X-OneHook-Failure', failure);
        if (error instanceof TurnConflict) {
          channel.failure(409, { error: error.code, requestId });
          return;
        }
        if (error instanceof Refusal) {
          channel.failure(error.status, { error: error.code, requestId, ...(error.status === 402 && { remainingMessages: 0 }) });
          return;
        }
        if (error instanceof MessageCertificateError) {
          // The reason is safe to log (no certificate, text or member id); it helps tell clock skew from forgery.
          console.warn('Member request declined', { failure });
          channel.failure(403, { error: 'MESSAGE_CERTIFICATE_INVALID', requestId });
          return;
        }
        if (error instanceof MessageCertificateKeysUnavailableError) {
          console.warn('Member request declined', { failure });
          channel.failure(503, { error: 'CONTEXT_TEMPORARILY_UNAVAILABLE', requestId });
          return;
        }
        if (error instanceof QuotaUnavailableError || error instanceof ProStoreUnavailableError) {
          console.warn('Member request declined', { failure });
          channel.failure(503, { error: 'CHAT_TEMPORARILY_UNAVAILABLE', requestId });
          return;
        }
        if (error instanceof ChatSessionAccessError) {
          channel.failure(404, { error: 'CHAT_SESSION_NOT_FOUND', requestId });
          return;
        }
        if (error instanceof ChatSessionLimitError) {
          channel.failure(409, { error: 'CHAT_SESSION_LIMIT_REACHED', requestId });
          return;
        }
        if (error instanceof MatchContextAccessError) {
          channel.failure(404, { error: 'MATCH_NOT_AVAILABLE', requestId });
          return;
        }
        if (error instanceof MatchContextUnavailableError) {
          console.warn('Member request declined', { failure });
          channel.failure(503, { error: 'CONTEXT_TEMPORARILY_UNAVAILABLE', requestId });
          return;
        }
        const status = typeof error === 'object' && error !== null && 'status' in error
          ? Number((error as { status: unknown }).status)
          : 0;
        if (status === 429) {
          channel.failure(429, { error: 'AI_RATE_LIMITED', requestId });
          return;
        }
        console.error('Contextual chat request failed', {
          failure, ...(Number.isInteger(status) && status >= 400 && status <= 599 && { upstreamStatus: status }),
        });
        channel.failure(503, { error: 'CONTEXT_TEMPORARILY_UNAVAILABLE', requestId });
      }
    },
  );

  router.get(
    '/api/member/product-connection-chat/sessions',
    authenticateUser,
    userRateLimit,
    async (req, res): Promise<void> => {
      try {
        const sessions = await services.sessionStore.list(req.auth!.subject);
        res.json({ sessions });
      } catch (error: unknown) {
        recordError(error);
        res.status(503).json({ error: 'CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE' });
      }
    },
  );

  router.get(
    '/api/member/product-connection-chat/sessions/:sessionId',
    authenticateUser,
    userRateLimit,
    async (req, res): Promise<void> => {
      if (!config.sessionStorageReady) {
        res.status(503).json({ error: 'CHAT_SESSION_STORAGE_NOT_CONFIGURED' });
        return;
      }
      try {
        const policy = policyOf((await planOf(req)).plan);
        if (!policy) {
          res.status(403).json({ error: 'CHAT_SESSION_NOT_INCLUDED_IN_TIER' });
          return;
        }
        const session = await services.sessionStore.get(req.auth!.subject, pathParam(req, 'sessionId'));
        if (!session) {
          res.status(404).json({ error: 'CHAT_SESSION_NOT_FOUND' });
          return;
        }
        if (session.matchId) {
          await services.dataClient.getAiVisibleMatch(req.auth!.subject, session.matchId);
        }
        const visible = session.messages.slice(-(policy.maxMessages - (policy.maxMessages % 2))).map(restoredPlans);
        // Restore only the caller's own selection. If feedback storage fails, history is still available,
        // but do not issue fresh interactive controls with an unknown rating.
        const port = services.feedback;
        const ratings = await port?.ratings(req.auth!.subject, visible.flatMap(m =>
          m.role === 'assistant' && m.exchangeId ? [m.exchangeId] : [])).catch(error => {
            recordError(error, undefined, 'degraded');
            return undefined;
          });
        res.set('Cache-Control','no-store');
        const messages = visible.map(({ role, content, createdAt, mood, attachments, nextStep, exchangeId }, index, turns) => ({
            ...(role === 'assistant' && unsafeAssistant(content, nextStep) ? { content: withheld } : {
              content, ...restoredFeedback(ratings ? port : undefined, req.auth!.subject, !!session.matchId, turns, index, session.sessionId),
              ...(role === 'assistant' && exchangeId && ratings?.has(exchangeId) && {rating:ratings.get(exchangeId)!}),
              ...(nextStep && { nextStep }),
            }),
            role,
            createdAt,
            ...(mood ? { mood } : {}),
            // The excerpt is for the model only; the app gets the reference.
            ...(attachments && attachments.length > 0
              ? { attachments: attachments.map(({ excerpt: _excerpt, ...ref }) => ref) }
              : {}),
          }));
        const detail: ChatSessionDetail = {
          sessionId: session.sessionId,
          scope: session.matchId ? 'connection' : 'product',
          ...(session.matchId ? { matchId: session.matchId } : {}),
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          expiresAt: session.expiresAt,
          messageCount: messages.length,
          messages,
        };
        res.json({ session: detail });
      } catch (error: unknown) {
        if (error instanceof ChatSessionAccessError || error instanceof MatchContextAccessError) {
          res.status(404).json({ error: 'CHAT_SESSION_NOT_FOUND' });
          return;
        }
        recordError(error);
        res.status(503).json({ error: 'CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE' });
      }
    },
  );

  router.delete(
    '/api/member/product-connection-chat/sessions/:sessionId',
    authenticateUser,
    userRateLimit,
    async (req, res): Promise<void> => {
      try {
        await services.sessionStore.delete(req.auth!.subject, pathParam(req, 'sessionId'));
        res.status(204).send();
      } catch (error: unknown) {
        if (error instanceof ChatSessionAccessError) {
          res.status(404).json({ error: 'CHAT_SESSION_NOT_FOUND' });
          return;
        }
        recordError(error);
        res.status(503).json({ error: 'CHAT_SESSION_STORAGE_TEMPORARILY_UNAVAILABLE' });
      }
    },
  );

  registerAttachmentRoutes(router, { config, services, authenticateUser, userRateLimit, planOf });
  registerProRoutes(router, { config, services, authenticateUser, userRateLimit, planOf, policyOf, freeDailyMessages: FREE_DAILY_MESSAGES });

  return router;
}
