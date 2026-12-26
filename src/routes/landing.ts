import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';

/** The page at `/`. It is one file without outside resources, and gets its live status from /health in the browser. */
export const landingRoutes: FastifyPluginAsync<{ version: string }> = async (app, { version }) => {
  const page = readFileSync(new URL('../landing.html', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n') // browsers hash the text with \n, so a Windows checkout must not differ
    .replaceAll('{{version}}', version);
  // Only the page's own style and script may run, recognised by their hash.
  const hashOf = (tag: string) => {
    const text = page.split(`<${tag}>`)[1]!.split(`</${tag}>`)[0]!;
    return `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
  };
  const headers = {
    'content-security-policy': `default-src 'none'; style-src ${hashOf('style')}; script-src ${hashOf('script')}; `
      + `connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-cache',
  };
  app.get('/', { schema: { hide: true } }, (_req, reply) => reply.headers(headers).type('text/html; charset=utf-8').send(page));
};
