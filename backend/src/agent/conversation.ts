import type { ChatSessionMessage } from '../plaintextChatSessionStore';
import type { ToolContext } from './capabilities';
import { supportTools } from './support';

// Each thread is reconstructed from the authorized session already loaded for this turn.
// A change of subject or a missing turn ends the thread. It grants no ability to write.
const journeys = {
  checkIn: {
    start: /^(?:(?:start|give us|run) (?:a )?)?(?:couples? |weekly |relationship )check[- ]?in[.!?]?$/i,
    steps: [
      'Reflect their specific positive moment back briefly. Ask what they would like to feel more of or change this week. Do not ask again for details they already gave.',
      'Build a small shared experiment from their moment and their request. Draft a single invitation in their voice, with a concrete time to revisit it and room to decline. Never claim either person agreed.',
    ],
  },
  repair: {
    start: /^(?:help me apologi[sz]e|draft an apology|how do i say sorry)[.!?]?$/i,
    steps: [
      'Help name the action and its possible impact, without inventing either. If there is enough detail, draft the apology now. Otherwise ask one question about what they want to take responsibility for.',
      'Write a short, specific apology in their voice with a realistic change in behavior and no demand for a response or forgiveness. Honor any request for distance.',
    ],
  },
  reflection: {
    start: supportTools.reflection.direct,
    steps: [
      'Reflect one concrete observation they made. Separate a feeling from an assumption about their partner. Ask whether they want to talk, let it rest or set a boundary.',
      'Follow the direction they chose. Offer one next step in their own terms. Only draft a message if they want contact.',
    ],
  },
  company: {
    start: supportTools.loneliness.direct,
    steps: [
      'Follow their stated preference for a listening ear or practical company. If they want listening, stay with the details of what happened without advice. Otherwise offer one low-pressure action that respects their constraints.',
      'Respond to their latest words first. Do not repeat the earlier exercise, force a solution or steer a vulnerable member to matchmaking.',
    ],
  },
};

export function conversationStep(question: string, history: ChatSessionMessage[], ctx: ToolContext) {
  const previous = history.slice(-6).filter(m => m.role === 'user').map(m => m.content);
  const last = previous.at(-1);
  const outreach = /^(?:please )?(?:help me apologi[sz]e|draft an apology|give me an icebreaker|what (?:do i|should i) say|draft an invite|make it playful|write (?:it|a reply)|(?:plan|suggest) (?:a |our )?(?:first )?date|(?:weekly |couples? |relationship )?check[- ]?in|(?:text|message|call) (?:her|him|them))\b/i;
  const space = /\b(?:no contact|leave (?:me|them|him|her) alone|don['’]?t (?:call|contact|message|text)|(?:asked for|needs?|wants?) (?:some )?space)\b/i;
  if (outreach.test(question)) {
    const recent = [...previous, question].reverse();
    const boundary = recent.findIndex(line => space.test(line));
    if (boundary >= 0 && !recent.slice(0, boundary).some(line => /\b(?:they|he|she) (?:reached out|asked to (?:meet|talk)|invited me)\b/i.test(line))) {
      return { reply: 'Respect their request for space. You can write down what you feel and what you would change, and keep that note private.', turns: boundary };
    }
  }
  const topic = ctx.shared?.interests[0] ?? ctx.personal?.interests?.[0];
  for (const [name, journey] of Object.entries(journeys)) {
    if (journey.start.test(question)) {
      if (name === 'checkIn') return {
        reply: 'Start with one moment from this week when you felt close.' +
          (topic ? ' It might have been something as small as making time for ' + topic + '.' : '') +
          ' What happened? We can turn that into a request for next week.', turns: 0,
      };
      if (name === 'repair') {
        if (last) return { instruction: journey.steps[0] };
        return { reply: 'What happened that you want to say sorry for? A sentence is enough. We can draft something that owns your part without asking them to reassure you.', turns: 0 };
      }
      if (last) return { instruction: journey.steps[0] };
      return;
    }
  }
  if (/^(?:stop|cancel|skip|never mind|nevermind|something else|new topic)$/i.test(question)) return;
  for (let age = 0; age < 2; age++) {
    const prior = previous.at(-age - 1);
    if (!prior || /^(?:stop|cancel|skip|never ?mind|something else|new topic)[!.]?$/i.test(prior)) break;
    for (const journey of Object.values(journeys)) {
      if (journey.start.test(prior)) return { instruction: journey.steps[age] };
    }
  }
}
