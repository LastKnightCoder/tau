export class WriteQueue {
  constructor(record, trial, notify) {
    this.record = record;
    this.notify = notify;
    this.trial = trial;
    this.pending = Promise.resolve();
    this.failed = false;
    this.failures = 0;
    this.saved = 0;
    this.measurements = [];
  }

  enqueue(destination, json, begin) {
    this.notify("writing");
    const encoded = performance.now();
    let sent;
    const interrupt = this.trial && this.interrupt && destination === "fixture";
    this.interrupt = false;
    const write = this.pending.then(() => {
      sent = performance.now();
      return this.record(interrupt ? "interrupt-fixture" : destination, json);
    });
    // 同一页的后继写入包含整个新状态；换页前必须排空并确认最后一份。
    const tail = write.then(
      () => {
        this.saved++;
        if (this.trial) {
          this.measurements.push({
            encodeMs: encoded - begin,
            queueMs: sent - encoded,
            writeMs: performance.now() - sent,
          });
          if (this.measurements.length > 120) this.measurements.shift();
        }
        if (this.pending === tail) {
          this.failed = false;
          this.notify("saved");
        }
      },
      error => {
        this.failures++;
        if (this.pending === tail) {
          this.failed = true;
          this.notify("error", error);
        }
      }
    );
    this.pending = tail;
    return write;
  }

  async flush() {
    do {
      const tail = this.pending;
      await tail;
      if (tail === this.pending) break;
    } while (true);
    if (this.failed) throw Error("有未保存的笔迹，请先重试");
  }
}
