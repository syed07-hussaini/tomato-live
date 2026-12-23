import { Redis } from 'ioredis';
import { config } from './config.ts';

// family 0 = try both IPv4 and IPv6; private networks on some hosts are IPv6 only.
export const redis = new Redis(config.REDIS_URL, { family: 0, maxRetriesPerRequest: 2 });

redis.on('error', (err) => console.error('Redis error:', err.message));
