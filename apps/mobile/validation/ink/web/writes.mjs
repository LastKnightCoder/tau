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

  async measureFixture({ header, entries }, interrupt) {
    const old = this.previous;
    this.previous = null;
    const offset = old?.entries.length ?? 0;
    const append =
      offset > 0 &&
      offset < entries.length &&
      old.header === header &&
      old.entries.every((entry, i) => entry === entries[i]);
    const base = append ? old.revision : this.incremental ? 0 : null;
    const data =
      (append ? "," + entries.slice(offset).join(",") : header + entries.join(",")) + "]}";
    const dispatched = performance.now();
    const info = JSON.parse(
      await this.record(
        interrupt ? "interrupt-measure" : "measure-fixture",
        data,
        base,
        this.fileBacked === true,
        this.preferClone === true
      )
    );
    if (this.incremental) this.previous = { header, entries, revision: info.revision };
    return { ...info, dispatched, append };
  }

  enqueue(destination, json, begin) {
    this.notify("writing");
    const encoded = performance.now();
    let sent;
    const interrupt = this.trial && this.interrupt && destination === "fixture";
    this.interrupt = false;
    const write = this.pending.then(() => {
      sent = performance.now();
      if (typeof json === "function") return json();
      if (typeof json !== "string") return this.measureFixture(json, interrupt);
      this.previous = null;
      return this.record(interrupt ? "interrupt-fixture" : destination, json);
    });
    // 后继写入以最后一次确认的页面为准，换页前必须排空并确认最后一份。
    const tail = write.then(
      info => {
        this.saved++;
        if (this.trial) {
          this.measurements.push({
            ...(info && { ...info, begin, sent, done: performance.now() }),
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
