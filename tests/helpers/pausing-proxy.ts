import net from "node:net";

/**
 * A TCP proxy in front of Postgres that stops passing the client's bytes on once they
 * contain `marker`, until `release()`. A test uses it to commit something between two
 * queries of a tool that runs in another process.
 */
export async function pausingProxy(databaseUrl: string, marker: string) {
  const target = new URL(databaseUrl);
  let released = false;
  let markReached: () => void;
  const reached = new Promise<void>((r) => (markReached = r));
  let hold = false;
  const held: (() => void)[] = [];

  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    client.on("data", (chunk) => {
      if (!released && chunk.includes(marker)) {
        hold = true;
        markReached();
      }
      if (hold) held.push(() => upstream.write(chunk));
      else upstream.write(chunk);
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

  return {
    url: url.toString(),
    /** Resolves when the client has sent `marker`. */
    reached,
    release() {
      released = true;
      hold = false;
      for (const send of held.splice(0)) send();
    },
    close: () => server.close(),
  };
}
