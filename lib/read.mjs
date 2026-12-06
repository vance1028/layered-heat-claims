// 读取现场：连接公布端口，按代次读回并写入本地台账。

import { connectField, createReader } from './field.mjs';
import { playbook, summarize } from './playbook.mjs';

export async function readField(bench, { devices = ['sensor', 'old', 'counter'] } = {}) {
  const findings = {};
  for (const id of devices) {
    const address = bench.addresses?.devices?.[id] ?? bench.devices?.[id];
    if (!address) throw new RangeError(`台架没有公布 ${id}`);
    const field = await connectField(address);
    try {
      const reader = createReader(field, { device: id });
      const hello = await reader.hello();
      const read = await reader.read({ boot: hello.boot });
      findings[id] = {
        boot: hello.boot,
        gap: read.gap,
        observations: read.observations.length,
        receipts: read.receipts.length,
        after: reader.after,
      };
    } finally {
      field.close();
    }
  }
  return {
    findings,
    summary: summarize({ observations: [] }),
  };
}

export async function followSession(bench, { device = 'sensor' } = {}) {
  const address = bench.addresses?.devices?.[device] ?? bench.devices?.[device];
  if (!address) throw new RangeError(`台架没有公布 ${device}`);
  const field = await connectField(address);
  try {
    const reader = createReader(field, { device });
    const hello = await reader.hello();
    let read = await reader.read({ boot: hello.boot });
    const events = [...read.observations];
    const gaps = read.gap ? [{ at: reader.after, reason: '旧代次或缓存缺口' }] : [];
    return {
      device,
      boot: hello.boot,
      observations: events,
      gaps,
      summary: summarize({ observations: events, boot: hello.boot }),
    };
  } finally {
    field.close();
  }
}

export function playbookFor(state) {
  return playbook(state);
}
