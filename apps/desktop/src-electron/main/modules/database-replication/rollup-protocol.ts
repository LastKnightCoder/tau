import type {
  ReplicaArchiveTask,
  ReplicaArchiveState,
} from "@tau/database-replication/archive-coordinator";
import type {
  RollupReplayProof,
  RollupVerification,
} from "@tau/database-replication/rollup-maintenance";
import type { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import type { TablePolicy } from "@tau/db-schema/replication";

export interface RollupJob {
  archive?: ReplicaArchiveTask;
  resume?: ReplicaArchiveState;
  collect?: boolean;
  buildLocalReplay?: boolean;
  batchProofs?: boolean;
  file: string;
  existing?: string;
  previous?: RollupReplayProof;
  configuration: ReplicaStore["configuration"];
  schemaRevision: number;
  protocolEpoch: number;
  policies: Readonly<Record<string, TablePolicy>>;
  previousProfiles: ReplicaStore["previousProfiles"];
  limits: ReplicaStore["limits"];
  history?: Uint8Array;
  profileHash: string;
}

export type RollupCommand =
  | { kind: "start"; job: RollupJob }
  | { kind: "reply"; id: number; bytes?: Uint8Array; indexUnavailable?: true };

export type RollupMessage =
  | { kind: "prepare"; id: number; names: readonly string[] }
  | { kind: "get"; id: number; name: string }
  | { kind: "put"; id: number; name: string; bytes: Uint8Array }
  | { kind: "progress"; progress: ReplicaSyncProgress }
  | {
      kind: "done";
      stream?: { byteLength: number; sha256: string };
      digest?: string;
      localReplay?: string;
      verification: RollupVerification;
    }
  | { kind: "failed"; code: string };
