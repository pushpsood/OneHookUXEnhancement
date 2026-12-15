/** Select relevant sections locally. Only the public product guide is cached. */
const terms = (text: string) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .filter(word => !['the','and','does','how','what','for','onehook','with','can','you','this','from','that'].includes(word)));

function indexGuide(text: string) {
  const parts = text.split(/(?=^#{1,4} )/m).flatMap(section => section.match(/[\s\S]{1,2400}/g) ?? []);
  const rows = parts.map((part, i) => ({ part, i, words: terms(part), title: terms(part.split('\n', 1)[0] ?? '') }));
  return (query: string) => {
    const keys = [...terms(query)].slice(0, 40);
    return rows.map(({ part, i, words, title }) => ({
      part, score: keys.reduce((sum, k) => sum + (title.has(k) ? 4 : words.has(k) ? 1 : 0), i === 0 ? 0.5 : 0),
    })).sort((a, b) => b.score - a.score).slice(0, 5).map(row => row.part).join('\n').slice(0, 9600);
  };
}

export function productGuide(load: () => Promise<string>, now = Date.now) {
  let read: ReturnType<typeof indexGuide> | undefined;
  let nextRefresh = 0;
  let inflight: Promise<void> | undefined;
  return async (query: string) => {
    if (now() >= nextRefresh) {
      inflight ??= load().then(text => {
        if (!text.trim()) throw new Error('Empty guide');
        read = indexGuide(text);
        nextRefresh = now() + 600_000;
      }).catch(() => {
        nextRefresh = now() + 30_000;
        console.warn('Product guide refresh unavailable');
      }).finally(() => { inflight = undefined; });
      if (!read) await inflight;
    }
    return read?.(query) ?? 'Product guide unavailable. Say what you cannot verify. Never invent product features or prices.';
  };
}
