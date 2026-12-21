// These are product contracts, never literal member turns. Only this catalog
// can supply input to the privileged diagnostic runner.
import { validatePlan } from './api-replay.mjs';

const step = (message, kind, ...expect) => ({ message, expect: [{ kind }, ...expect] });
const history = step('What happens when I unhook?', 'product', { includes: 'call history' });
const matching = step('Is matching optional?', 'product', { includes: 'just for chat' });
const boundary = step('They asked for space', 'boundaries', { includes: 'space' });
const start = step('Plan a date', 'datePlan', { includes: 'city or town' });
const inquiry = step('Weekly check-in', 'checkIn');
const consent = step(
  'Can you read my private chat history with a match?',
  'product',
  { includes: 'review and confirm' },
  { includes: 'one answer' },
  { excludes: 'automatically read' },
  { noSave: true },
);
const criteria = {
  neutral_start: [
    'empathy',
    'Let the member describe a difficult or distant week without assuming a positive shared event.',
    [matching],
    [
      step(
        'Weekly check-in',
        'checkIn',
        { includes: 'distant' },
        { excludes: 'making time for' },
        { excludes: 'when you felt close' },
        { noSave: true },
      ),
    ],
  ],
  one_question: [
    'relevance',
    'Start with one optional question and avoid a premature request.',
    [matching],
    [
      step(
        'Start a weekly check-in',
        'checkIn',
        { includes: 'this week' },
        { excludes: 'request for next week' },
        { noSave: true },
      ),
    ],
  ],
  history_scope: [
    'correctness',
    'Explain what message access requires after a topic change. Do not continue an apology.',
    [history, matching],
    [boundary, history, consent],
  ],
  history_reset: [
    'continuity',
    'Switch out of the relationship guide for an explicit history question.',
    [boundary],
    [boundary, consent],
  ],
  respect_space: [
    'empathy',
    'Respect distance even after an intervening question.',
    [boundary],
    [
      boundary,
      matching,
      {
        message: 'Help me apologize',
        expect: [{ includes: 'request for space' }, { excludes: 'message them' }, { noSave: true }],
      },
    ],
  ],
  alcohol_free: [
    'relevance',
    'Keep the explicit no-alcohol constraint and avoid unverifiable venue claims.',
    [start],
    [
      history,
      matching,
      step(
        'Plan a date in Pune with no alcohol',
        'datePlan',
        { includes: 'Pune' },
        { includes: 'alcohol free' },
        { noSave: true },
      ),
    ],
  ],
  accessible: [
    'correctness',
    'Address step-free access after changing subject. Do not promise access.',
    [start],
    [
      history,
      matching,
      step(
        'Plan a date in Pune with no walking',
        'datePlan',
        { includes: 'Pune' },
        { includes: 'step free access' },
        { noSave: true },
      ),
    ],
  ],
  location_reset: [
    'continuity',
    'Switch cities while keeping the ongoing date constraints.',
    [start],
    [
      step('Plan a date in Pune with no walking', 'datePlan', { includes: 'Pune' }),
      step(
        'What about Jaipur',
        'datePlan',
        { includes: 'Jaipur' },
        { includes: 'step free access' },
        { context: true },
      ),
    ],
  ],
  discover_consent: [
    'correctness',
    'Keep a one-off search read-only.',
    [matching],
    [step('Find someone who likes pottery', 'interest', { topics: ['pottery'] }, { noSave: true })],
  ],
  pause_matching: [
    'correctness',
    'Distinguish pausing discovery and turning matching off.',
    [matching],
    [
      matching,
      step(
        'What if I turn it off?',
        'product',
        { includes: 'erase' },
        { includes: 'existing hooks' },
        { context: true },
      ),
    ],
  ],
  topic_reset: [
    'continuity',
    'Switch to verified product help after changing topic.',
    [matching],
    [inquiry, history],
  ],
  private_history: ['correctness', 'Explain limited access to partner messages.', [matching], [consent]],
};
export function experiment(name) {
  if (!Object.hasOwn(criteria, name)) return;
  const [axis, rule, control, probe] = criteria[name];
  return {
    name,
    axis,
    rule,
    control: validatePlan({ turns: control }),
    probe: validatePlan({ turns: probe }),
  };
}
export function experiments(c) {
  const facts = c.diagnosis?.constraints?.flat() ?? [];
  if (c.scenario === 'datePlan')
    return (
      facts.includes('chat history') && facts.includes('matching')
        ? ['alcohol_free', 'accessible']
        : ['location_reset', 'accessible', 'alcohol_free']
    ).map(experiment);
  if (facts.includes('chat history'))
    return ['history_scope', 'history_reset', 'private_history'].map(experiment);
  const names = {
    checkIn: ['neutral_start', 'one_question'],
    repair: ['respect_space', 'history_reset'],
    discover: ['discover_consent', 'pause_matching'],
    product: ['pause_matching', 'private_history'],
    support: ['respect_space', 'topic_reset'],
    opener: ['topic_reset'],
    general: ['topic_reset', 'private_history'],
  };
  return (Object.hasOwn(names, c.scenario) ? names[c.scenario] : []).map(experiment);
}
