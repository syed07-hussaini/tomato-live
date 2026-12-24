// The only file that talks to Google. To use another provider, write another object with the same generate().

export type Part = { text?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> }; functionResponse?: object };
export type Content = { role: 'user' | 'model'; parts: Part[] };
export type FailureReason = 'TIMEOUT' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'PAUSED' | 'INVALID_OUTPUT';
export type Gemini = { timeoutMs: number; generate(body: object, deadline: number): Promise<Content> };

export class GeminiError extends Error {
  readonly reason: FailureReason;
  constructor(reason: FailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

const FAILURES_BEFORE_PAUSE = 3;
const PAUSE_MS = 30_000;
const RATE_LIMIT_PAUSE_MS = 60_000; // when Google does not say how long to wait
const BAD_KEY_PAUSE_MS = 5 * 60_000;
const MIN_TIME_FOR_RETRY_MS = 3000;

/**
 * Circuit breaker: after a rate limit, or 3 failures in a row, we stop calling for a while and fail at once, so
 * customers do not wait for something that is not working. After the pause ONE request tests the service: success
 * goes back to normal, failure pauses again. The state is per process, which is enough to protect ourselves.
 */
export function createGemini({ apiKey, model, timeoutMs, url = 'https://generativelanguage.googleapis.com/v1beta', pauseMs = PAUSE_MS }:
  { apiKey: string; model: string; timeoutMs: number; url?: string; pauseMs?: number }): Gemini {
  let failures = 0;
  let pausedUntil = 0; // 0 = normal
  let testing = false;

  const pause = (ms: number) => { pausedUntil = Date.now() + ms; };
  const failed = () => { if (++failures >= FAILURES_BEFORE_PAUSE || pausedUntil) pause(pauseMs); };

  async function send(body: object, deadline: number): Promise<Content> {
    let res: Response;
    let json: any;
    try {
      res = await fetch(`${url}/models/${model}:generateContent`, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, // never in the URL: URLs get logged
      });
      json = await res.json().catch(() => null);
    } catch (err) {
      failed();
      const timedOut = (err as Error).name === 'TimeoutError';
      throw new GeminiError(timedOut ? 'TIMEOUT' : 'UNAVAILABLE', timedOut ? 'no answer in time' : 'could not connect');
    }
    if (res.ok) {
      failures = 0;
      pausedUntil = 0;
      const content = json?.candidates?.[0]?.content;
      if (!Array.isArray(content?.parts)) throw new GeminiError('INVALID_OUTPUT', 'the reply has no content');
      return content;
    }
    if (res.status === 429) {
      const asked = parseFloat(json?.error?.details?.find((d: any) => d.retryDelay)?.retryDelay) * 1000;
      pause(asked ? Math.min(Math.max(asked, 5000), 10 * 60_000) : RATE_LIMIT_PAUSE_MS);
      throw new GeminiError('RATE_LIMITED', 'HTTP 429');
    }
    if (res.status === 401 || res.status === 403) pause(BAD_KEY_PAUSE_MS); // waiting will not fix a bad key
    else failed();
    throw new GeminiError('UNAVAILABLE', `HTTP ${res.status}`);
  }

  return {
    timeoutMs,
    async generate(body, deadline) {
      const wasPaused = pausedUntil > 0;
      if (wasPaused) {
        if (Date.now() < pausedUntil || testing) throw new GeminiError('PAUSED', 'waiting after earlier failures');
        testing = true;
      }
      try {
        return await send(body, deadline);
      } catch (err) {
        // One more try, only for a short outage and only if there is time. Never after a rate limit: that makes it worse.
        const worthIt = err instanceof GeminiError && err.reason === 'UNAVAILABLE' && !pausedUntil
          && deadline - Date.now() > MIN_TIME_FOR_RETRY_MS;
        if (!worthIt) throw err;
        await new Promise((done) => setTimeout(done, 200 + Math.random() * 400));
        return await send(body, deadline);
      } finally {
        if (wasPaused) testing = false;
      }
    },
  };
}
