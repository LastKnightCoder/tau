import {
  replicationTable,
  sqlValue,
  type ReplicaCodecs,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { PendingCaptureTarget } from "./capture";
import { captureRowBytes } from "./changeset";
import type { CapturedRow } from "./driver";
import { localKey } from "./physical";

interface Page {
  rows: CapturedRow[];
  creates: Map<string, { row: CapturedRow; size: number }>;
  grouped?: boolean;
  bytes: number;
}

// 合并前先确定整笔事务的本机范围。先生成强引用目标，循环引用和手动恢复必须与对应目标同包。
export function publishCapturePages(
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  changes: readonly CapturedRow[],
  publish: (rows: readonly CapturedRow[], pending: ReadonlyMap<string, Page>) => void
) {
  const pending = new Map<string, Page>();
  const pages = new Set<Page>();
  const restoring = new Set<Page>();
  let page: Page | undefined;
  for (const row of changes) {
    const table = replicationTable(profile, row.table);
    const size = captureRowBytes(row);
    if (!page || page.bytes + size > 3 * 1024 * 1024 || page.rows.length >= 1024) {
      page = { rows: [], creates: new Map(), bytes: 0 };
      pages.add(page);
    }
    page.rows.push(row);
    page.bytes += size;
    if (table.fields.some(field => field.codec && codecs[field.codec]?.restoresSql))
      restoring.add(page);
    if (row.operation !== "insert") continue;
    const address = localKey(
      table.name,
      table.primaryKey.map(column => {
        const value = row.newValues[table.columns.findIndex(item => item.name === column)];
        if (value === undefined) throw new Error("捕获主键缺失");
        return sqlValue(value);
      })
    );
    if (pending.has(address)) throw new Error("REPLICA_CAPTURE_CONFLICT: 重复的新增地址");
    pending.set(address, page);
    page.creates.set(address, { row, size });
  }
  const stack: Page[] = [];
  // 只调出被引用的新增行，避免两页中的无关成员被一并卷入依赖环。
  const isolate = (page: Page, address: string) => {
    if (page.rows.length === 1 || page.grouped || restoring.has(page)) return page;
    const entry = page.creates.get(address);
    if (!entry) throw new Error("REPLICA_CAPTURE_CONFLICT");
    const single: Page = {
      rows: [entry.row],
      creates: new Map([[address, entry]]),
      bytes: entry.size,
    };
    page.rows = page.rows.filter(row => row !== entry.row);
    page.creates.delete(address);
    page.bytes -= entry.size;
    pages.add(single);
    pending.set(address, single);
    return single;
  };
  const merge = (target: Page, member: Page) => {
    if (!pages.delete(member) || target === member) throw new Error("REPLICA_CAPTURE_CONFLICT");
    target.grouped = true;
    target.bytes += member.bytes;
    if (target.bytes > 12 * 1024 * 1024 || target.rows.length + member.rows.length > 100000)
      throw new Error("REPLICA_CAPACITY: 同一事务的循环引用超过单包预算，原件保留");
    for (const row of member.rows) target.rows.push(row);
    for (const [key, entry] of member.creates) {
      pending.set(key, target);
      target.creates.set(key, entry);
    }
  };
  for (const first of [...restoring, ...pages]) {
    if (!pages.has(first)) continue;
    stack.push(first);
    while (stack.length) {
      const head = stack[stack.length - 1];
      try {
        publish(head.rows, pending);
      } catch (error) {
        if (!(error instanceof PendingCaptureTarget)) throw error;
        const owner = pending.get(error.address);
        if (!owner || owner === head) throw error;
        const target = isolate(owner, error.address);
        const cycle = stack.indexOf(target);
        if (cycle >= 0) {
          for (const member of stack.splice(cycle + 1)) merge(target, member);
        } else if (error.restore) merge(head, target);
        else stack.push(target);
        continue;
      }
      for (const key of head.creates.keys()) pending.delete(key);
      pages.delete(head);
      stack.pop();
    }
  }
}
