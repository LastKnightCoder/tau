import {
  readOperation,
  type PdfInkEdit,
  type PdfInkOperation,
  type PdfInkPage,
  type PdfInkSource,
  type PdfInkStorage,
} from "./contract";
import { PdfInkDrafts } from "./drafts";
import { newId, opposite, project, undoStep, type HistoryStep } from "./edits";

type Listener = () => void;
type Issue = "source" | "read" | "save" | "conflict";
interface State {
  ready: boolean;
  saving: boolean;
  pending: boolean;
  canUndo: boolean;
  canRedo: boolean;
  issue: Issue | null;
  rejected: boolean;
}
interface OpenPage {
  listeners: Set<Listener>;
  version: number;
  refreshingLocal?: number;
  base?: PdfInkPage;
  visible?: PdfInkPage;
}
interface Pending {
  packet: string;
  op: PdfInkOperation;
  staged?: Promise<boolean>;
  draft?: Promise<IDBValidKey | undefined>;
  waiting?: ReturnType<typeof setTimeout>;
  restoring?: boolean;
  blocked?: boolean;
  confirmed?: () => void;
  conflicted?: () => void;
}

function changedSource(error: unknown) {
  return /PDF_INK_SOURCE_CHANGED|PDF_INK_PAGE_INVALID|DATABASE_REPLACED|DATABASE_CONNECTION_CHANGED|EBOOK_ORIGINAL_CHANGED/.test(
    String(error)
  );
}

const empty: State = {
  ready: false,
  saving: false,
  pending: false,
  canUndo: false,
  canRedo: false,
  issue: null,
  rejected: false,
};

// 暂存事务本身失败时，仍将原始输入交还同一资料库的同一原件。
interface RetainedInput {
  sourceId: string | null;
  packet: string;
  saved: Set<Listener>;
}
const unstaged = new Map<string, Map<string, RetainedInput>>();

export class PdfInkSession {
  private readonly listeners = new Set<Listener>();
  private readonly pages = new Map<number, OpenPage>();
  private readonly past: HistoryStep[] = [];
  private readonly future: HistoryStep[] = [];
  private readonly queue: Pending[] = [];
  private retainedKey: string;
  private drafts?: PdfInkDrafts;
  private readonly cleaning = new Set<Promise<void>>();
  private recovering?: Promise<boolean>;
  private state: State = empty;
  private generation = 0;
  private loadSequence = 0;
  private saving?: Promise<boolean>;
  private stageTail = Promise.resolve(true);
  private readonly waiting = new Set<(error: Error) => void>();
  private draftTail = Promise.resolve();
  private readonly missingDrafts = new Set<Pending>();
  private timer?: ReturnType<typeof setTimeout>;
  private replaying = false;
  private dirty = false;
  private suspensions = 0;
  private readonly interrupts = new Set<Listener>();

  constructor(
    readonly source: PdfInkSource,
    private readonly storage: PdfInkStorage,
    private readonly scope: {
      library: string;
      generation: string;
      draftGeneration?: string | (() => Promise<string>);
    }
  ) {
    this.retainedKey = this.inputKey();
  }

  private inputKey(physical?: string) {
    const { library, generation } = this.scope;
    const { pdfId, createdAt, revision } = this.source;
    return JSON.stringify([library, generation, physical, pdfId, createdAt, revision]);
  }

  getSnapshot = () => this.state;

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(patch: Partial<State> = {}) {
    // 后续依赖操作也会报告写入失败，不能因此重新展示来源已变的笔迹。
    if (this.state.issue === "source" && patch.issue) patch.issue = "source";
    const enabled = !this.replaying && !this.queue.length;
    this.state = {
      ...this.state,
      pending: this.queue.length > 0,
      canUndo: enabled && this.past.length > 0,
      canRedo: enabled && this.future.length > 0,
      ...patch,
    };
    for (const listener of this.listeners) listener();
  }

