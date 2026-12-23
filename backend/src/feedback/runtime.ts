import { job } from '../telemetry';
import { TicketDesk, type AdminInbox } from './admin';
import type { ContainerClient } from '@azure/storage-blob';
import { BlobInbox, FeedbackInbox, type FeedbackPort } from './inbox';
import type { ReviewQueue } from './queue';
import { receiptKey } from './receipt';

// The web process owns intake and authenticated reads only. Bootstrap retries
// are bounded in frequency and never scan feedback or run a model.
export function startFeedback(container: ContainerClient, queue: ReviewQueue, fence?:import('./inbox').InboxStore['protect']): FeedbackPort & AdminInbox {
  let inbox: FeedbackInbox | undefined;
  let desk: TicketDesk | undefined;
  async function initialize() {
    try {
      const keys = await job('feedback.initialize', () => receiptKey(container));
      const store = new BlobInbox(container, queue,fence);
      inbox = new FeedbackInbox(store, keys, queue);
      desk = new TicketDesk(container, store, keys, queue);
    } catch {
      console.error('Feedback bootstrap unavailable');
      setTimeout(initialize, 20000).unref();
    }
  }
  void initialize();
  return {
    issue: (subject, turn) => inbox?.issue(subject, turn),
    ratings: async (subject, ids) => {
      if (!inbox) throw new Error('Review unavailable');
      return inbox.ratings(subject, ids);
    },
    record: async (subject, input) => {
      if (!inbox) throw new Error('Review unavailable');
      return inbox.record(subject, input);
    },
    review: async (body, actor) => {
      if (!desk) throw new Error('Review unavailable');
      return desk.review(body, actor);
    },
  };
}
