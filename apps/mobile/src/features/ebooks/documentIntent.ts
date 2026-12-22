/** 所有文档切换都先登记意图，再等待上一次摘录落盘。 */
export class DocumentIntent {
  private sequence = 0;
  private pending?: Promise<boolean>;
  begin() {
    const version = ++this.sequence;
    return () => this.sequence === version;
  }
  cancel() {
    ++this.sequence;
  }
  reserve() {
    if (this.pending) return;
    let resolve!: (ok: boolean) => void;
    const pending = new Promise<boolean>(done => {
      resolve = done;
    });
    this.pending = pending;
    return (ok: boolean) => {
      if (this.pending !== pending) return false;
      this.pending = undefined;
      resolve(ok);
      return true;
    };
  }
  async switch(current: () => boolean, flush: () => Promise<boolean>, activate: () => void) {
    if (this.pending && !(await this.pending)) return false;
    if (!current()) return false;
    if (!(await flush().catch(() => false))) return false;
    if (!current() || this.pending) return false;
    activate();
    return true;
  }
}