  connect() {
    const generation = ++this.generation;
    const disconnect = this.storage.subscribe(change => {
      if (generation !== this.generation) return;
      if (change === "reset") this.reload();
      else if (typeof change === "number") void this.refreshLocal(change, generation);
      else if (change === "source" && !this.queue.length) {
        // 书目恢复时先重验原件和待存。旧检查迟到不能重新开放已经换件的书。
        if (!this.state.ready || this.state.issue === "source")
          this.recovering = this.recover(generation, true);
        else void this.refresh();
      } else this.invalidate();
    });
    // 保活期间可能错过整库替换或页内变更，重新开放输入前一并核对。
    if (generation > 1) this.publish({ ready: false });
    // 保活离页后若主库回执超时，重新进入时和冷开一样，从原操作号续存。
    this.recovering =
      generation > 1 && this.state.issue === "save"
        ? this.retry()
        : this.recover(generation, generation > 1);
    return () => {
      if (generation === this.generation) {
        ++this.generation;
        clearTimeout(this.timer);
        this.timer = undefined;
        for (const page of this.pages.values()) page.version++;
      }
      disconnect();
    };
  }

  reload() {
    this.publish({ ready: false, issue: null });
    this.recovering = this.recover(this.generation, true);
  }

  private async recover(generation: number, verifySource = false) {
    const sequence = ++this.loadSequence;
    const current = () => generation === this.generation && sequence === this.loadSequence;
    try {
      const { library, draftGeneration } = this.scope;
      if (draftGeneration !== undefined) {
        const identity =
          typeof draftGeneration === "string" ? draftGeneration : await draftGeneration();
        if (!current()) return false;
        const key = this.inputKey(identity);
        // 原位重新加入可能沿用连接和书号，旧代次的在途输入及历史不得迁入新库。
        if (this.drafts && key !== this.retainedKey) {
          if (this.queue.length) throw new Error("PDF_INK_SOURCE_CHANGED");
          this.past.length = 0;
          this.future.length = 0;
          for (const [index, page] of this.pages) {
            page.version++;
            page.base = undefined;
            this.show(index, page);
          }
        }
        this.drafts = new PdfInkDrafts(library, identity, this.source);
        this.retainedKey = key;
      }
      // 暂存成功后才移除设备草稿，按这个顺序读取不会跳过交接中的输入。
      const drafts = await this.drafts?.read(async () => {
        await this.storage.pending();
        if (!current()) throw new Error("PDF_INK_SOURCE_CHANGED");
      });
      if (!current()) return false;
      const pending = new Set(await this.storage.pending());
      if (!current()) return false;
      if (verifySource && (!(await this.refresh()) || !current())) return false;
      const waiting = new Map(this.queue.map(item => [item.op.id, item]));
      const add = (packet: string, staged: boolean, sequence?: number) => {
        const op = readOperation(packet, this.source);
        let input = waiting.get(op.id);
        if (input && input.packet !== packet) throw new Error("PDF_INK_OPERATION_MISMATCH");
        if (!input) {
          input = {
            packet,
            op,
            blocked: !!op.requires,
            restoring: staged || sequence !== undefined,
          };
          this.queue.push(input);
          waiting.set(op.id, input);
        }
        if (staged) input.staged = Promise.resolve(true);
        if (sequence !== undefined) input.draft = Promise.resolve(sequence);
        // 主库已收到的操作不再补草稿。暂存仍在途而未获回执时须保留原草稿。
        if (pending.has(packet)) this.removeDraft(input);
      };
      for (const packet of pending) add(packet, true);
      for (const { packet, sequence } of drafts ?? []) add(packet, false, sequence);
      for (const input of unstaged.get(this.retainedKey)?.values() ?? []) {
        if (this.drafts && input.sourceId === null && this.source.sourceId)
          input.sourceId = this.source.sourceId;
        if (input.sourceId === this.source.sourceId) add(input.packet, false);
      }
      if ((this.state.issue === "source" && !verifySource) || this.state.issue === "read")
        return false;
      // 重试时已预览的后笔也必须先排好暂存顺序，不能让新擦除越过它。
      for (const input of this.queue) void this.stage(input);
      const resolving = this.queue.some(input => input.blocked || input.restoring);
      this.publish({
        ready: !resolving,
        issue: verifySource && this.state.issue === "source" ? null : this.state.issue,
      });
      for (const [index, page] of this.pages) {
        if (!page.base || this.queue.length) this.show(index, page);
      }
      const saved = await this.drain();
      if (resolving && current() && saved) {
        if (!(await this.refresh()) || !current()) return false;
        this.publish({ ready: true });
      }
      return saved;
    } catch (error) {
      if (current())
        this.publish({ ready: false, issue: changedSource(error) ? "source" : "read" });
      return false;
    }
  }

