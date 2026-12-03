// Local TCP fault fixture in a worker: runner spawnSync must not block its proxy.
import net from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';

const target = new URL(workerData.url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname)) throw new Error('proxy target must be local');
let stallNext = true, connections = 0;
const sockets = new Set();
const track = (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); return socket; };
const server = net.createServer((socket) => {
  connections++;
  track(socket);
  if (stallNext) { stallNext = false; return; }
  const upstream = track(net.createConnection({ host: target.hostname, port: Number(target.port || 5432) }));
  socket.on('error', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
  socket.pipe(upstream).pipe(socket);
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ type: 'ready', port: server.address().port }));
parentPort.on('message', (message) => {
  if (message.type === 'state') parentPort.postMessage({ type: 'state', connections });
  if (message.type === 'stall-next') { stallNext = true; parentPort.postMessage({ type: 'stall-next' }); }
  if (message.type === 'close') {
    for (const socket of sockets) socket.destroy();
    server.close(() => parentPort.close());
  }
});
