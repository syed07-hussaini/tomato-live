// A small tracking client that survives disconnects.
// Usage: npm run track -- <order id> <token> [api url]
import { pathToFileURL } from 'node:url';

const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 30_000;
const SILENCE_MS = 40_000; // the server sends something every 15 s, so longer silence means a dead connection
const STEADY_MS = 10_000; // a connection that lived this long was healthy: start again with short waits

type Options = {
  onMessage: (message: any, id: string | undefined) => void;
  onWait?: (ms: number, attempt: number) => void;
  signal?: AbortSignal;
  firstWaitMs?: number;
};

/** Exponential backoff with full jitter: a random wait below a limit that doubles with every failure. */
export const waitBefore = (attempt: number, first = FIRST_WAIT_MS) => Math.random() * Math.min(LONGEST_WAIT_MS, first * 2 ** attempt);

/** Follows an order until it is finished. Resolves with why it stopped: "finished", "stopped", or a refusal such as "HTTP 403". */
export async function trackOrder(url: string, orderId: string, token: string, { onMessage, onWait, signal, firstWaitMs }: Options): Promise<string> {
  let lastId: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const connection = new AbortController();
    const stop = () => connection.abort();
    signal?.addEventListener('abort', stop);
    let silence = setTimeout(stop, SILENCE_MS);
    try {
      const res = await fetch(`${url}/api/orders/${orderId}/track`, {
        headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...(lastId && { 'last-event-id': lastId }) },
        signal: connection.signal,
      });
      if (res.status === 204) return 'finished';
      // Asking again cannot fix a bad token or somebody else's order. 429 and 5xx can pass, so those retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return `HTTP ${res.status}`;
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);

      let buffer = '';
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        clearTimeout(silence);
        silence = setTimeout(stop, SILENCE_MS);
        buffer += chunk;
        const events = buffer.split('\n\n');
        buffer = events.pop()!; // the last part may still be incomplete
        for (const event of events) {
          const field = (name: string) => event.split('\n').find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
          const data = field('data');
          if (!data) continue; // keep-alive or retry
          lastId = field('id') ?? lastId;
          const message = JSON.parse(data);
          onMessage(message, field('id'));
          if (field('id') && ['DELIVERED', 'CANCELLED'].includes(message.status)) return 'finished';
        }
      }
    } catch {
      // network failure or server error: fall through to the wait
    } finally {
      clearTimeout(silence);
      signal?.removeEventListener('abort', stop);
      connection.abort();
    }
    if (signal?.aborted) return 'stopped';
    if (Date.now() - started > STEADY_MS) attempt = 0;
    const ms = waitBefore(attempt, firstWaitMs);
    onWait?.(ms, attempt);
    await new Promise((done) => setTimeout(done, ms));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [orderId, token, url = 'http://localhost:4000'] = process.argv.slice(2);
  if (!orderId || !token) {
    console.error('Usage: npm run track -- <order id> <token> [api url]');
    process.exit(1);
  }
  console.log(await trackOrder(url, orderId, token, {
    onMessage: (m) => console.log(new Date().toLocaleTimeString(), m.type, m.status, m.rider_location, `ETA ${m.eta_seconds ?? '-'} s`),
    onWait: (ms) => console.log(`disconnected, trying again in ${Math.round(ms)} ms`),
  }));
}
