import type { Socket } from "node:dgram";

/**
 * Binds a UDP socket, rejecting when it cannot (port taken, address not this machine's): dgram's bind callback alone
 * never settles then. Listening to the socket's later errors stays the caller's job.
 */
export const bindUdp = (socket: Socket, port: number, host?: string): Promise<void> =>
  new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.off("error", reject);
      resolve();
    });
  });
