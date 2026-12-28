import net from 'node:net';

/**
 * Unit tests never open a network connection. Every TCP client (ioredis, pg,
 * fetch, node:http, tls) connects through `net.Socket.prototype.connect`, so
 * refusing there covers them all. The socket fails on the next tick, as a
 * refused connection would, and the attempt is recorded so the unit setup can
 * fail the test even when the caller swallows the error (a fail-open Redis
 * call, say). A server the test started itself in this process is still
 * reachable, and so is a unix socket.
 */
export const NO_NETWORK = 'no network in unit tests: mock this call';

const refused: string[] = [];
const ownPorts = new Set<number>();

function connectTarget(args: unknown[]): { host: string; port: number } | null {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === 'object' && first !== null) {
    if ('path' in first && typeof first.path === 'string') return null;
    const port = 'port' in first ? Number(first.port) : Number.NaN;
    const host = 'host' in first && typeof first.host === 'string' ? first.host : 'localhost';
    return { host, port };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return null;
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) };
}

/** Returns and clears the connections refused since the last call. */
export function takeRefusedConnections(): string[] {
  return refused.splice(0);
}

export function installNoNetworkGuard(): void {
  const realConnect = net.Socket.prototype.connect;
  Object.defineProperty(net.Socket.prototype, 'connect', {
    configurable: true,
    writable: true,
    value: function connect(this: net.Socket, ...args: unknown[]): net.Socket {
      const target = connectTarget(args);
      if (target === null || ownPorts.has(target.port)) return Reflect.apply(realConnect, this, args);
      const where = `${target.host}:${target.port}`;
      refused.push(where);
      process.nextTick(() => this.destroy(new Error(`${NO_NETWORK} (connect to ${where})`)));
      return this;
    },
  });

  const realListen = net.Server.prototype.listen;
  Object.defineProperty(net.Server.prototype, 'listen', {
    configurable: true,
    writable: true,
    value: function listen(this: net.Server, ...args: unknown[]): net.Server {
      this.once('listening', () => {
        const address = this.address();
        if (address === null || typeof address === 'string') return;
        const { port } = address;
        ownPorts.add(port);
        this.once('close', () => ownPorts.delete(port));
      });
      return Reflect.apply(realListen, this, args);
    },
  });
}
