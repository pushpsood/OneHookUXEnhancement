// Consume OneHook's negotiated event stream from a POST response, including
// pre-stream validation errors. The host controls sign-in and idempotency.
export async function readChat(response, progress = () => {}) {
  const failure = status => Object.assign(new Error('Chat unavailable'), { status });
  if (!response.ok) throw failure(response.status);
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json();
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw failure(502);
      buffer = (buffer + value).replaceAll('\r\n', '\n');
      if (buffer.length > 128 * 1024) throw failure(502);
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const match = /^event: (\w+)\ndata: (.+)$/.exec(frame);
        if (!match) continue;
        const data = JSON.parse(match[2]);
        if (match[1] === 'progress') progress(data.phase);
        if (match[1] === 'failure') throw failure(data.status);
        if (match[1] === 'result' && typeof data.reply === 'string') return data;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
