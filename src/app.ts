import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { config } from './config.ts';
import { AppError } from './errors.ts';
import { checkHealth } from './health.ts';
import { authRoutes } from './routes/auth.ts';
import { createGemini, type Gemini } from './gemini.ts';
import { evalRoutes } from './routes/eval.ts';
import { landingRoutes } from './routes/landing.ts';
import { orderRoutes } from './routes/orders.ts';
import { paymentRoutes } from './routes/payments.ts';
import { riderRoutes } from './routes/riders.ts';
import { supportRoutes } from './routes/support.ts';
import { trackingRoutes } from './routes/tracking.ts';

const geminiFromConfig = () => (config.GEMINI_API_KEY
  ? createGemini({ apiKey: config.GEMINI_API_KEY, model: config.GEMINI_MODEL, timeoutMs: config.GEMINI_TIMEOUT_MS }) : null);

/** Builds the app without listening on a port, so tests can call it directly. */
export async function buildApp({ logger = true, gemini = geminiFromConfig() }: { logger?: boolean; gemini?: Gemini | null } = {}) {
  const app = Fastify({ logger }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Every error leaves the API as { error: { code, message, details? } }.
  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({ path: `${err.validationContext ?? 'body'}${v.instancePath}`, message: v.message }));
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Request is not valid', details } });
    }
    const status = 'statusCode' in err ? err.statusCode ?? 500 : 500;
    if (status < 500) {
      return reply.code(status).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    }
    req.log.error(err); // full detail goes to the log, never to the client
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url}` } }));

  await app.register(jwt, {
    secret: config.JWT_SECRET,
    sign: { algorithm: 'HS256', expiresIn: '24h' },
    verify: { algorithms: ['HS256'] }, // never trust the algorithm named inside the token
  });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', description: 'Order dispatch and live tracking', version: pkg.version },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(landingRoutes, { version: pkg.version });

  const state = z.enum(['up', 'down']);
  const health = z.object({ postgres: state, redis: state, worker: state });
  app.get('/health', {
    schema: { tags: ['system'], summary: 'Are the database, Redis and worker reachable?', response: { 200: health, 503: health } },
  }, async (_req, reply) => {
    const result = await checkHealth();
    // A stopped worker is reported but keeps 200: the API itself can still serve requests.
    const ok = result.postgres === 'up' && result.redis === 'up';
    return reply.code(ok ? 200 : 503).send(result);
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes, { gemini });
  if (config.EVAL_HOOKS) await app.register(evalRoutes);

  return app;
}
