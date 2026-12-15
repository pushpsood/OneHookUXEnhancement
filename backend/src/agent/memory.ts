import type { ContainerClient } from '@azure/storage-blob';
import { stableReference } from '../plaintextChatSessionStore';

export const interests = ['hiking', 'music', 'books', 'reading', 'cooking', 'cycling', 'travel', 'art', 'cinema',
  'writing', 'theatre', 'volunteering', 'languages', 'coffee', 'football', 'tennis', 'swimming', 'cricket', 'photography', 'dancing', 'running', 'yoga', 'pets', 'dogs', 'cats', 'poetry', 'games', 'gardening'] as const;
const goals = ['friendship', 'dating', 'marriage', 'long-term relationship', 'companionship', 'exploring'];
const styles = ['direct', 'gentle', 'brief', 'reflective'];
const week = 7 * 86400_000;
type Interest = typeof interests[number];
export interface Preferences {
  interests?: Interest[];
  goal?: string;
  style?: string;
  nextCheckIn?: number;
  expires: number;
}
type Command =
  | { kind: 'add' | 'remove'; value: Interest }
  | { kind: 'style' | 'goal'; value: string }
  | { kind: 'show' | 'clear' | 'enable' | 'disable' | 'help' | 'forgetGoal' | 'forgetStyle' };

export function memoryCommand(message: string): Command | undefined {
  const text = message.toLowerCase().trim().replace(/[.!?]$/, '');
  if (/^(show my memory|what do you remember about me)$/.test(text)) return { kind: 'show' };
  if (/^(forget my memory|forget everything about me|clear my memory)$/.test(text)) return { kind: 'clear' };
  if (/^(enable|disable) weekly check-ins$/.test(text)) return { kind: text.startsWith('enable') ? 'enable' : 'disable' };
  if (/^forget my (goal|style)$/.test(text)) return { kind: text.endsWith('goal') ? 'forgetGoal' : 'forgetStyle' };
  const item = /^(remember (?:that )?i (?:like|enjoy|love)|forget) (.+)$/.exec(text);
  if (item && interests.includes(item[2] as Interest)) {
    return { kind: item[1] === 'forget' ? 'remove' : 'add', value: item[2] as Interest };
  }
  const pref = /^remember my (goal|style) is (.+)$/.exec(text);
  if (pref && (pref[1] === 'goal' ? goals : styles).includes(pref[2]!)) {
    return { kind: pref[1] as 'goal' | 'style', value: pref[2]! };
  }
  if (/^(?:remember (?:that )?i |remember my |forget |memory help$)/.test(text)) return { kind: 'help' };
}

const help = 'I can remember selected preferences for up to 90 days between updates, only for your personal chat. Try “Remember I like music”, “Remember my goal is friendship”, or “Remember my style is gentle”. To review or remove them, say “Show my memory”, “Forget music” or “Forget my memory”. Say “Enable weekly check-ins” for an in-chat reminder. This is separate from saved chat history.';
function summary(prefs?: Preferences) {
  if (!prefs) return 'I have no saved preferences. ' + help;
  const rows = [
    prefs.interests?.length && 'Interests · ' + prefs.interests.join(', '),
    prefs.style && 'Communication · ' + prefs.style, prefs.goal && 'Goal · ' + prefs.goal,
    prefs.nextCheckIn && 'Weekly check-ins · enabled in chat',
  ].filter(Boolean);
  return rows.join('\n') + '\n\n' + help;
}

export class MemberMemory {
  constructor(private readonly container: ContainerClient, private readonly now = Date.now) {}
  private blob(subject: string) {
    return this.container.getBlockBlobClient('memory/' + stableReference(subject) + '/preferences.json');
  }

  private async load(subject: string, withVersion: boolean) {
    const blob = this.blob(subject);
    try {
      const version = withVersion ? (await blob.getProperties()).etag : undefined;
      if (withVersion && !version) throw new Error('Missing memory version');
      const raw = await blob.downloadToBuffer(0, undefined, version ? { conditions: { ifMatch: version } } : {});
      const prefs: Preferences = JSON.parse(raw.toString());
      return { version, prefs: prefs.expires > this.now() ? prefs : undefined };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return { version: undefined, prefs: undefined };
      throw error;
    }
  }

  async read(subject: string) { return (await this.load(subject, false)).prefs; }

  private async change(subject: string, apply: (prefs: Preferences) => boolean, extend = true) {
    const blob = this.blob(subject);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const { version, prefs = { expires: 0 } } = await this.load(subject, true);
        if (!apply(prefs)) return false;
        if (!prefs.interests?.length && !prefs.style && !prefs.goal && !prefs.nextCheckIn) {
          if (version) await blob.deleteIfExists({ conditions: { ifMatch: version } });
        } else {
          if (extend) prefs.expires = this.now() + 90 * 86400_000;
          await blob.uploadData(Buffer.from(JSON.stringify(prefs)), {
            conditions: version ? { ifMatch: version } : { ifNoneMatch: '*' },
          });
        }
        return true;
      } catch (error) {
        if (![409,412].includes((error as {statusCode?: number}).statusCode ?? 0)) throw error;
      }
    }
    throw new Error('Concurrent memory changes');
  }

  async control(subject: string, command: Command) {
    if (command.kind === 'show') return summary(await this.read(subject));
    if (command.kind === 'help') return 'Nothing saved. ' + help;
    if (command.kind === 'clear') {
      await this.blob(subject).deleteIfExists();
      return 'I cleared your preferences and reminders. Saved conversations are separate and can be deleted from your chat history.';
    }
    await this.change(subject, prefs => {
      switch (command.kind) {
        case 'add': prefs.interests = [...new Set([...(prefs.interests ?? []), command.value])]; break;
        case 'remove': prefs.interests = (prefs.interests ?? []).filter(v => v !== command.value); break;
        case 'goal': prefs.goal = command.value; break;
        case 'style': prefs.style = command.value; break;
        case 'forgetGoal': delete prefs.goal; break;
        case 'forgetStyle': delete prefs.style; break;
        case 'enable': prefs.nextCheckIn ??= this.now() + week; break;
        case 'disable': delete prefs.nextCheckIn; break;
      }
      return true;
    });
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
