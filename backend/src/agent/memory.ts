import {cell, type CellSource} from '../state/cells';
import { stableReference } from '../plaintextChatSessionStore';

import { isDeepStrictEqual } from 'node:util';
import { observe, type MatchMemory } from './matchMemory';
import { topic } from './topics';
const goals = ['friendship', 'dating', 'marriage', 'long-term relationship', 'companionship', 'exploring'];
const styles = ['direct', 'gentle', 'brief', 'reflective'];
const week = 7 * 86400_000;
type Interest = string;
export interface Preferences {
  matches?: MatchMemory;
  noLearning?: boolean;
  interests?: Interest[];
  goal?: string;
  style?: string;
  nextCheckIn?: number;
  expires: number;
}
type Command =
  | { kind: 'add' | 'remove'; value: Interest }
  | { kind: 'style' | 'goal'; value: string }
  | { kind: 'show' | 'clear' | 'enable' | 'disable' | 'help' | 'forgetGoal' | 'forgetStyle' | 'learn' | 'pauseLearning' };

export function memoryCommand(message: string): Command | undefined {
  const text = message.toLowerCase().trim().replace(/[.!?]$/, '');
  if (/^(enable|disable) match learning$/.test(text)) return { kind: text.startsWith('enable') ? 'learn' : 'pauseLearning' };
  if (/^(show my memory|what do you remember about me)$/.test(text)) return { kind: 'show' };
  if (/^(forget my memory|forget everything about me|clear my memory)$/.test(text)) return { kind: 'clear' };
  if (/^(enable|disable) weekly check-ins$/.test(text)) return { kind: text.startsWith('enable') ? 'enable' : 'disable' };
  if (/^forget my (goal|style)$/.test(text)) return { kind: text.endsWith('goal') ? 'forgetGoal' : 'forgetStyle' };
  const item = /^(remember (?:that )?i (?:like|enjoy|love)|forget) (.+)$/.exec(text);
  const interest = item && topic(item[2]!);
  if (item && interest) {
    return { kind: item[1] === 'forget' ? 'remove' : 'add', value: interest };
  }
  const pref = /^remember my (goal|style) is (.+)$/.exec(text);
  if (pref && (pref[1] === 'goal' ? goals : styles).includes(pref[2]!)) {
    return { kind: pref[1] as 'goal' | 'style', value: pref[2]! };
  }
  if (/^(?:remember (?:that )?i |remember my |forget |memory help$)/.test(text)) return { kind: 'help' };
}

const help = 'I can remember selected preferences for up to 90 days between updates, only for your personal chat. Try “Remember I like music”, “Remember my goal is friendship”, or “Remember my style is gentle”. To review or remove them, say “Show my memory”, “Forget music” or “Forget my memory”. Say “Enable weekly check-ins” for an in-chat reminder. Say “Disable match learning” to clear and stop learned suggestions. This is separate from saved chat history.';
function summary(prefs?: Preferences) {
  if (!prefs) return 'I have no saved preferences. ' + help;
  const m = prefs.matches;
  const rows = [
    prefs.noLearning && 'Match learning is off.',
    m && 'Match learning · chat feedback and recent profile interactions. Say “Disable match learning” to clear and stop it.',
    m?.height && 'Height preference · ' + m.height,
    m?.liked.length && 'Preferred · ' + m.liked.join(', '),
    m?.avoided.length && 'Avoid · ' + m.avoided.join(', '),
    m && Object.keys(m.scores).length && 'Recent interest signals · ' + Object.keys(m.scores).join(', '),
    prefs.interests?.length && 'Interests · ' + prefs.interests.join(', '),
    prefs.style && 'Communication · ' + prefs.style, prefs.goal && 'Goal · ' + prefs.goal,
    prefs.nextCheckIn && 'Weekly check-ins · enabled in chat',
  ].filter(Boolean);
  return rows.join('\n') + '\n\n' + help;
}

export class MemberMemory {
  private readonly snapshots = new WeakMap<Preferences, string>();
  constructor(private readonly container: CellSource, private readonly now = Date.now) {}
  private blob(subject: string) {
    return cell(this.container, 'memory/' + stableReference(subject) + '/preferences.json');
  }

  private async load(subject: string, withVersion: boolean) {
    const blob = this.blob(subject);
    const row=await blob.read<Preferences>();
    const prefs=row?.value;
    return {version:withVersion?row?.etag:undefined,prefs:prefs && prefs.expires>this.now()?prefs:undefined};
  }

  async read(subject: string) {
    const { prefs, version } = await this.load(subject, true);
    if (prefs && version) this.snapshots.set(prefs, version);
    return prefs;
  }

