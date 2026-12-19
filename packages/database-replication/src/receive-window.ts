export const peerIntakeLimit = 8;
export const smallPeerIntakeLimit = 32;
export const smallPeerBytes = 64 * 1024;
export const intakeLimit = 16;
export const intakeBytes = 1024 * 1024;
export const frameLimit = 16 * 1024 * 1024;

type Result = { frame: Uint8Array } | { error: unknown };

// 慢请求只阻塞有序交付。未返回的对象按最大体积预留，交付中的对象仍占预算。
export async function* receiveWindow<T>(
  records: readonly T[],
  fetchFrame: (record: T) => Promise<Uint8Array>,
  check: () => void,
  batch: boolean,
  outstandingRead = false
) {
  const pending = new Map<number, Promise<Result>>();
  // 上一批还未结束的只读请求仍占一个最大帧预算。
  const base = outstandingRead ? 3 : 4;
  const backlog = batch && !outstandingRead && records.length >= 2 * intakeLimit;
  let capacity = base;
  let smallReads = 0;
  let next = 0,
    active = 0,
    reserved = 0,
    stopped = false;
  const fill = () => {
    while (
      !stopped &&
      next < records.length &&
      active < capacity &&
      pending.size < 2 * intakeLimit &&
      reserved + frameLimit <= capacity * frameLimit + intakeBytes
    ) {
      const index = next++;
      const record = records[index];
      if (record === undefined) throw new Error("复制接收窗口缺失对象");
      active++;
      reserved += frameLimit;
      const started = Date.now();
      const request = Promise.resolve()
        .then(() => {
          check();
          return fetchFrame(record);
        })
        .then(frame => {
          reserved += frame.byteLength - frameLimit;
          // 大包或慢响应后，先回到常规并发再重新采样。在途请求仍按最大帧预留。
          if (backlog) {
            if (frame.byteLength > 64 * 1024 || Date.now() - started >= 2000) {
              smallReads = 0;
              capacity = base;
            } else if (active <= capacity) {
              smallReads++;
              if (smallReads === 4) capacity = 8;
              if (smallReads === 12) capacity = 12;
            }
          }
          return { frame };
        })
        .catch((error: unknown) => {
          stopped = true;
          return { error };
        })
        .finally(() => {
          active--;
          fill();
        });
      pending.set(index, request);
    }
  };
  try {
    fill();
    let index = 0;
    while (index < records.length) {
      check();
      const start = index;
      const ready: { record: T; frame: Uint8Array }[] = [];
      let bytes = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timeout: Promise<undefined> | undefined;
      try {
        while (index < records.length && ready.length < intakeLimit) {
          const task = pending.get(index);
          if (!task) break;
          const result = timeout ? await Promise.race([task, timeout]) : await task;
          if (!result) break;
          if ("error" in result) {
            if (ready.length) break;
            throw result.error;
          }
          if (ready.length && bytes + result.frame.byteLength > intakeBytes) break;
          bytes += result.frame.byteLength;
          const record = records[index++];
          if (record === undefined) throw new Error("复制接收窗口缺失对象");
          ready.push({ record, frame: result.frame });
          if (!batch || bytes >= intakeBytes) break;
          timeout ??= new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), 150);
          });
        }
      } finally {
        clearTimeout(timer);
      }
      check();
      if (!ready.length) throw new Error("复制接收窗口缺失对象");
      yield ready;
      for (let i = start; i < index; i++) pending.delete(i);
      reserved -= bytes;
      fill();
    }
  } finally {
    stopped = true;
    await Promise.allSettled(pending.values());
  }
}
