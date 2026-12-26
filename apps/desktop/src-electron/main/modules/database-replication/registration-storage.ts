import {
  createReplicaDeviceCredential,
  ReplicaRegistrations,
  type ReplicaRegistrationPort,
} from "@tau/database-replication/registration";
import { ReplicaLibraryPairings } from "@tau/database-replication/main/library-pairing";
import type { RollupProofStorage } from "@tau/database-replication/rollup-maintenance";
import { localReplayLimit, type ReplicaConfiguration } from "@tau/database-replication/store";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { localSecrets, localSecretsPath, type LocalSecrets } from "../../services/local-secrets";

// 主机登记使用数据库名无法占用的命名空间，不进入插件凭据或用户资料的同步范围。
const workspace = "@tau/replica";
const owner = "host";
const port: ReplicaRegistrationPort = {
  read: async key =>
    statSync(localSecretsPath(), { throwIfNoEntry: false })
      ? localSecrets.get(workspace, owner, key)
      : undefined,
  compare: async (key, expected, value) =>
    localSecrets.compare(workspace, owner, key, expected, value),
};
export const desktopReplicaRegistrations = new ReplicaRegistrations(port, async () => {
  const { default: settings } = await import("../user-setting");
  return (await settings.getSettingSnapshot()).sync?.largeFileThresholdMB;
});
export const desktopReplicaPairings = new ReplicaLibraryPairings(port);
export const desktopReplicaDeviceCredential = createReplicaDeviceCredential(port);

const proofKey = "rollup-proof-key";
const digest = /^[a-f0-9]{64}$/;

function readRollupKey(
  secrets: Pick<LocalSecrets, "get" | "compare">,
  slot: string,
  create: boolean
) {
  let value = secrets.get(workspace, owner, slot);
  if (create && value === undefined) {
    secrets.compare(workspace, owner, slot, undefined, randomBytes(32).toString("hex"));
    value = secrets.get(workspace, owner, slot);
  }
  if (!value || !digest.test(value)) throw new Error("REPLICA_ROLLUP_KEY_UNAVAILABLE");
  return Buffer.from(value, "hex");
}

export function desktopRollupPageKey(
  generation: string,
  configuration: ReplicaConfiguration,
  target: string,
  secrets: Pick<LocalSecrets, "get" | "compare"> = localSecrets
) {
  try {
    const { source, epoch, actor } = configuration;
    return createHmac("sha256", readRollupKey(secrets, "rollup-page-key", true))
      .update(JSON.stringify([generation, source, epoch, actor, target]))
      .digest();
  } catch {
    // 无系统安全存储时保持完整回读，不落明文副本。
    return;
  }
}

/** 只保留每个本机库最近一次的证明，认证密钥不进入资料库或工作进程。 */
export function desktopRollupProofs(
  generation: string | undefined,
  configuration: ReplicaConfiguration,
  build: string,
  secrets: Pick<LocalSecrets, "get" | "compare" | "set"> = localSecrets
): RollupProofStorage | undefined {
  if (!generation || !build || build === "development") return;
  const slot = JSON.stringify(["rollup-proof", generation]);
  const { source, epoch, actor } = configuration;
  const key = (create: boolean) => readRollupKey(secrets, proofKey, create);
  const authenticate = (
    secret: Buffer,
    target: string,
    id: string,
    inputs: string,
    pages?: string
  ) =>
    createHmac("sha256", secret)
      .update(JSON.stringify([slot, build, source, epoch, actor, target, id, inputs, pages]))
      .digest();
  return {
    read(target, id) {
      const value = secrets.get(workspace, owner, slot);
      if (!value) return;
      const parts: unknown = JSON.parse(value);
      if (!Array.isArray(parts) || parts.length !== 4 || parts[0] !== id) return;
      const [, inputs, pages, tag] = parts;
      if (
        typeof inputs !== "string" ||
        !digest.test(inputs) ||
        typeof tag !== "string" ||
        !digest.test(tag) ||
        (pages !== null && typeof pages !== "string")
      )
        return;
      if (
        !timingSafeEqual(
          authenticate(key(false), target, id, inputs, pages),
          Buffer.from(tag, "hex")
        )
      )
        return;
      return pages === null ? { id, inputs } : { id, inputs, pages };
    },
    save(target, { id, inputs, pages }) {
      if (!digest.test(id) || !digest.test(inputs)) throw new Error("REPLICA_ROLLUP_INVALID");
      const tag = authenticate(key(true), target, id, inputs, pages);
      secrets.set(workspace, owner, slot, JSON.stringify([id, inputs, pages, tag.toString("hex")]));
    },
  };
}

/** 只保留最近一次本机核验结果，密钥与资料库、设备及客户端构建绑定。 */
export function desktopLocalReplayCache(
  file: string,
  generation: string | undefined,
  configuration: ReplicaConfiguration,
  build: string,
  secrets: Pick<LocalSecrets, "get" | "compare"> = localSecrets
) {
  if (!generation || !build || build === "development") return;
  const { source, epoch, actor } = configuration;
  const limit = localReplayLimit;
  const key = (create: boolean) => {
    const material = createHmac("sha256", readRollupKey(secrets, proofKey, create))
      .update(JSON.stringify(["local-replay", generation, source, epoch, actor, build]))
      .digest();
    return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
  };
  return {
    async read() {
      try {
        const handle = await open(file, "r");
        try {
          const { size } = await handle.stat();
          if (size <= 28 || size > limit + 28) return;
          const bytes = await handle.readFile();
          const data = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.subarray(0, 12) },
            await key(false),
            bytes.subarray(12)
          );
          return Buffer.from(data).toString();
        } finally {
          await handle.close();
        }
      } catch {
        return;
      }
    },
    async save(cache: string) {
      if (Buffer.byteLength(cache) > limit) return;
      const iv = randomBytes(12);
      const data = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        await key(true),
        Buffer.from(cache)
      );
      const staging = file + ".pending";
      // 同一进程只分配一份归档副本。中断残留不会覆盖已通过认证的文件。
      await rm(staging, { force: true });
      await writeFile(staging, Buffer.concat([iv, Buffer.from(data)]), { flag: "wx", mode: 0o600 });
      await rename(staging, file);
    },
  };
}
