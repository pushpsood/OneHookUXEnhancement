import type { ContainerClient } from '@azure/storage-blob';
import type { ChatModel } from '../agent/model';
import { BlobInbox, FeedbackInbox, type FeedbackPort } from './inbox';
import { receiptKey } from './receipt';
import { FeedbackAgent } from './reviewer';

// Chat never waits for key bootstrap, storage recovery, a sweep or a reviewer.
export function startFeedback(container: ContainerClient, model: ChatModel): FeedbackPort {
  let inbox: FeedbackInbox | undefined;
  async function poll() {
    try {
      inbox ??= new FeedbackInbox(new BlobInbox(container), await receiptKey(container), new FeedbackAgent(model));
      await inbox.drain();
    } catch { console.error('Feedback worker unavailable'); }
    finally { setTimeout(poll, 20000).unref(); }
  }
  void poll();
  return {
    issue: (subject, turn) => inbox?.issue(subject, turn),
    submit: async (subject, input) => {
      if (!inbox) throw new Error('Review unavailable');
      await inbox.submit(subject, input);
    },
  };
}
