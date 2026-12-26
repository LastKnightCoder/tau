import { invoke } from "@tauri-apps/api/core";
import {
  createReplicaDeviceCredential,
  ReplicaRegistrations,
  type ReplicaRegistrationPort,
} from "@tau/database-replication/registration";
import { ReplicaLibraryPairings } from "@tau/database-replication/main/library-pairing";

const namespace = JSON.stringify(["@tau/replica", "host"]);
const port: ReplicaRegistrationPort = {
  async read(key) {
    const result = await invoke<{ value?: string }>("plugin:plugin-secrets|access", {
      namespace,
      operation: "get",
      key,
    });
    if (result.value !== undefined && typeof result.value !== "string")
      throw new Error("REPLICA_REPLY_INVALID: 本机登记读取回执无效");
    return result.value;
  },
  async compare(key, expected, value) {
    const result = await invoke<{ applied: boolean }>("plugin:plugin-secrets|access", {
      namespace,
      operation: "compare",
      key,
      expected,
      value,
    });
    if (typeof result.applied !== "boolean")
      throw new Error("REPLICA_REPLY_INVALID: 本机登记写入回执无效");
    return result.applied;
  },
};
export const mobileReplicaRegistrations = new ReplicaRegistrations(port, async () => {
  const { readSettingJson } = await import("./tauri");
  const setting: { sync?: { largeFileThresholdMB?: number } } = JSON.parse(await readSettingJson());
  return setting.sync?.largeFileThresholdMB;
});
export const mobileReplicaPairings = new ReplicaLibraryPairings(port);
export const mobileReplicaDeviceCredential = createReplicaDeviceCredential(port);
