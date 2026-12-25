import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { definePlugin, type PluginContext, type PluginInstance } from "../index";
import {
  createMemoryStorage,
  PluginHost,
  type PluginStorageValuesAdapter,
  type PluginRestartReasons,
} from "../host";

const id = "example.lifecycle";
function deferred() {
  let resolve!: () => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function setup(
  create: () => PluginInstance,
  restartRequired: PluginRestartReasons = new Map(),
  storageValues?: PluginStorageValuesAdapter
) {
  const host = new PluginHost({
    workspaceId: "A",
    storage: createMemoryStorage(),
    restartRequired,
    storageValues,
  });
  const plugin = definePlugin({ id, name: "生命周期样本", version: "1.0.0", create });
  host.registerTrusted(plugin);
  return { host, plugin, restartRequired };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("生命周期期限与异常恢复", () => {
  // Windows 启动时，Pi 扩展等待本地包就耗尽了原本留给 activate 的时间。
  it("等待定义超过激活期限后，插件仍有独立的执行时间", async () => {
    const host = new PluginHost({ workspaceId: "A", storage: createMemoryStorage() });
    const loading = deferred();
    const activating = deferred();
    const plugin = definePlugin({
      id,
      name: "延迟加载",
      version: "1.0.0",
      create: () => ({
        async activate(ctx) {
          await activating.promise;
          ctx.commands.register({ id: "run", title: "执行", run: () => 1 });
        },
      }),
    });
    host.registerDeferred(plugin, async () => {
      await loading.promise;
      return plugin;
    });
    const enabling = host.enable(id);
    await vi.advanceTimersByTimeAsync(12_000);
    loading.resolve();
    await vi.advanceTimersByTimeAsync(9_000);
    activating.resolve();
    await enabling;
    expect(await host.executeCommand(id + ":run")).toBe(1);
    await host.dispose();
  });

  // 播客首次导入历史音频时，单页提交超过了普通激活的期限。
  it("宿主持续准备资源时等待整页提交，提交前不开放命令", async () => {
    const gate = deferred();
    let prepared: ((count: number) => void) | undefined;
    let saved = false;
    const { host } = setup(
      () => ({
        activate(ctx) {
          ctx.commands.register({ id: "run", title: "执行", run: () => 1 });
          ctx.records.registerCollection({
            name: "clips",
            storage: { version: 1, migrate: () => ({ value: {} }) },
          });
        },
      }),
      new Map(),
      {
        pending: async () =>
          saved ? [] : ["a", "b"].map(id => ({ id, raw: "{}", revision: id, version: 0 })),
        async commit(_ctx, _scope, _declaration, _updates, progress) {
          prepared = progress;
          await gate.promise;
          saved = true;
        },
      }
    );
    const enabling = host.enable(id);
    await vi.advanceTimersByTimeAsync(90_000);
    prepared?.(0);
    await vi.advanceTimersByTimeAsync(90_000);
    prepared?.(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(host.listPlugins()[0]).toMatchObject({
      state: "activating",
      migration: { prepared: 1, total: 2, committed: 0 },
    });
    expect(host.listCommands()).toEqual([]);
    gate.resolve();
    await enabling;
    expect(await host.executeCommand(id + ":run")).toBe(1);
    expect(host.listPlugins()[0]?.migration).toBeUndefined();
    await host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("并发迁移只暂停一次计时，最后一页提交后继续消耗激活剩余时间", async () => {
    const gates = new Map([
      ["a", deferred()],
      ["b", deferred()],
    ]);
    const { host } = setup(
      () => ({
        async activate(ctx) {
          await new Promise(resolve => setTimeout(resolve, 6_000));
          for (const name of gates.keys())
            ctx.records.registerCollection({
              name,
              storage: { version: 1, migrate: () => ({ value: {} }) },
            });
          await new Promise(() => undefined);
        },
      }),
      new Map(),
      {
        pending: async (_ctx, scope) =>
          gates.has(scope.name) ? [{ id: "1", raw: "{}", revision: "r", version: 0 }] : [],
        async commit(_ctx, scope) {
          await gates.get(scope.name)?.promise;
          gates.delete(scope.name);
        },
      }
    );
    const failure = expect(host.enable(id)).rejects.toThrow("激活超时");
    await vi.advanceTimersByTimeAsync(26_000);
    gates.get("a")?.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    gates.get("b")?.resolve();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(host.getState(id)).toBe("activating");
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(host.listPlugins()[0]?.failure).toBe("activation-timeout");
    await host.dispose();
  });

  it.each(["停用", "停滞"])(
    "迁移%s后有界结束，未确认的迟到提交不能继续迁移或恢复实例",
    async mode => {
      const gate = deferred();
      const { host, plugin } = setup(
        () => ({
          activate(ctx) {
            ctx.records.registerCollection({
              name: "clips",
              storage: { version: 1, migrate: () => ({ value: {} }) },
            });
          },
        }),
        new Map(),
        {
          pending: async () => [{ id: "1", raw: "{}", revision: "r", version: 0 }],
          commit: () => gate.promise,
        }
      );
      const failure = expect(host.enable(id)).rejects.toThrow("迁移");
      await vi.advanceTimersByTimeAsync(20_000);
      const disabling = mode === "停用" ? host.disable(id) : undefined;
      await vi.advanceTimersByTimeAsync(mode === "停用" ? 5_000 : 120_000);
      await failure;
      await disabling;
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await host.unregister(id);
      host.registerTrusted(plugin);
      expect(host.listPlugins()[0]).toMatchObject({
        state: "restart-required",
        failure: "migration-unconfirmed",
      });
      await host.dispose();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("激活挂起到期退出，清除贡献；迟到激活不能复活，重新登记仍要求重启", async () => {
    const gate = deferred();
    const cleaned = vi.fn();
    let context!: PluginContext;
    const { host, plugin } = setup(() => ({
      activate(ctx) {
        context = ctx;
        ctx.commands.register({ id: "run", title: "执行", run: () => null });
        ctx.register({ dispose: cleaned });
        return gate.promise;
      },
    }));
    const enabling = expect(host.enable(id)).rejects.toThrow("激活超时");
    await vi.advanceTimersByTimeAsync(10_000);
    await enabling;
    expect(host.getState(id)).toBe("restart-required");
    expect(context.signal.aborted).toBe(true);
    expect(cleaned).toHaveBeenCalledOnce();
    expect(host.listCommands()).toEqual([]);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.getState(id)).toBe("restart-required");
    expect(() =>
      context.commands.register({ id: "late", title: "迟到", run: () => null })
    ).toThrow();
    await expect(context.storage.set("late", 1)).rejects.toThrow();
    await host.unregister(id);
    host.registerTrusted(plugin);
    await expect(host.enable(id)).rejects.toThrow("重启应用");
    expect(host.getState(id)).toBe("restart-required");
    await host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停用缩短未决激活等待，排队的再次启用被隔离；迟到拒绝被接收", async () => {
    const gate = deferred();
    const create = vi.fn(() => ({ activate: () => gate.promise }));
    const { host } = setup(create);
    const enabling = expect(host.enable(id)).rejects.toThrow("激活超时");
    await vi.advanceTimersByTimeAsync(1_000);
    const stopping = host.disable(id);
    const retry = expect(host.enable(id)).rejects.toThrow("重启应用");
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([enabling, stopping, retry]);
    expect(create).toHaveBeenCalledOnce();
    expect(host.getState(id)).toBe("restart-required");
    gate.reject(new Error("迟到拒绝"));
    await vi.advanceTimersByTimeAsync(0);
    await host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("停用与全部资源共享清理期限，超时后仍调用剩余资源", async () => {
    const deactivate = deferred();
    const resource = deferred();
    const calls: string[] = [];
    const { host } = setup(() => ({
      activate(ctx) {
        ctx.commands.register({ id: "run", title: "执行", run: () => null });
        ctx.register({
          dispose: () => {
            calls.push("first");
          },
        });
        ctx.register({
          dispose: () => {
            calls.push("hanging");
            return resource.promise;
          },
        });
      },
      deactivate: () => {
        calls.push("deactivate");
        return deactivate.promise;
      },
    }));
    await host.enable(id);
    const stopping = expect(host.disable(id)).rejects.toThrow("部分清理失败");
    expect(host.listCommands()).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_000);
    deactivate.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect(calls).toEqual(["deactivate", "hanging", "first"]);
    expect(host.getState(id)).toBe("restart-required");
    resource.reject(new Error("迟到的资源错误"));
    await vi.advanceTimersByTimeAsync(0);
    await host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deactivate 永不结束也不阻止资源回收和其他插件", async () => {
    const cleaned = vi.fn();
    const { host } = setup(() => ({
      activate(ctx) {
        ctx.register({ dispose: cleaned });
      },
      deactivate: () => new Promise(() => undefined),
    }));
    host.registerTrusted(
      definePlugin({
        id: "example.healthy",
        name: "正常插件",
        version: "1.0.0",
        create: () => ({
          activate(ctx) {
            ctx.commands.register({ id: "run", title: "执行", run: () => 1 });
          },
        }),
      })
    );
    await host.enable(id);
    const stopping = expect(host.disable(id)).rejects.toThrow("部分清理失败");
    await host.enable("example.healthy");
    expect(await host.executeCommand("example.healthy:run")).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;
    expect(cleaned).toHaveBeenCalledOnce();
    expect(host.getState(id)).toBe("restart-required");
    await host.dispose();
  });

  it.each(["pending", "rejected"])("提前 dispose 的 %s 结果不能从宿主清理中丢失", async mode => {
    const gate = deferred();
    const dispose = vi.fn(() => gate.promise);
    const { host } = setup(() => ({
      activate(ctx) {
        void ctx.register({ dispose }).dispose();
      },
    }));
    await host.enable(id);
    if (mode === "rejected") gate.reject();
    const stopping = expect(host.disable(id)).rejects.toThrow("部分清理失败");
    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;
    expect(host.getState(id)).toBe("restart-required");
    expect(dispose).toHaveBeenCalledOnce();
    await host.dispose();
  });

  it("清理失败后共享隔离集合的新工作区拒绝启用；新运行环境可以恢复", async () => {
    const { host, plugin, restartRequired } = setup(() => ({
      activate: () => undefined,
      deactivate: () => {
        throw new Error("清理失败");
      },
    }));
    await host.enable(id);
    const closing = host.dispose();
    expect(host.dispose()).toBe(closing);
    await expect(closing).rejects.toThrow("宿主清理失败");
    const next = new PluginHost({
      workspaceId: "B",
      storage: createMemoryStorage(),
      restartRequired,
    });
    next.registerTrusted(plugin);
    expect(next.getState(id)).toBe("restart-required");
    await expect(next.enable(id)).rejects.toThrow("重启应用");
    await next.dispose();
    const fresh = new PluginHost({ workspaceId: "A", storage: createMemoryStorage() });
    fresh.registerTrusted({ ...plugin, create: () => ({ activate: () => undefined }) });
    await fresh.enable(id);
    expect(fresh.getState(id)).toBe("active");
    await fresh.dispose();
  });

  it("合作取消的激活能正常结束，再启用使用新的上下文", async () => {
    let previous!: PluginContext;
    let first = true;
    const { host } = setup(() => ({
      activate(ctx) {
        if (!first) return;
        first = false;
        previous = ctx;
        return new Promise(resolve =>
          ctx.signal.addEventListener("abort", () => resolve(), { once: true })
        );
      },
    }));
    const enabling = expect(host.enable(id)).rejects.toThrow("已停用");
    await vi.advanceTimersByTimeAsync(0);
    await host.disable(id);
    await enabling;
    expect(host.getState(id)).toBe("disabled");
    await host.enable(id);
    expect(host.getState(id)).toBe("active");
    await expect(previous.storage.set("old", true)).rejects.toThrow();
    await host.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
