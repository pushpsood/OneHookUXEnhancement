import { createOneHookApiClient } from '../oneHookApiClient';
import type { SuggestionMember } from '../matchingSuggestionClient';
import type { OneHook } from 'onehook-api-client';

export const reviewQuestion = /^(?:why (?:am i not getting (?:any )?matches|(?:is my )?discovery (?:paused|off)|can['’]?t i (?:see|find) (?:any )?matches)|(?:check|review|improve|help me improve) my (?:matches|discover|matching|match preferences|matching settings)|(?:did you save|what is|show) my (?:discover |matching )?(?:preference|suggestion))[.!?]?$/i;

export type DiscoveryReview = (member: SuggestionMember) => Promise<string>;

/** An explicit request to review the caller's account. Use the same authority as their app.
 * This reader never sees a match context. No response body goes to a model, log or transcript. */
export function gammaDiscoveryReview(transport: typeof fetch = fetch): DiscoveryReview {
  return async ({ userId, idToken }) => {
    if (!/^[a-f0-9-]{36}$/i.test(userId) || !idToken) throw Error('Member required');
    const baseUrl = 'https://api.gamma.onehook.club';
    const permitted = new Set(['/state/' + userId, '/matching/' + userId + '/preferences', '/matching/suggestions']);
    const api: OneHook = createOneHookApiClient({
      baseUrl, timeoutMs: 2100, fetchImpl: transport,
      signer: { async sign({ method, url }) {
        if (method !== 'GET' || url.origin !== baseUrl || url.search || !permitted.has(url.pathname)) throw Error('Unexpected member read');
        return { 'X-User-Id': userId, Authorization: 'Bearer ' + idToken };
      } },
    });
    const state = await api.getState({ userId });
    if (state.userId !== userId || !state.matching?.status) throw Error('Invalid member state');
    if (state.matching.status === 'ERASING') return 'Your matching profile is being removed. Wait for that to finish before setting up Discover again.';
    if (state.matching.status === 'OFF') return 'Matching is off. You can still chat. To start receiving introductions, finish your matching profile and turn matching on in Discover.';
    if (state.matching.status !== 'ON') throw Error('Unknown matching mode');
    const capacity = state.effectiveCapacity;
    const full = Number.isSafeInteger(capacity) && capacity! > 0 && state.activeConnections >= capacity!;
    const [prefs, saved] = await Promise.all([
      api.getPreferences({ userId }).catch(() => undefined),
      api.getSuggestions({}).catch(() => undefined),
    ]);
    const evidence = ['Matching is on.'];
    if (state.discoveryPaused) evidence.push('Discovery is paused.');
    if (full) evidence.push(capacity === 1 ? 'Your hook slot is occupied.' : 'All ' + capacity + ' hook slots are occupied.');
    if (state.selectionRequired) evidence.push('OneHook is waiting for you to choose which connections to keep.');
    if (saved) evidence.push(saved.oneHook ? 'A Mr OneHook preference is saved in Discover.' : 'There is no Mr OneHook preference saved in Discover.');
    else evidence.push('I couldn’t verify the saved Discover preference.');
    if (!state.selectionRequired && !full && !state.discoveryPaused) {
      const distance = prefs?.userId === userId ? prefs.maxDistanceKm : undefined;
      if (distance && distance > 0 && Number.isFinite(distance)) {
        evidence.push('Your distance limit is ' + distance + ' km. If you’re open to travelling farther, review that filter before changing other preferences.');
      }
      evidence.push('To preview a new preference, type “Find me someone who enjoys” followed by the interests that matter to you. I’ll ask before changing Discover.');
    } else if (full) evidence.push('Changing interests won’t free a slot. You can focus on your current connections.');
    else evidence.push('Review the pending choice or pause in OneHook before adjusting your preferences.');
    return evidence.join(' ');
  };
}