  private async change(subject: string, apply: (prefs: Preferences) => boolean, extend = true) {
    const blob = this.blob(subject);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const { version, prefs = { expires: 0 } } = await this.load(subject, true);
        if (!apply(prefs)) return false;
        if (!prefs.interests?.length && !prefs.style && !prefs.goal && !prefs.nextCheckIn && !prefs.matches && !prefs.noLearning) {
          if (version) await blob.remove(version);
        } else {
          if (extend) prefs.expires = this.now() + 90 * 86400_000;
          await blob.put(prefs,version??'*');
        }
        return true;
      } catch (error) {
        if (![409,412].includes((error as {statusCode?: number}).statusCode ?? 0)) throw error;
      }
    }
    throw new Error('Concurrent memory changes');
  }

  async recordCardEvents(subject: string, events: string[]) {
    let applied = 0;
    // Conditional writes retry from the latest member state. A concurrent opt-out or
    // deletion leaves no receipts and must never recreate the preference record.
    await this.change(subject, prefs => {
      applied = 0;
      if (prefs.noLearning || !prefs.matches) return false;
      const { skipped, opened } = observe(prefs.matches, events, this.now(), true);
      applied = skipped + opened;
      return applied > 0;
    }, false);
    return applied;
  }

  async saveMatches(subject: string, matches: MatchMemory, snapshot?: Preferences) {
    // A concurrent control, turn or erasure wins. Only rebase independent card reactions.
    if (snapshot?.noLearning) return false;
    const version = snapshot && this.snapshots.get(snapshot);
    if (snapshot && !version) return false;
    try {
      await this.blob(subject).put({ ...snapshot, matches, expires: this.now() + 90 * 86400_000 }, version ?? '*');
      return true;
    } catch (error) {
      if (![404,409,412].includes((error as {statusCode?: number}).statusCode ?? 0)) throw error;
      if (!snapshot?.matches) return false;
      const now = this.now();
      const withoutEvents = (p: Preferences) => ({
        ...p, matches: p.matches && { ...p.matches, scores: undefined,
          impressions: p.matches.impressions.filter(i => i.until > now)
            .map(({ reaction, pendingSkip, ...card }) => card) }
      });
      return this.change(subject, latest => {
        if (!latest.matches || !isDeepStrictEqual(withoutEvents(latest), withoutEvents(snapshot))) return false;
        const merged = structuredClone(matches);
        const newer = latest.matches.impressions.filter(i => i.reaction &&
          i.reaction !== snapshot.matches!.impressions.find(s => s.receipt === i.receipt)?.reaction);
        if (!newer.length) return false;
        // Keep even a reaction to the oldest card evicted by a new shortlist.
        merged.scores = { ...latest.matches.scores };
        for (const card of merged.impressions) {
          const current = latest.matches.impressions.find(i => i.receipt === card.receipt);
          if (!current) continue;
          const planned = card.reaction;
          if (current.reaction) card.reaction = current.reaction; else delete card.reaction;
          if (planned) observe(merged, [card.receipt + '.' + planned], now);
          if (newer.includes(current) && current.pendingSkip && planned !== 'skip') card.pendingSkip = true;
        }
        latest.matches = merged;
        return true;
      });
    }
  }

  async control(subject: string, command: Command) {
    if (command.kind === 'show') return summary(await this.read(subject));
    if (command.kind === 'help') return 'Nothing saved. ' + help;
    if (command.kind === 'clear') {
      await this.blob(subject).remove();
      return 'I cleared your preferences and reminders. Saved conversations are separate and can be deleted from your chat history.';
    }
    await this.change(subject, prefs => {
      switch (command.kind) {
        case 'add': prefs.interests = [...new Set([...(prefs.interests ?? []), command.value])]; break;
        case 'pauseLearning': delete prefs.matches; prefs.noLearning = true; break;
        case 'learn': delete prefs.noLearning; break;
        case 'remove':
          if (prefs.matches) {
            const m = prefs.matches;
            m.liked = m.liked.filter(t => t !== command.value);
            m.avoided = m.avoided.filter(t => t !== command.value);
            m.focus = m.focus.filter(t => t !== command.value);
            delete m.turns;
            m.lessons = [];
            m.impressions = [];
            delete m.scores[command.value];
          }
          prefs.interests = (prefs.interests ?? []).filter(v => v !== command.value); break;
        case 'goal': prefs.goal = command.value; break;
        case 'style': prefs.style = command.value; break;
        case 'forgetGoal': delete prefs.goal; break;
        case 'forgetStyle': delete prefs.style; break;
        case 'enable': prefs.nextCheckIn ??= this.now() + week; break;
        case 'disable': delete prefs.nextCheckIn; break;
      }
      return true;
    });
    if (command.kind === 'learn') return 'Match learning is on.';
    if (command.kind === 'pauseLearning') return 'I cleared learned match preferences and stopped match learning.';
    if (command.kind === 'enable') return 'I’ll offer a weekly check-in when you next use personal chat after a week. Say “Disable weekly check-ins” to stop.';
    if (command.kind === 'disable') return 'Weekly check-ins are off.';
    return summary(await this.read(subject));
  }

  async due(subject: string) {
    return this.change(subject, prefs => {
      if (!prefs.nextCheckIn || prefs.nextCheckIn > this.now()) return false;
      prefs.nextCheckIn = this.now() + week;
      return true;
    }, false);
  }
}
