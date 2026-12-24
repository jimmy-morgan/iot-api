import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

// Just enough of each wire protocol for a client to connect and then have its query or ping stall.

export interface FakeServer {
  port: number;
  /** Sockets the server has seen closed, by either side. */
  closed(): number;
  close(): Promise<void>;
}

async function listen(onSocket: (socket: Socket) => void): Promise<FakeServer> {
  const sockets = new Set<Socket>();
  let closed = 0;
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      closed++;
    });
    onSocket(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    closed: () => closed,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function pgMessage(type: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'ascii');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const pgReady = () => pgMessage('Z', Buffer.from('I'));

/** Accepts any startup without a password; answers simple queries unless `stallQueries`, or hangs up on them if `dropQueries`. */
export function fakePostgres({
  stallQueries,
  dropQueries = false,
}: {
  stallQueries: boolean;
  dropQueries?: boolean;
}): Promise<FakeServer> {
  return listen((socket) => {
    let started = false;
    socket.on('data', (chunk: Buffer) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([pgMessage('R', Buffer.alloc(4)), pgReady()]));
        return;
      }
      for (let offset = 0; offset < chunk.length; offset += 1 + chunk.readInt32BE(offset + 1)) {
        const type = String.fromCharCode(chunk[offset]!);
        if (type === 'X') socket.end();
        if (type === 'Q' && dropQueries) socket.destroy();
        if (type === 'Q' && !stallQueries) {
          socket.write(Buffer.concat([pgMessage('C', Buffer.from('SELECT 1\0')), pgReady()]));
        }
      }
    });
  });
}

function parseCommands(buffer: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let rest = buffer;
  for (;;) {
    const match = /^\*(\d+)\r\n/.exec(rest);
    if (!match) return { commands, rest };
    let cursor = match[0].length;
    const args: string[] = [];
    for (let i = 0; i < Number(match[1]); i++) {
      const bulk = /^\$(\d+)\r\n/.exec(rest.slice(cursor));
      if (!bulk) return { commands, rest };
      const start = cursor + bulk[0].length;
      const end = start + Number(bulk[1]);
      if (rest.length < end + 2) return { commands, rest };
      args.push(rest.slice(start, end));
      cursor = end + 2;
    }
    commands.push(args);
    rest = rest.slice(cursor);
  }
}

/** Accepts AUTH, CLIENT and INFO so ioredis reaches `ready`; answers PING unless `stallPing`. */
export function fakeValkey({ stallPing }: { stallPing: boolean }): Promise<FakeServer> {
  return listen((socket) => {
    let buffer = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      const { commands, rest } = parseCommands(buffer + chunk);
      buffer = rest;
      for (const [name] of commands) {
        const command = name?.toLowerCase();
        if (command === 'info') {
          const info = 'redis_version:8.1.0\r\nloading:0\r\n';
          socket.write(`$${info.length}\r\n${info}\r\n`);
        } else if (command === 'ping') {
          if (!stallPing) socket.write('+PONG\r\n');
        } else if (command === 'quit') {
          socket.end('+OK\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });
}
