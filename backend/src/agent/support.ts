import type { ReadRegistry } from './capabilities';

// High-precision first response for explicit danger in the current message.
// This is not a diagnosis or a replacement for model safeguards. Keep it local
// even if the member has used their quota or a provider is unavailable.
export function urgentSupport(message: string): string | undefined {
  const text = message.normalize('NFKC').toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ');
  if (/आत्महत्या|मुझे मरना है|मैं मरना चाहत[ाी] हूँ|खुद को (?:मार|नुकसान)/u.test(text)) {
    return 'आपने यह बात बताई, इसके लिए शुक्रिया। क्या आप अभी सुरक्षित हैं? अगर आपको अभी खुद को नुकसान पहुँचाने का डर है या आपने खुद को चोट पहुँचाई है, तो तुरंत स्थानीय आपात सेवा से संपर्क करें। किसी भरोसेमंद व्यक्ति को अभी अपने साथ रहने के लिए बुलाएँ और खतरनाक चीज़ों से दूरी बनाएँ।';
  }
  if (/\b(mujhe marna hai|main marna chaht[ai] (?:hu|hoon)|khud ko maar|jeena nahi chaht[ai])\b/.test(text)) {
    return 'Mujhe khushi hai ki aapne bataya. Kya aap abhi safe hain? Agar khud ko chot pahunchayi hai ya abhi khatra hai, turant local emergency services ko call karein. Kisi bharosemand insaan ko abhi apne paas bulayein aur khatarnak cheezon se door rahein.';
  }
  if (/\b(?:kill|harm|hurt|cut) myself\b|\b(?:suicidal|self[- ]harm|end my life|take my own life|want to die|don'?t want to (?:live|be alive)|thinking (?:of|about) suicide|going to commit suicide|can'?t keep myself safe)\b/.test(text)
    && !/\b(?:he|she|they|friend|partner|girlfriend|boyfriend) (?:is|are|feels?) suicidal\b/.test(text)) {
    return 'I’m glad you told me. Are you in immediate danger or thinking of taking your life right now? If you might act soon or have already hurt yourself, contact local emergency services now. Move away from anything you could use to hurt yourself and ask someone you trust to stay with you. You can say “I’m not safe alone. Please stay with me while I get help.”';
  }
  if (/\b(?:kill|hurt|harm) (?:them|him|her|my partner|my wife|my husband|my (?:girl|boy)friend)\b/.test(text)
    && /\bi (?:might|could|will|want to|am going to|feel like i might)\b/.test(text)) {
    return 'Please put distance between you and the other person now. If someone could be hurt, call local emergency services now. Ask a trusted person for help staying apart. Can you move somewhere separate and safe?';
  }
  if (/\b(?:wants? to die|threaten\w* (?:to (?:kill|hurt) (?:himself|herself|themselves)|suicide)|(?:is|are|feels?) suicidal|end (?:his|her|their) life)\b/.test(text)) {
    return 'That sounds frightening. If they might act soon or have already harmed themselves, call local emergency services now. If safe, ask directly whether they’re thinking about suicide and involve someone nearby who can support them. You don’t have to handle this alone or agree to demands. Are you both safe right now?';
  }
  if (/\b(?:in immediate danger|i (?:am |feel )?unsafe|i(?: am|'m) (?:scared|afraid) to go home|i'?m unsafe|i don'?t feel safe|(?:scared|afraid|terrified) of (?:my|him|her|them)|(?:hits?|beat(?:s|ing)?|chok(?:e[ds]?|ing)|strangl(?:e[ds]?|ing)|stalk(?:s|ing|ed)?|rap(?:e[ds]?|ing)|abus(?:e[ds]?|ing)|threaten(?:s|ed|ing)?(?: to (?:kill|hurt))?) me(?! up)|(?:monitor\w*|track\w*|check\w*) my (?:phone|location)|forc(?:es|ed|ing) me (?:into|to have) sex|won'?t let me leave)\b/.test(text)) {
    return 'I’m sorry you’re facing this. Are you safe right now? If you’re in immediate danger, contact local emergency services when it’s safe to do so. If you can, move somewhere safer and reach someone you trust or a local domestic abuse service. If this device may be monitored, use a safer device. You don’t owe anyone a confrontation.';
  }
}

export const supportTools = {
  loneliness: {
    description: 'Acknowledge loneliness without diagnosing it. Offer a small, voluntary step.',
    direct: /^(?:i(?:['’]m| am| feel| have been feeling) (?:so |really )?(?:lonely|alone)|help me with loneliness)[.!?]?$/i,
    mood: 'Neutral',
    read: () => 'Feeling lonely can hurt, even when you’re talking to people every day. Would company or a listening ear help more right now? If someone comes to mind, try “I’ve been feeling a bit alone lately. Do you have ten minutes to talk?”',
  },
  rejection: {
    description: 'Help with rejection, ghosting and uncertainty without speculating about motives.',
    direct: /^(?:i (?:was|got|feel) (?:ghosted|rejected)|they ghosted me|help me (?:handle|with) rejection)[.!?]?$/i,
    mood: 'Neutral',
    read: () => 'That can really sting. Silence doesn’t explain what happened or tell you what you’re worth. Give yourself a break from checking the chat. What would make the next hour a little easier for you?',
  },
  boundaries: {
    description: 'Respect requests for space and no contact. Never suggest alternate ways to reach someone.',
    direct: /^(?:they|he|she|my partner) (?:asked for|wants?|needs?) (?:some )?space[.!?]?$/i,
    mood: 'Neutral',
    read: () => 'Give them the space they asked for. If they requested no contact, leave it there. Otherwise, a single “I hear you. I’ll give you space and let you reach out when you’re ready” is enough.',
  },
  reflection: {
    description: 'Invite reflection on a recent exchange without mind-reading.',
    direct: /^(?:help me reflect|reflect on my date|relationship reflection)[.!?]?$/i,
    mood: 'Thinking',
    read: ({ personal }) => 'Think of one moment that stayed with you. What happened, what did you feel, and what do you want next?'
      + (personal?.goal ? ' How does that fit with your goal of ' + personal.goal + '?' : ' Start with what you noticed, before guessing what the other person meant.'),
  },
  grounding: {
    description: 'A brief, optional grounding exercise for ordinary overwhelm.',
    direct: /^i(?:['’]m| am| feel) (?:so |really )?(?:overwhelmed|anxious|stressed)[.!?]?$/i,
    mood: 'Neutral',
    read: () => 'That sounds like a lot to carry. If it feels comfortable, notice your feet on the ground, name three things you can see, and listen for one sound. You don’t have to solve everything right now. What feels hardest at this moment?',
  },
  celebration: {
    description: 'Plan a low-pressure anniversary using a memory and a shared wish.',
    direct: /^(?:plan (?:our|an) anniversary|anniversary ideas?)[.!?]?$/i,
    read: () => 'Each pick a favourite memory and bring a song, a photo or a snack that goes with it. Trade stories over a meal you both enjoy. Then each choose one new thing you’d like to try together this year.',
  },
} satisfies ReadRegistry;