  page = (index: number) => this.pages.get(index)?.visible;

  watchPage(index: number, listener: Listener) {
    let page = this.pages.get(index);
    if (!page) {
      page = { listeners: new Set(), version: 0 };
      this.pages.set(index, page);
      void this.load(index, page);
    }
    page.listeners.add(listener);
    return () => {
      page.listeners.delete(listener);
      if (!page.listeners.size) this.pages.delete(index);
    };
  }

  private show(index: number, page: OpenPage) {
    let visible = page.base;
    if (visible) {
      for (const { op, blocked, restoring } of this.queue) {
        if (!restoring && !blocked && op.pageIndex === index) visible = project(visible, op.edit);
      }
    }
    page.visible = visible;
    for (const notify of page.listeners) notify();
  }

  private async load(index: number, page: OpenPage) {
    const version = ++page.version;
    const current = () => this.pages.get(index) === page && page.version === version;
    try {
      const base = await this.storage.read(index);
      // 已翻走或被更新通知取代的读取不阻塞本机有序队列的恢复。
      if (!current()) return true;
      if (base.pageIndex !== index) throw new Error("PDF_INK_PAGE_INVALID");
      page.base = base;
      this.show(index, page);
      return true;
    } catch (error) {
      if (!current()) return true;
      page.base = undefined;
      this.show(index, page);
      this.publish({ issue: changedSource(error) ? "source" : "read" });
      return false;
    }
  }

  // 本机另一窗口可在抬笔后立刻接着擦。同页只保留一次在途读取，期间的变化合并到下一次。
  private async refreshLocal(index: number, generation: number) {
    const page = this.pages.get(index);
    if (!page) return;
    if (page.refreshingLocal === generation) {
      page.version++;
      return;
    }
    page.refreshingLocal = generation;
    try {
      while (generation === this.generation && this.pages.get(index) === page) {
        const read = this.load(index, page);
        const version = page.version;
        await read;
        if (page.version === version) break;
      }
    } finally {
      if (page.refreshingLocal === generation) page.refreshingLocal = undefined;
    }
  }

