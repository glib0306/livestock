// Authenticated WebSocket hub (ARCH-02). Clients connect to /ws?token=..., then
// receive only topics their role may read.
import WebSocket from 'ws';
import url from 'url';
import type { Server } from 'http';
import type { EventEmitter } from 'events';
import { can, Auth } from './auth';

const TOPIC_MODULE: Record<string, string> = { cps: 'cps', mes: 'mes', erp: 'erp', audit: 'system', system: 'system' };

export interface ClientInfo { id: number; username: string; role: string; app: string; ip: string | undefined; connected_at: string }
type LiveSocket = WebSocket & { isAlive?: boolean };

export function createHub({ server, auth, bus }: { server: Server; auth: Auth; bus: EventEmitter }) {
  const wss = new WebSocket.Server({ noServer: true });
  const clients = new Map<LiveSocket, ClientInfo>();
  let seq = 0;

  server.on('upgrade', async (req, socket, head) => {
    const u = url.parse(req.url || '', true);
    if (u.pathname !== '/ws') { socket.destroy(); return; }
    let user = null;
    try { user = await auth.resolve(u.query.token); } catch (_) { user = null; }
    if (!user || user.must_change_password) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    const who = user;
    wss.handleUpgrade(req, socket as import('net').Socket, head, (ws: LiveSocket) => {
      const id = ++seq;
      const info: ClientInfo = { id, username: who.username, role: who.role, app: String(u.query.app || 'unknown').slice(0, 16), ip: req.socket.remoteAddress, connected_at: new Date().toISOString() };
      clients.set(ws, info);
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
      ws.send(JSON.stringify({ topic: 'hello', data: { id, server_time: new Date().toISOString() } }));
    });
  });

  bus.on('broadcast', (msg: { topic: string; data: unknown }) => {
    const mod = TOPIC_MODULE[String(msg.topic).split('.')[0]] || 'system';
    const payload = JSON.stringify(msg);
    for (const [ws, info] of clients) {
      if (ws.readyState === WebSocket.OPEN && can(info.role, mod, 'read')) ws.send(payload);
    }
  });

  const heartbeat = setInterval(() => {
    for (const ws of clients.keys()) {
      if (!ws.isAlive) { ws.terminate(); clients.delete(ws); continue; }
      ws.isAlive = false; ws.ping();
    }
  }, 30000);

  return {
    list: (): ClientInfo[] => Array.from(clients.values()),
    close: () => { clearInterval(heartbeat); for (const ws of clients.keys()) ws.terminate(); wss.close(); }
  };
}
export type Hub = ReturnType<typeof createHub>;
