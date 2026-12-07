/** A readiness check: `null` when satisfied, else a short reason. */
export type ReadinessCheck = () => Promise<string | null>;

/** The connection a readiness check pings on. */
export interface ReadinessClient {
  ping(): Promise<unknown>;
  /** Drop the connection without waiting for the server. */
  destroy(): Promise<unknown>;
}

/**
 * "The database answers a ping within `timeoutMs`", on a connection of its own.
 *
 * Probes that arrive while a check is pending share it, so a stuck database
 * holds one connection, not one per probe. A check that times out or fails
 * destroys its client and the next check opens a fresh one: a half-open socket
 * (failover, dropped conntrack entry) can stay "open" for many minutes, and
 * waiting on it would keep the pod unready while new connections work.
 */
export function sharedDatabaseCheck(open: () => ReadinessClient, timeoutMs: number): ReadinessCheck {
  let client: ReadinessClient | null = null;
  let pending: Promise<string | null> | null = null;

  const drop = (c: ReadinessClient) => {
    if (client === c) client = null;
    c.destroy().catch(() => {});
  };

  const run = async (): Promise<string | null> => {
    const c = (client ??= open());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const outcome = await Promise.race([c.ping().then(() => "answered" as const), timedOut]);
      if (outcome === "answered") return null;
      console.error(`[yggdrasil] readiness: database did not answer within ${timeoutMs} ms; reconnecting`);
      drop(c);
      return "database timeout";
    } catch (e) {
      console.error("[yggdrasil] readiness: database did not answer:", e instanceof Error ? e.message : e);
      drop(c);
      return "database unreachable";
    } finally {
      clearTimeout(timer);
    }
  };

  return () =>
    (pending ??= run().finally(() => {
      pending = null;
    }));
}