  private invalidate() {
    this.dirty = true;
    for (const page of this.pages.values()) page.version++;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.queue.length || this.state.issue) void this.refresh();
    }, 100);
  }

  private async refresh() {
    this.dirty = false;
    return (
      await Promise.all([...this.pages].map(([index, page]) => this.load(index, page)))
    ).every(Boolean);
  }

  private releaseRetained(id: string) {
    const retained = unstaged.get(this.retainedKey);
    const input = retained?.get(id);
    if (!input || !retained || input.sourceId !== this.source.sourceId) return;
    retained.delete(id);
    if (!retained.size) unstaged.delete(this.retainedKey);
    for (const saved of input.saved) saved();
  }

  private writeDraft(input: Pending) {
    const drafts = this.drafts;
    if (!drafts || (input.draft && !this.missingDrafts.has(input))) return;
    const write = (item: Pending) =>
      drafts.add(item.packet).then(
        key => {
          clearTimeout(item.waiting);
          this.missingDrafts.delete(item);
          return key;
        },
        () => undefined
      );
    // 后笔可能依赖前笔的预览。草稿事务中止后，先补缺口，再允许后笔入库。
    const attempt = this.draftTail.then(async () => {
      if (input.draft !== attempt) return;
      for (const earlier of this.missingDrafts) {
        if (earlier === input) break;
        earlier.draft = write(earlier);
        if ((await earlier.draft) === undefined && this.missingDrafts.has(earlier)) return;
      }
      return write(input);
    });
    input.draft = attempt;
    this.draftTail = attempt.then(key => {
      if (key === undefined && input.draft === attempt) this.missingDrafts.add(input);
    });
  }

  private removeDraft(input: Pending) {
    this.missingDrafts.delete(input);
    const drafts = this.drafts;
    if (!input.draft || !drafts) return;
    // 清理被强制退出打断时，下一次打开仍可用相同操作号核对回执。
    const cleanup = input.draft
      .then(sequence => {
        if (sequence !== undefined) return drafts.remove(sequence);
      })
      .catch(() => undefined)
      .finally(() => this.cleaning.delete(cleanup));
    this.cleaning.add(cleanup);
    input.draft = undefined;
  }

  // 结束本轮等待不取消已送达的事务，重试仍以原操作号核对真实结果。
  private receipt<T>(request: Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      this.waiting.add(reject);
      void request.then(resolve, reject).finally(() => this.waiting.delete(reject));
    });
  }

  private stopWaiting() {
    for (const reject of this.waiting) reject(new Error("PDF_INK_PENDING"));
    this.waiting.clear();
  }

  private stage(input: Pending) {
    if (input.staged) return input.staged;
    this.writeDraft(input);
    const stage = this.stageTail.then(async ordered => {
      try {
        if (!ordered) throw new Error("PDF_INK_PENDING");
        await this.receipt(this.storage.stage(input.packet));
        this.drafts?.release(input.op.id);
        this.removeDraft(input);
        this.releaseRetained(input.op.id);
        return true;
      } catch (error) {
        let retained = unstaged.get(this.retainedKey);
        if (!retained) unstaged.set(this.retainedKey, (retained = new Map()));
        if (!retained.has(input.op.id))
          retained.set(input.op.id, {
            sourceId: this.source.sourceId,
            packet: input.packet,
            saved: new Set(),
          });
        input.staged = undefined;
        this.publish({ issue: changedSource(error) ? "source" : "save" });
        return false;
      }
    });
    this.stageTail = stage;
    input.staged = stage;
    // 设备草稿和主库任一确认即可继续。两路都悬挂时，先停写并给出重试入口。
    if (input.draft) {
      const limit = setTimeout(() => {
        if (input.staged === stage) this.stopWaiting();
      }, 5_000);
      input.waiting = limit;
      void stage.then(() => clearTimeout(limit));
      void input.draft.then(key => {
        if (key !== undefined) clearTimeout(limit);
      });
    }
    return stage;
  }

  private async process() {
    this.publish({ saving: true });
    try {
      while (this.queue.length) {
        const input = this.queue[0];
        if (!(await this.stage(input))) return false;
        const result = await this.receipt(this.storage.commit(input.packet, input.op.pageIndex));
        this.queue.shift();
        this.drafts?.release(input.op.id);
        this.releaseRetained(input.op.id);
        const { pageIndex, edit } = input.op;
        const page = this.pages.get(pageIndex);
        if (result === "conflict") {
          input.blocked = true;
          input.conflicted?.();
          const rejected = new Set([input.op.id]);
          for (const pending of this.queue) {
            if (pending.op.requires?.some(id => rejected.has(id))) {
              pending.blocked = true;
              rejected.add(pending.op.id);
            }
          }
          if (page) {
            this.show(pageIndex, page);
            await this.load(pageIndex, page);
          }
          this.publish({ issue: "conflict" });
        } else {
          input.confirmed?.();
          // 草稿可能已有回执且已被异地改动，只重读当前结果。
          if (input.restoring) this.dirty = true;
          else if (page?.base) {
            page.version++;
            page.base = project(page.base, edit);
            this.show(pageIndex, page);
          } else if (page) {
            // 恢复的原笔可能先于第一次页面读取确认。
            void this.load(pageIndex, page);
          }
        }
      }
      if (this.dirty) this.invalidate();
      return this.state.issue === null;
    } catch (error) {
      this.publish({ issue: changedSource(error) ? "source" : "save" });
      return false;
    } finally {
      this.publish({ saving: false });
    }
  }

  private drain(): Promise<boolean> {
    if (!this.saving && this.queue.length) {
      this.saving = Promise.resolve()
        .then(() => this.process())
        .finally(() => {
          this.saving = undefined;
          if (this.queue.length && !this.state.issue) void this.drain();
        });
    }
    return this.saving ?? Promise.resolve(!this.state.issue);
  }

  private enqueue(
    pageIndex: number,
    edit: PdfInkEdit,
    confirmed: () => void,
    conflicted?: () => void,
    dependencies?: Pending[]
  ) {
    if (this.drafts?.deleting) return false;
    const requires = dependencies?.map(input => input.op.id);
    const op: PdfInkOperation = { id: newId(), pageIndex, edit, requires };
    const packet = JSON.stringify(op);
    try {
      // 永久不可解码的操作不能进入待存，否则重试和离开都会被它挡住。
      readOperation(packet, this.source);
    } catch {
      this.publish({ rejected: true });
      return false;
    }
    if (this.state.rejected) this.publish({ rejected: false });
    const input: Pending = {
      op,
      packet,
      confirmed,
      conflicted,
      blocked: dependencies?.some(item => item.blocked),
    };
    this.drafts?.hold(op.id);
    this.queue.push(input);
    this.publish();
    const page = this.pages.get(pageIndex);
    if (page) this.show(pageIndex, page);
    void this.stage(input);
    void this.drain();
    return true;
  }

  submit(pageIndex: number, edit: PdfInkEdit) {
    return this.capture(pageIndex)?.(edit) ?? false;
  }

  startContact() {
    const id = Symbol();
    const drafts = this.drafts;
    drafts?.hold(id);
    return () => drafts?.release(id);
  }

  capture(pageIndex: number) {
    if (this.drafts?.deleting || this.suspensions || !this.state.ready || this.state.issue) return;
    const page = this.page(pageIndex);
    if (!page) return;
    // 若在预览位置上继续擦除，前一手势被拒后不能把切口落到旧位置。
    const pendingMoves = new Map<string, Pending>();
    for (const input of this.queue) {
      const { op, blocked } = input;
      if (blocked || op.pageIndex !== pageIndex) continue;
      const { edit } = op;
      if (edit.kind !== "move" && edit.kind !== "transform") continue;
      // 抬笔前可能已经收到拒绝回执并重试，保留起笔时的结果引用。
      for (const move of edit.kind === "move" ? edit.moves : edit.transforms)
        pendingMoves.set(move.strokeId, input);
    }
    // 原生抬笔可能迟于离页，只能向起笔时的书籍和页面提交。
    return (edit: PdfInkEdit) => this.submitCaptured(page, edit, pendingMoves);
  }

  private submitCaptured(
    page: PdfInkPage,
    edit: PdfInkEdit,
    pendingMoves: ReadonlyMap<string, Pending>
  ) {
    const { pageIndex } = page;
    let step: HistoryStep | undefined;
    try {
      step = undoStep(page, edit);
    } catch {
      // 逆操作需要先解出变换身份，损坏的输入不能进入待存队列。
      this.publish({ rejected: true });
      return false;
    }
    if (!step) {
      this.publish({ issue: "conflict" });
      this.invalidate();
      return false;
    }
    const requires = new Set<Pending>();
    if (
      pendingMoves.size &&
      (edit.kind === "move" || edit.kind === "transform" || edit.kind === "erase")
    ) {
      const targets =
        edit.kind === "erase"
          ? edit.erasures
          : edit.kind === "transform"
            ? edit.transforms
            : edit.moves;
      for (const { strokeId } of targets) {
        const dependency = pendingMoves.get(strokeId);
        if (dependency) requires.add(dependency);
      }
    }
    return this.enqueue(
      pageIndex,
      edit,
      () => {
        this.past.push(step);
        this.future.length = 0;
      },
      undefined,
      requires.size ? [...requires] : undefined
    );
  }

  registerInputFlush(interrupt: Listener) {
    this.interrupts.add(interrupt);
    return () => this.interrupts.delete(interrupt);
  }

  suspend() {
    this.suspensions++;
    for (const interrupt of this.interrupts) interrupt();
    return () => {
      this.suspensions--;
    };
  }

  /** 退出只需等任一耐久回执。被阻塞的宿主命令不应挡住已落盘的设备草稿。 */
  async preserve(retry = false) {
    for (const interrupt of this.interrupts) interrupt();
    const durable = this.queue.map(input => {
      const receipts = [];
      if (input.staged) receipts.push(input.staged.then(ok => (ok ? true : Promise.reject())));
      if (input.draft) {
        // 后笔可能在离页等待期间补好前笔。等本批草稿排完后，取补存后的回执。
        receipts.push(
          this.draftTail.then(async () => {
            if ((await input.draft) !== undefined || (await input.staged)) return true;
            throw new Error("PDF_INK_PENDING");
          })
        );
      }
      return Promise.any(receipts);
    });
    try {
      await Promise.all(durable);
      return true;
    } catch {
      if (retry && this.state.issue === "save") return this.retry();
      return !this.queue.length;
    }
  }

  /** 收起白板阅读器不一定离开页面，最后一份内存输入须保留退出保护直至同库接管。 */
  async retire() {
    if (await this.preserve()) return;
    await this.stageTail;
    await Promise.all(
      this.queue.map(({ op }) => {
        const input = unstaged.get(this.retainedKey)?.get(op.id);
        if (input) return new Promise<void>(resolve => input.saved.add(resolve));
      })
    );
  }

  // 普通离页和关窗的保全条件一致，切库与导出仍需完整的主库确认。
  async leave() {
    const resume = this.suspend();
    try {
      const durable = await this.preserve();
      if (durable && this.queue.length) void this.finishSaving();
      return durable;
    } finally {
      resume();
    }
  }

  flush = () => {
    for (const interrupt of this.interrupts) interrupt();
    return this.finishSaving();
  };

  private async finishSaving() {
    const first = this.queue[0];
    const settle = async () => {
      await this.recovering;
      while (this.saving) await this.saving;
      await Promise.all(this.cleaning);
      return !this.queue.length;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<false>(resolve => {
      timer = setTimeout(() => {
        if (first && first === this.queue[0]) this.stopWaiting();
        resolve(false);
      }, 10_000);
    });
    try {
      return await Promise.race([settle(), stalled]);
    } finally {
      clearTimeout(timer);
    }
  }

  retry = async (): Promise<boolean> => {
    const generation = this.generation;
    if (this.state.issue === "save") this.stopWaiting();
    if (this.saving) await this.saving;
    await this.stageTail;
    if (generation !== this.generation) return false;
    this.stageTail = Promise.resolve(true);
    this.publish({ ready: false, issue: null });
    if (!(await this.refresh()) || generation !== this.generation) return false;
    if (!(await this.recover(generation))) return false;
    return this.refresh();
  };

  undo = () => this.replay(this.past, this.future);
  redo = () => this.replay(this.future, this.past);

  private async replay(from: HistoryStep[], to: HistoryStep[]) {
    if (
      this.drafts?.deleting ||
      this.suspensions ||
      this.replaying ||
      this.queue.length ||
      !this.state.ready ||
      this.state.issue
    )
      return false;
    // 快捷键与笔盒都只操作已确认的历史，等待回执时新笔仍可接着入队。
    const step = from.at(-1);
    if (!step) return false;
    this.replaying = true;
    try {
      const accepted = this.enqueue(
        step.pageIndex,
        step.edit,
        () => {
          from.pop();
          to.push(opposite(step));
        },
        () => {
          // 仅在宿主确认版本冲突后退役失效的逆操作，写入失败仍保留原顺序。
          if (from.at(-1) === step) from.pop();
        }
      );
      return accepted && (await this.drain());
    } finally {
      this.replaying = false;
      this.publish();
    }
  }
}
