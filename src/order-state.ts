import type { Role } from './auth.ts';
import { AppError } from './errors.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/**
 * Every legal move and who may make it. Anything not listed here is illegal.
 * Cancelling: the customer until the restaurant accepts, the restaurant until the food is ready,
 * an admin until pickup. After pickup nobody can cancel.
 */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

/** 403 if this role can never make the move, 409 if it can but not from the current status. */
export function assertTransition(from: Status, to: Status, role: Role) {
  const everAllowed = Object.values(TRANSITIONS).some((moves) => moves[to]?.includes(role));
  if (!everAllowed) throw new AppError(403, 'FORBIDDEN', `A ${role} cannot set an order to ${to}`);
  if (!TRANSITIONS[from][to]?.includes(role)) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `A ${role} cannot move an order from ${from} to ${to}`, { from, to });
  }
}
