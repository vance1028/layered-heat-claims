// 两个现场口的业务办理：受理、取回水、收讫和更正。
//
// 每个动作都带业务 id。回应丢失后用同一个 id 重发，端口会返回先前存下的
// received 收讫；设备重启后旧代次收讫不并入新周期。物理反馈由设备另行上报，
// 收讫本身不当作观测入账。

export class Phone {
  constructor({ intakes, model }) {
    this.intakes = intakes;
    this.model = model;
    this.outbox = new Map();
    this.receipts = new Map();
    this.applied = new Map();
  }

  intake(nameOrId) {
    const byId = Object.values(this.intakes).find((intake) => intake.device === nameOrId || intake.id === nameOrId);
    if (!byId) throw new RangeError(`没有现场口 ${nameOrId}`);
    return byId;
  }

  async accept(nameOrId, kind, body, { id = nextId(kind, body) } = {}) {
    const intake = this.intake(nameOrId);
    const response = await this.send(intake, { id, op: 'accept', kind, body });
    if (response?.type === 'received') {
      this.receipts.set(id, { ...response, kind, body, intake: intake.device });
      this.outbox.delete(id);
    }
    return response;
  }

  async send(intake, message) {
    try {
      return await intake.field.request(message);
    } catch (error) {
      this.outbox.set(message.id, { intake, message });
      throw error;
    }
  }

  // 回应丢失：用同一 id 重发。端口会返回保留的 received，不产生第二次动作。
  async resend(nameOrId, id) {
    const entry = this.outbox.get(id);
    if (!entry) throw new Error(`没有待重发的 ${id}`);
    const response = await entry.intake.field.request(entry.message);
    if (response?.type === 'received') {
      this.receipts.set(id, { ...response, kind: entry.message.kind, body: entry.message.body, intake: entry.intake.device });
      this.outbox.delete(id);
    }
    return response;
  }

  // 更正：同一个 id 只能更正已受理的业务，且只改设备端记录，不重写已交结算。
  async amend(nameOrId, id, body, { kind } = {}) {
    const receipt = this.receipts.get(id);
    if (!receipt) throw new RangeError(`没有已受理的 ${id}`);
    const intake = this.intake(nameOrId);
    const response = await intake.field.request({ id: `${id}:amend`, op: 'amend', target: id, kind: kind ?? receipt.kind, body });
    this.receipts.set(`${id}:amend`, { ...response, kind, body, intake: intake.device });
    return response;
  }

  // 物理观测只能来自设备读出或上报；同一代次同一序号只入账一次。
  take(observation) {
    const key = `${observation.device}:${observation.boot}:${observation.seq}:${observation.kind}`;
    if (this.applied.has(key)) return { duplicate: true, key };
    this.applied.set(key, observation);
    return ingest(this.model, observation);
  }

  // 用设备保留的收讫对账：只返回尚未入账的收讫，gap 标记旧代次不可并入。
  async reconcile(nameOrId, { applied = new Set() } = {}) {
    const intake = this.intake(nameOrId);
    const read = await intake.field.request({ op: 'read', id: `reconcile:${intake.device}`, boot: intake.boot });
    const fresh = [];
    for (const receipt of read.receipts ?? []) {
      if (applied.has(receipt.id)) continue;
      applied.add(receipt.id);
      fresh.push(receipt);
    }
    return { gap: Boolean(read.gap), receipts: fresh };
  }
}

function nextId(kind, body) {
  const base = body?.job ?? body?.end ?? body?.layer ?? body?.requestedLayer ?? 'action';
  return `${kind}:${base}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
}
