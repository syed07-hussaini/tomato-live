import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Tests talk to the real Postgres and Redis from docker-compose, using the settings in .env.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
