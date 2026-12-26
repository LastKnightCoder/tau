import type { FieldValue, RowReference, SqlValue, ValueReference } from "./value";
import type { JsonReferenceDefinition, ReplicationProfile } from "./profile";

export interface Stamp {
  readonly clock: string;
  readonly actor: string;
  readonly sequence: string;
}
export interface WriteMutation {
  readonly kind: "create" | "update" | "restore";
  readonly row: RowReference;
  readonly fields: Readonly<Record<string, FieldValue>>;
  readonly previous?: RowReference;
  readonly deletedBy?: string;
}
export interface DeleteMutation {
  readonly kind: "delete";
  readonly row: RowReference;
}
export type Mutation = WriteMutation | DeleteMutation;
export interface ReplicaEvent extends Stamp {
  readonly protocol: 1;
  readonly source: string;
  readonly epoch: string;
  readonly profile: string;
  readonly id: string;
  readonly dependencies: readonly string[];
  readonly mutations: readonly Mutation[];
}
export interface ReplicaPublicationGroup {
  readonly id: string;
  readonly events: readonly string[];
}
export interface VersionedField {
  readonly value: FieldValue;
  readonly stamp: Stamp;
  readonly event: string;
  readonly sources?: readonly string[];
}
export interface ReplicaValueCodec {
  readonly diagnosticKind?: "yjs" | "chat";
  /** SQL材料可确定性重建完整逻辑值，不依赖前值或捕获时钟。 */
  readonly physicalReconstruction?: true;
  /** 这些旧类型的完整网络值可原字节接纳，不转换已有事件或引用。 */
  readonly wireCompatibleWith?: readonly string[];
  /** 原 SQL 材料尚无声明时只留本机；不改变合法事实的网络格式。 */
  readonly localSql?: (values: readonly SqlValue[], row: ReplicaSqlRow) => boolean;
  forProfile?(profile: ReplicationProfile, codecs: ReplicaCodecs): ReplicaValueCodec;
  /** 能用本机旧编号恢复、且未必有公开引用的表。未声明时不能丢弃删除身份。 */
  readonly untrackedRestoreTables?: readonly string[];
  restoresSql?(
    before: ReplicaSqlRow,
    after: ReplicaSqlRow
  ): readonly {
    readonly table: string;
    readonly key: readonly SqlValue[];
    readonly previousKey?: readonly SqlValue[];
  }[];
  /** 捕获编码及投影判定额外读取的同行列。未声明时必须提供整行。 */
  readonly captureColumns?: readonly string[];
  readonly projectedSql?: (row: ReplicaSqlRow) => boolean;
  readonly rowValidation?: {
    readonly reads: readonly string[];
    /** 纯校验只观察目标行是否存在和这些列。未声明时观察整行。 */
    readonly readColumns?: readonly string[];
    /** 所有实际读取均要求目标已存在。合法的旧行不可能读过本次新增的主键。 */
    readonly requiresExistingReads?: true;
    /** 读取目标由主键首列唯一决定时，允许按该列查找受影响的校验行。 */
    readonly readVariants?: {
      readonly column: string;
      readonly targets: Readonly<Record<string, string>>;
      /** 只读单列目标键，指定失效列非空时不读取目标。 */
      readonly lookup?: { key: string; inactive: string };
    };
    /** 前驱链外的旁证发生变化时，不能仅沿前驱键反查。 */
    readonly readChain?: {
      previous: string;
      partition: string;
      externalPartition?: (key: SqlValue) => string | undefined;
    };
    /** 仅适用于结果完全取决于 row 与 read 的同步纯校验。 */
    readonly cacheable?: true;
    validate(row: ReplicaSqlRow, read: ReplicaSqlRead): void;
  };
  fromSql(
    values: readonly SqlValue[],
    previous: FieldValue | undefined,
    context: {
      readonly actor: string;
      readonly event: string;
      readonly clock?: string;
      readonly sequence?: string;
      readonly row?: ReplicaSqlRow;
    }
  ): FieldValue;
  toSql(value: FieldValue): readonly SqlValue[];
  /** 从同一完整状态一次解码出 SQL 列与引用，结果须与分开读取一致。 */
  toSqlWithReferences?(value: FieldValue): {
    readonly values: readonly SqlValue[];
    readonly references: readonly ValueReference[];
  };
  merge(left: FieldValue, right: FieldValue): FieldValue;
  normalizeSql?(values: readonly SqlValue[], row?: ReplicaSqlRow): readonly SqlValue[];
  /** 校验并解开单列二进制的本机存储封装，供逐字节比较。 */
  unpackStoredBlob?(stored: Uint8Array): Uint8Array;
  /** 在引用编码前转换存储表示，复用共同引用处理。 */
  prepareSql?(values: readonly SqlValue[], row?: ReplicaSqlRow): readonly SqlValue[];
  /** 在引用还原后生成本机SQL表示。 */
  projectSql?(values: readonly SqlValue[]): readonly SqlValue[];
  references?(value: FieldValue): readonly ValueReference[];
  /** 旧事件不能更改线上引用。补充原件仅用于本机索引和保留核验，无法核实时返回 null。 */
  supplementalResources?(value: FieldValue): readonly RowReference[] | null;
  sqlReferences?(values: readonly SqlValue[]): readonly {
    readonly column: number;
    readonly definitions: readonly JsonReferenceDefinition[];
  }[];
}
export type ReplicaSqlRow = Readonly<Record<string, SqlValue>>;
export type ReplicaSqlRead = (table: string, key: readonly SqlValue[]) => ReplicaSqlRow | undefined;
export type ReplicaCodecs = Readonly<Record<string, ReplicaValueCodec>>;
export interface LogicalRow {
  readonly ref: RowReference;
  readonly deleted: boolean;
  readonly lifecycle: Stamp;
  readonly lifecycleEvent: string;
  readonly fields: Readonly<Record<string, VersionedField>>;
}
export interface ReplicaCheckpoint {
  readonly protocol: 1;
  readonly source: string;
  readonly epoch: string;
  readonly profile: string;
  readonly id: string;
  readonly rows: readonly LogicalRow[];
}
export interface ReplicaCheckpointSource {
  readonly header: ReplicaCheckpoint;
  readonly origin?: ReplicaCheckpoint;
  readonly rowCount: number;
  readonly pages: AsyncIterable<readonly LogicalRow[]>;
  readonly profileHistory?: readonly ReplicaProfileHistoryStep[];
}
export interface ReplicaProfileHistoryStep {
  readonly schemaRevision: number;
  readonly profile: ReplicationProfile;
  readonly material?: Uint8Array;
}
export interface ValidationIssue {
  readonly code: string;
  readonly detail?: string;
}
export interface EventOutcome {
  readonly event: string;
  readonly status: "applied" | "conflict" | "waiting";
  readonly reason?: string;
  readonly dependencies?: readonly string[];
  readonly conflictId?: string;
}
export interface MergeDecisions {
  atomic: number;
  yjs: number;
  chat: number;
  codec: number;
  lww: number;
  deleteWins: number;
}
export interface MergePlan {
  /** 后一轮才裁决的单元不能作为严格有序的追加前缀。 */
  readonly reordered?: boolean;
  readonly decisions?: Readonly<MergeDecisions>;
  readonly rows: readonly LogicalRow[];
  readonly outcomes: readonly EventOutcome[];
}

export const replicaEventId = (actor: string, sequence: string) => `${actor}#${sequence}`;
