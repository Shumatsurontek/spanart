// The Worker's entry. The platform reads this module's exports as handlers and Durable
// Object classes, and refuses to start on anything else: everything testable lives in
// server.ts, and nothing but the two below is exported from here.

import { viemReader } from "./chain";
import type { Deps, Env } from "./env";
import { PaymentLedger, durableLedger } from "./ledger";
import { handle, sweep } from "./server";

function realDeps(env: Env): Deps {
  return { fetch: (input, init) => fetch(input, init), now: () => Date.now(), randomId: () => crypto.randomUUID(), chain: viemReader(env), ledger: durableLedger(env.LEDGER) };
}

export { PaymentLedger };

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, env, realDeps(env));
  },
  scheduled(_event: unknown, env: Env, context: { waitUntil(promise: Promise<unknown>): void }): void {
    context.waitUntil(sweep(env, realDeps(env)));
  },
};
