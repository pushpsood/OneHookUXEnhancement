import { TicketDesk, type AdminInbox } from './admin';
import type { ContainerClient } from '@azure/storage-blob';
import type { ChatModel } from '../agent/model';
import { BlobInbox, FeedbackInbox, type FeedbackPort } from './inbox';
import { receiptKey } from './receipt';
import { FeedbackAgent } from './reviewer';

// Chat never waits for key bootstrap, storage recovery, a sweep or a reviewer.
export function startFeedback(container: ContainerClient, model: ChatModel): FeedbackPort & AdminInbox {
  let inbox: FeedbackInbox | undefined;
  let desk: TicketDesk | undefined;
  async function poll() {
    try {
      if (!inbox) {
        const keys = await receiptKey(container);
        const store = new BlobInbox(container);
        inbox = new FeedbackInbox(store, keys, new FeedbackAgent(model));
        desk = new TicketDesk(container, store, keys);
      }
      await inbox.drain();
    } catch { console.error('Feedback worker unavailable'); }
    finally { setTimeout(poll, 20000).unref(); }
  }
  void poll();
  return {
    issue: (subject, turn) => inbox?.issue(subject, turn),
    submit: async (subject, input) => {
      if (!inbox) throw new Error('Review unavailable');
      return inbox.submit(subject, input);
    },
    review: async (body, actor) => {
      if (!desk) throw new Error('Review unavailable');
      return desk.review(body, actor);
    },
  };
}
