import { canonicalJson, REPLICA_METADATA, type TablePolicy } from "@tau/db-schema/replication";
import type {
  CapturedSourceConfiguration,
  CapturedSourcePlanner,
  CapturedSourceCommit,
} from "./captured-source";

export interface CaptureRegistration {
  readonly configuration: CapturedSourceConfiguration;
  readonly stamp: string;
  readonly pending: boolean;
}
export interface CaptureExtension {
  readonly previous: CapturedSourceConfiguration;
  readonly expected: string;
}
export interface CaptureRegistrationAccess {
  inspect(): Promise<unknown>;
  extend(input: CaptureExtension): Promise<string | null>;
  createPlanner(
    configuration: CapturedSourceConfiguration
  ): Promise<Pick<CapturedSourcePlanner, "convert" | "close">>;
  check(): void;
}
const identities = ["sourceId", "generation", "epoch", "actor", "profileHash"] as const;
const error = () =>
  new Error(
    "REPLICA_CAPTURE_MIGRATION_REQUIRED: 捕获身份、profile或既有事实范围不匹配，原配置和队列保留"
  );

export function readCaptureRegistration(
  value: unknown,
  target: CapturedSourceConfiguration,
  policies: Readonly<Record<string, TablePolicy>>
): CaptureRegistration {
  if (!value || typeof value !== "object")
    throw new Error("REPLICA_REPLY_INVALID: 捕获登记回执无效");
  const registration = value as CaptureRegistration;
  const current = registration.configuration;
  if (
    !current ||
    typeof current !== "object" ||
    typeof registration.stamp !== "string" ||
    !registration.stamp ||
    registration.stamp.length > 1024 ||
    typeof registration.pending !== "boolean" ||
    identities.some(
      key => typeof current[key] !== "string" || !current[key] || current[key].length > 256
    ) ||
    !/^[a-f0-9]{64}$/.test(current.profileHash) ||
    !Array.isArray(current.tables) ||
    !current.tables.length ||
    current.tables.length > 256 ||
    current.tables.some(
      (name, index) =>
        typeof name !== "string" ||
        !/^[A-Za-z0-9_]{1,128}$/.test(name) ||
        (index > 0 && current.tables[index - 1] >= name)
    )
  )
    throw new Error("REPLICA_REPLY_INVALID: 捕获登记回执无效");
  if (
    identities.some(key => current[key] !== target[key]) ||
    current.tables.some(name => !target.tables.includes(name))
  )
    throw error();
  const metadata = new Set<string>(REPLICA_METADATA);
  for (const [name, policy] of Object.entries(policies))
    if (
      (policy.scope ?? "fact") === "fact" &&
      !metadata.has(name) &&
      !current.tables.includes(name)
    )
      throw error();
  return structuredClone(registration);
}

/** 只有原生确认才算进展，暂停或持续竞争时原队首留给下一次调度。 */
export async function drainCapturedChanges(
  planner: Pick<CapturedSourcePlanner, "convert">,
  check: () => void,
  advance?: (input: CapturedSourceCommit) => boolean,
  previous?: string
) {
  let stalled = 0;
  let through: bigint | undefined;
  let finishing = false;
  for (;;) {
    check();
    const result = await planner.convert(previous);
    check();
    if (result.status === "isolated") return "isolated" as const;
    if (result.status === "idle") return;
    if (result.status === "committed") {
      if (result.continuation) advance?.(result.continuation);
      if (!result.pending) return;
      if (result.converted > 0) {
        // 只追到首轮观察的队尾，再给迟到写入一次合并机会。其余批次留给下一轮。
        through ??= BigInt(result.observedThrough);
        if (finishing) throw new Error("REPLICA_CAPTURE_PENDING: 本轮队首已确认，后续更改已保留");
        finishing = BigInt(result.confirmedThrough) >= through;
        stalled = 0;
        continue;
      }
    }
    if (++stalled >= 3)
      throw new Error("REPLICA_CAPTURE_PENDING: 暂时无法确认本机改动，未确认的更改已保留");
    await new Promise<void>(resolve => setTimeout(resolve, 100 * stalled));
  }
}

/** 原配置逐批确认旧输入后才切换，重开沿原耐久队列和事件身份继续。 */
export async function prepareCaptureRegistration(
  target: CapturedSourceConfiguration,
  policies: Readonly<Record<string, TablePolicy>>,
  access: CaptureRegistrationAccess
): Promise<void> {
  const frozen = structuredClone(target);
  for (;;) {
    access.check();
    const registration = readCaptureRegistration(await access.inspect(), frozen, policies);
    access.check();
    if (canonicalJson(registration.configuration) === canonicalJson(frozen)) return;
    if (registration.pending) {
      const planner = await access.createPlanner(registration.configuration);
      try {
        if ((await drainCapturedChanges(planner, () => access.check())) === "isolated")
          throw new Error("REPLICA_CAPTURE_PENDING: 请先补齐原捕获中的资源");
      } finally {
        await planner.close();
      }
      continue;
    }
    const changed = await access.extend({
      previous: registration.configuration,
      expected: registration.stamp,
    });
    access.check();
    if (changed !== null && (typeof changed !== "string" || !changed))
      throw new Error("REPLICA_REPLY_INVALID: 捕获配置切换回执无效");
  }
}
