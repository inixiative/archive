import type { Socket } from 'bun';

type Pipe = { peer?: Socket<Pipe>; queued: Uint8Array[] };
const flush = (socket: Socket<Pipe>) => {
  const { queued } = socket.data;
  while (queued.length) {
    const sent = socket.write(queued[0]!);
    if (sent < queued[0]!.length) {
      queued[0] = queued[0]!.subarray(Math.max(sent, 0));
      return;
    }
    queued.shift();
  }
};
const send = (socket: Socket<Pipe>, data: Uint8Array) => {
  socket.data.queued.push(new Uint8Array(data));
  flush(socket);
};

/** A test database behind a proxy that counts the bytes Postgres sends back. */
export function meteredDatabase(databaseUrl: string) {
  const target = new URL(databaseUrl);
  let received = 0;
  const proxy = Bun.listen<Pipe>({
    hostname: '127.0.0.1',
    port: 0,
    data: { queued: [] },
    socket: {
      async open(client) {
        client.data = { queued: [] };
        // Bytes the client sends before Postgres answers wait in the kernel.
        client.pause();
        client.data.peer = await Bun.connect<Pipe>({
          hostname: target.hostname,
          port: Number(target.port),
          data: { queued: [], peer: client },
          socket: {
            data(postgres, data) {
              received += data.length;
              send(postgres.data.peer!, data);
            },
            drain: flush,
            close: (postgres) => void postgres.data.peer?.end(),
          },
        });
        client.resume();
      },
      data: (client, data) => send(client.data.peer!, data),
      drain: flush,
      close: (client) => void client.data.peer?.end(),
    },
  });
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String(proxy.port);
  return {
    url: url.href,
    /** The bytes Postgres sent while `work` ran. */
    async bytesDuring(work: () => Promise<unknown>) {
      const before = received;
      await work();
      return received - before;
    },
    close: () => proxy.stop(true),
  };
}
