import type {
  ForeignKeyDefinition,
  TableDefinition,
  TablePolicy,
  ReplicaLocalScope,
  ReplicaScopeAlias,
  ReplicaScopeHolder,
} from "./replication/profile";
import { mainReplicationSources } from "./main-replication-sources.generated";

export type MainReplicaStorage =
  | "content"
  | "calendar-records"
  | "flashcards"
  | "whiteboard"
  | "chat-sessions"
  | "tables"
  | "task-recurrence";

export interface MainReplicationDeclaration {
  readonly storage?: MainReplicaStorage;
  readonly policy?: TablePolicy;
  readonly localScope?: {
    readonly owned?: true;
    readonly aliases?: readonly ReplicaScopeAlias[];
    readonly holders?: readonly ReplicaScopeHolder[];
  };
  readonly pending?: readonly string[];
  readonly legacyReferences?: readonly ForeignKeyDefinition[];
  readonly legacyCollections?: readonly { readonly column: string; readonly cursor?: string }[];
}
export type MainReplicationDeclarations = Readonly<Record<string, MainReplicationDeclaration>>;
export interface MainReplicationSource {
  readonly source: string;
  readonly tables: MainReplicationDeclarations;
}
export interface MainReplicationIssue {
  readonly table: string;
  readonly code: "unclassified" | "missing-table" | "pending" | "release-gate";
  readonly detail: string;
}
export interface MainReplicationAudit {
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly issues: readonly MainReplicationIssue[];
  readonly classified: number;
  readonly total: number;
}

export class MainReplicationNotReady extends Error {
  constructor(readonly issues: readonly MainReplicationIssue[]) {
    super("当前资料库尚未满足增量同步条件，原资料保持不变");
    this.name = "MainReplicationNotReady";
  }
}

// 资料组销项不代替真实全库、旧队列迁移及普通多端入口的统一验收。
const mainReplicationReleaseReady = true;
export function assertMainReplicationRelease(): void {
  if (!mainReplicationReleaseReady)
    throw new MainReplicationNotReady([
      {
        table: "*",
        code: "release-gate",
        detail: "真实全库、旧资料／队列迁移与普通多端入口的总验收尚未完成",
      },
    ]);
}

export function auditMainReplicationCatalog(
  catalog: readonly TableDefinition[]
): MainReplicationAudit {
  if (!catalog.length) throw new Error("主库复制声明扫描为空");
  const names = new Set(catalog.map(table => table.name));
  if (names.size !== catalog.length) throw new Error("主库复制表名重复");
  const policies: Record<string, TablePolicy> = Object.create(null);
  const issues: MainReplicationIssue[] = [];
  const declarations = new Map<string, MainReplicationDeclaration>();
  const sources: readonly MainReplicationSource[] = mainReplicationSources;
  for (const source of sources) {
    if (!Object.keys(source.tables).length) throw new Error(`主库复制声明为空: ${source.source}`);
    for (const [name, declaration] of Object.entries(source.tables)) {
      if (declarations.has(name)) throw new Error(`主库复制声明重复: ${name}`);
      declarations.set(name, declaration);
      if (!names.has(name))
        issues.push({ table: name, code: "missing-table", detail: source.source });
      else {
        policies[name] = declaration.policy ?? {};
        for (const detail of declaration.pending ?? [])
          issues.push({ table: name, code: "pending", detail });
      }
    }
  }
  for (const table of catalog)
    if (!declarations.has(table.name))
      issues.push({
        table: table.name,
        code: "unclassified",
        detail: "尚未核验事实／投影／本机范围与特殊存储类型",
      });
  return {
    policies,
    issues,
    classified: catalog.filter(table => declarations.has(table.name)).length,
    total: catalog.length,
  };
}

/** 迁移前旧目录尚无新增表，本机捕获须从第一次业务写开始覆盖目标声明。 */
export function declaredMainReplicationPolicies(): Readonly<Record<string, TablePolicy>> {
  const declarations: readonly MainReplicationSource[] = mainReplicationSources;
  return Object.fromEntries(
    declarations.flatMap(source =>
      Object.entries(source.tables).map(([name, table]) => [name, table.policy ?? {}])
    )
  );
}

export function requireMainReplicationPolicies(
  catalog: readonly TableDefinition[]
): Readonly<Record<string, TablePolicy>> {
  const audit = auditMainReplicationCatalog(catalog);
  if (audit.issues.length) throw new MainReplicationNotReady(audit.issues);
  assertMainReplicationRelease();
  return audit.policies;
}

/** 只有所选事实的存储类型参与宿主装配；本机表与投影不另起权威。 */
export function mainReplicaStorageTypes(
  policies: Readonly<Record<string, TablePolicy>>
): readonly MainReplicaStorage[] {
  const types = new Set<MainReplicaStorage>();
  const sources: readonly MainReplicationSource[] = mainReplicationSources;
  for (const source of sources)
    for (const [name, declaration] of Object.entries(source.tables))
      if (declaration.storage && policies[name] && (policies[name].scope ?? "fact") === "fact")
        types.add(declaration.storage);
  return [...types].sort();
}

/** 弱拥有者只在首次基线前清理历史断链，运行期仍沿用原声明语义。 */
export function mainReplicaLegacyReferences(policies: Readonly<Record<string, TablePolicy>>) {
  const sources: readonly MainReplicationSource[] = mainReplicationSources;
  return sources.flatMap(source =>
    Object.entries(source.tables).flatMap(([table, declaration]) =>
      policies[table] && (policies[table].scope ?? "fact") !== "local"
        ? (declaration.legacyReferences ?? []).map(reference => ({ table, reference }))
        : []
    )
  );
}

export function mainReplicaLegacyCollections(policies: Readonly<Record<string, TablePolicy>>) {
  const sources: readonly MainReplicationSource[] = mainReplicationSources;
  return sources.flatMap(source =>
    Object.entries(source.tables).flatMap(([table, declaration]) =>
      policies[table] && (policies[table].scope ?? "fact") === "fact"
        ? (declaration.legacyCollections ?? []).map(collection => ({ table, ...collection }))
        : []
    )
  );
}

/** 本机范围声明不改变既有事件、检查点与未确认队列的协议身份。 */
export function mainReplicaLocalScope(
  policies: Readonly<Record<string, TablePolicy>>
): ReplicaLocalScope {
  const sources: readonly MainReplicationSource[] = mainReplicationSources;
  const ownedTables: string[] = [],
    aliases: Record<string, readonly ReplicaScopeAlias[]> = {},
    holders: Record<string, readonly ReplicaScopeHolder[]> = {};
  for (const source of sources)
    for (const [table, declaration] of Object.entries(source.tables)) {
      if (!policies[table] || (policies[table].scope ?? "fact") !== "fact") continue;
      if (declaration.localScope?.owned) ownedTables.push(table);
      if (declaration.localScope?.aliases) aliases[table] = declaration.localScope.aliases;
      if (declaration.localScope?.holders) holders[table] = declaration.localScope.holders;
    }
  return { ownedTables, aliases, holders };
}
