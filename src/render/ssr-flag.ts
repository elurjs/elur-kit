// --- SSR flag utility ---
//
// `@elurjs/core` does not export `_setSSR`/`_isSSR`. The reactivity state lives
// on `globalThis[Symbol.for("@elurjs/core/reactivity-state")]` and the kit owns
// the `ssr` boolean on it: `renderToString` sets it to `true` while server
// rendering so `isSSR()` reflects the current render mode for user code
// (environment reads, client-only guards, ...).
//
// This module manipulates that flag directly so the kit does not depend on
// private exports that may or may not be present in a given elur release.

import { AsyncLocalStorage } from "node:async_hooks";

const STATE_KEY = Symbol.for("@elurjs/core/reactivity-state");

type ReactivityState = { ssr?: boolean };

const ssrALS = new AsyncLocalStorage<boolean>();
let activeSsrDepth = 0;

function getState(): ReactivityState | undefined {
  return (globalThis as Record<symbol, unknown>)[STATE_KEY] as
    | ReactivityState
    | undefined;
}

/** Sets the SSR flag on the Elur reactivity state. No-op if state is absent. */
export function setSSR(value: boolean): void {
  const state = getState();
  if (state) state.ssr = value;
}

/**
 * Runs an async or sync SSR render inside an isolated `AsyncLocalStorage`
 * context so concurrent server renders never clobber each other's `isSSR()`
 * state while still keeping the global reactivity state flag in sync.
 */
export async function runWithSSR<T>(fn: () => Promise<T> | T): Promise<T> {
  activeSsrDepth++;
  setSSR(true);
  try {
    return await ssrALS.run(true, fn);
  } finally {
    activeSsrDepth--;
    if (activeSsrDepth <= 0) {
      activeSsrDepth = 0;
      setSSR(false);
    }
  }
}

/** Reads the SSR flag (per-request ALS first, falling back to global state). */
export function isSSR(): boolean {
  const store = ssrALS.getStore();
  if (store !== undefined) return store;
  return getState()?.ssr ?? false;
}
