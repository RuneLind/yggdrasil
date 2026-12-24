import net from "node:net";

/**
 * A TCP proxy in front of Postgres that shows `onSend` each chunk the client sends, as
 * text, and passes it on once `onSend` has settled. A chunk is one write of the client's
 * and can hold several statements, those it sent without waiting for an answer: the
 * proxy stops before the chunk, not between its statements. When `onSend` throws, the
 * connection is cut and nothing more reaches the database.
 */
export async function statementProxy(databaseUrl: string, onSend: (sent: string) => void | Promise<void>) {
  const target = new URL(databaseUrl);
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    let passedOn = Promise.resolve();
    client.on("data", (chunk) => {
      passedOn = passedOn.then(async () => {
        if (upstream.destroyed) return;
        await onSend(chunk.toString("latin1"));
        upstream.write(chunk);
      }).catch(() => void upstream.destroy());
    });
    upstream.on("data", (chunk) => client.write(chunk));
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  return { url: url.toString(), close: () => server.close() };
}

/**
 * A proxy that stops passing the client's bytes on once they contain `marker`, until
 * `release()`. A test uses it to commit something between two queries of a tool that
 * runs in another process.
 */
export async function pausingProxy(databaseUrl: string, marker: string) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const proxy = await statementProxy(databaseUrl, async (sent) => {
    if (!sent.includes(marker)) return;
    reached.resolve();
    await released.promise;
  });
  return {
    ...proxy,
    /** Resolves when the client has sent `marker`. */
    reached: reached.promise,
    release: () => released.resolve(),
  };
}
