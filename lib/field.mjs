// 现场端口客户端：line / binary / udp 三种公布格式，只在 127.0.0.1 工作。
// 业务请求用 id 去重：回应丢失时用同一个 id 重发，设备返回已存下的收讫，
// 不会把同一次动作记成两次。

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { decoder, encode } from '../tools/device.mjs';

const host = '127.0.0.1';

export async function connectField({ mode, port }, { timeout = 1700 } = {}) {
  const udp = mode === 'udp';
  const socket = udp ? createSocket('udp4') : createConnection({ host, port });
  const queue = [];
  const waiters = [];
  let closed = false;

  const receive = (message) => {
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else queue.push(message);
  };
  if (udp) {
    socket.on('message', decoder('udp', receive));
    socket.on('error', () => {});
    socket.bind(0, host);
    await once(socket, 'listening');
  } else {
    socket.on('data', decoder(mode, receive));
    socket.on('error', () => {});
    await once(socket, 'connect');
  }

  const next = async () => {
    if (queue.length) return queue.shift();
    return new Promise((resolve, reject) => {
      const waiter = (message) => { clearTimeout(timer); resolve(message); };
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error('台架反馈超时'));
      }, timeout);
      waiters.push(waiter);
    });
  };

  const write = (message) => {
    const payload = encode(mode, message);
    if (udp) socket.send(payload, port, host);
    else socket.write(payload);
  };

  const request = async (message, { id = message.id } = {}) => {
    if (id !== undefined) write({ ...message, id });
    else write(message);
    return next();
  };

  return {
    mode,
    port,
    write,
    request,
    next,
    get closed() { return closed || socket.destroyed; },
    close() {
      closed = true;
      if (udp) socket.close();
      else socket.destroy();
    },
    onClose(handler) {
      socket.once('close', handler);
    },
  };
}

// 设备代次与读取游标。gap 表示设备重启或缓存溢出，旧代次数据不能再并入
// 当前窗口的累计量。
export function createReader(field, { device }) {
  let boot = null;
  let after = 0;
  let generation = null;
  return {
    get boot() { return boot; },
    get after() { return after; },
    get generation() { return generation; },
    async hello() {
      const response = await field.request({ op: 'hello', id: `hello:${device}` });
      if (response.type !== 'hello') throw new Error('端口未回应 hello');
      boot = response.boot;
      return response;
    },
    async read({ boot: requested = boot } = {}) {
      const response = await field.request({ op: 'read', id: `read:${device}:${requested}:${after}`, boot: requested, after });
      if (response.type !== 'read') throw new Error('端口未回应 read');
      if (response.gap) {
        after = 0;
        generation = requested;
      }
      if (response.boot !== null && response.boot !== undefined) boot = response.boot;
      after = Math.max(after, ...response.observations.map((event) => event.seq ?? 0), 0);
      return response;
    },
  };
}
