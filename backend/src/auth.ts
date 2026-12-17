import { span } from './telemetry';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { NextFunction, Request, Response } from 'express';
import type { SubscriptionTier } from 'onehook-api-client';
import {
  DEFAULT_SUBSCRIPTION_TIER,
  onUnknownSubscriptionTier,
  resolveSubscriptionTier,
  subscriptionTierRank,
} from 'onehook-api-client/membership';
import { normalizeTier, type ContextualFeatureConfig } from './contextConfig';
import type { AuthenticatedPrincipal } from './contextTypes';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthenticatedPrincipal;
    }
  }
}

export function extractPermissions(payload: JWTPayload): Set<string> {
  const permissions = new Set<string>();
  const scope = payload.scope ?? payload.scp;
  if (typeof scope === 'string') {
    for (const permission of scope.split(/\s+/).filter(Boolean)) permissions.add(permission);
  }
  const roles = payload.roles;
  if (Array.isArray(roles)) {
    for (const role of roles) if (typeof role === 'string' && role.length > 0) permissions.add(role);
  } else if (typeof roles === 'string' && roles.length > 0) {
    permissions.add(roles);
  }
  return permissions;
}

// A verified token carrying a tier that is not Must / Super / Infinity is treated as Must (the Free plan)
// and logged as an error so a developer investigates where the value came from.
onUnknownSubscriptionTier((raw) => {
  console.error(new Error('UnknownSubscriptionTier: defaulted to Must'));
});

/**
 * The member's membership tier from the verified token. A single tier claim (`custom:subscriptionTier`)
 * goes through the SDK resolver (missing = Must, unknown = Must and reported). A group list
 * (`cognito:groups`) takes the highest tier among the groups that are tiers; other groups are normal and
 * skipped silently. Anything else is Must.
 */
export function resolveMembershipTier(payload: JWTPayload, claimName: string): SubscriptionTier {
  const claim = payload[claimName];
  if (typeof claim === 'string' || claim === undefined) return resolveSubscriptionTier(claim);
  const candidates = Array.isArray(claim) ? claim.filter((value): value is string => typeof value === 'string') : [];
  let best: SubscriptionTier | undefined;
  for (const candidate of candidates) {
    const tier = normalizeTier(candidate);
    if (tier && (!best || subscriptionTierRank(tier) > subscriptionTierRank(best))) best = tier;
  }
  return best ?? DEFAULT_SUBSCRIPTION_TIER;
}

export function createJwtAuthenticator(config: ContextualFeatureConfig, audience = config.authAudience) {
  const jwks = createRemoteJWKSet(new URL(config.authJwksUri));

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'AUTH_REQUIRED' });
      return;
    }

    try {
      const token = authorization.slice('Bearer '.length);
      const { payload } = await span('auth.verify', () => jwtVerify(token, jwks, {
        issuer: config.authIssuer,
        audience,
        algorithms: config.authAlgorithms,
        clockTolerance: 5,
      }));
      if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 256) {
        throw new Error('Missing stable subject');
      }
      req.auth = {
        subject: payload.sub,
        membership: resolveMembershipTier(payload, config.sessionTierClaim),
        permissions: extractPermissions(payload),
      };
      next();
    } catch {
      res.status(401).json({ error: 'INVALID_ACCESS_TOKEN' });
    }
  };
}

export function requirePermission(permission: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.auth?.permissions.has(permission)) {
      res.status(403).json({ error: 'INSUFFICIENT_PERMISSION' });
      return;
    }
    next();
  };
}
