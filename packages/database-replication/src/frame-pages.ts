import { packetLengthSql, queryPacket } from "./packet-storage";
import { isReplicaBytes, Buffer } from "./bytes";
import { wrapReplicaPublicationFrame } from "@tau/db-schema/replication";

export interface ReplicaFramePage {
  readonly frames: readonly Uint8Array[];
  readonly cursor: string;
  readonly hasMore: boolean;
  readonly restarted?: boolean;
}

interface FrameCursor {
  events: string;
  inbox: string;
  publications: string;
  member: string;
  schema?: string;
  archive?: string;
}

function readCursor(input?: string): FrameCursor {
  const value: unknown = input ? JSON.parse(input) : { events: "0", inbox: "0" };
  if (!value || typeof value !== "object") throw new Error("复制发件游标无效");
  const cursor = value as FrameCursor;
  for (const id of [cursor.events, cursor.inbox, cursor.publications ?? "0"])
    if (
      typeof id !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(id) ||
      BigInt(id) > 9223372036854775807n
    )
      throw new Error("复制发件游标超出范围");
  if (
    cursor.member !== undefined &&
    (typeof cursor.member !== "string" ||
      cursor.member.length > 4096 ||
      cursor.member.includes("\0"))
  )
    throw new Error("复制发布成员游标无效");
  if (
    cursor.archive !== undefined &&
    (typeof cursor.archive !== "string" || !/^[a-f0-9]{64}$/.test(cursor.archive))
  )
    throw new Error("复制发件归档游标无效");
  if (
    cursor.schema !== undefined &&
    (typeof cursor.schema !== "string" || !/^[0-9]+$/.test(cursor.schema))
  )
    throw new Error("复制发件结构游标无效");
  return {
    events: cursor.events,
    inbox: cursor.inbox,
    publications: cursor.publications ?? "0",
    member: cursor.member ?? "",
    ...(cursor.archive ? { archive: cursor.archive } : {}),
    ...(cursor.schema ? { schema: cursor.schema } : {}),
  };
}

export function validReplicaFrameCursor(value: string): boolean {
  try {
    return value.length <= 32768 && readCursor(value).schema !== undefined;
  } catch {
    return false;
  }
}

type FrameQuery = (sql: string) => Promise<readonly Record<string, unknown>[]>;

interface ManifestCursor {
  last?: { id: string; position: string; bytes: Uint8Array };
  reused?: boolean;
}

// 只在同一连接水位的连续页间保存最后一份清单，挂起原件仍留在原游标之后。
export class ReplicaFrameReader {
  private end?: { token: string; cursor: string };
  private continuation?: { token: string; cursor: string; manifest: ManifestCursor };

  async read(
    query: FrameQuery,
    after: string | undefined,
    token?: string,
    current?: () => string | undefined | Promise<string | undefined>,
    archive?: string
  ): Promise<ReplicaFramePage> {
    // 删除前缀后 SQLite 可复用 rowid，旧位置不能证明新一代的任何包已发出。
    const changed = after !== undefined && readCursor(after).archive !== archive;
    if (changed) {
      this.end = this.continuation = undefined;
      after = undefined;
    }
    if (after && token && this.end?.token === token && this.end.cursor === after)
      return { frames: [], cursor: after, hasMore: false };
    const manifest =
      token && this.continuation?.token === token && this.continuation.cursor === after
        ? { ...this.continuation.manifest }
        : {};
    this.continuation = undefined;
    manifest.reused = false;
    let page = await framePage(query, after, 0, 128, token ? manifest : undefined);
    if (manifest.reused && current && (await current()) !== token)
      page = await readReplicaFramePage(query, after);
    if (archive || changed)
      page = {
        ...page,
        cursor: JSON.stringify({ ...readCursor(page.cursor), archive }),
        ...(changed ? { restarted: true } : {}),
      };
    if (token && manifest.last && page.hasMore && !page.restarted)
      this.continuation = { token, cursor: page.cursor, manifest };
    if (token && !page.hasMore) this.end = { token, cursor: page.cursor };
    return page;
  }
}

// 原生查询按 BLOB 的两倍计费。单条超大事件和清单各取一段，合计仍给 16 MiB 上限留出余量。
const partBytes = 3 * 1024 * 1024;
const manifestDecoder = new TextDecoder("utf-8", { fatal: true });

async function readStream(
  query: FrameQuery,
  table: "replica_events" | "replica_inbox",
  candidates: string,
  size: number,
  cursor?: ManifestCursor
) {
  const key = table === "replica_events" ? "id" : "encoding_id";
  // 窗口内只排序位置和长度，探测下一条时不把它的正文带过原生桥。
  const cached = cursor?.last;
  const read = (offset: number) =>
    query(`WITH records AS MATERIALIZED (
    ${candidates} LIMIT ${size + 1}
  ), sizes AS MATERIALIZED (
    SELECT rowid AS publication,length(CAST(manifest AS BLOB)) AS length FROM replica_publications
    WHERE rowid IN (SELECT publication FROM records)
  ), candidates AS (
    SELECT r.*,r.payloadBytes+COALESCE(s.length,0) AS bytes,r.diskBytes+COALESCE(s.length,0) AS stored
    FROM records r LEFT JOIN sizes s USING(publication)
  ), bounded AS (
    SELECT *,COUNT(*) OVER() AS available,
      ROW_NUMBER() OVER(ORDER BY pos,member) AS ordinal,
      ROW_NUMBER() OVER(PARTITION BY publication ORDER BY pos,member) AS copy,
      SUM(bytes) OVER(ORDER BY pos,member) AS total FROM candidates
  )
  SELECT CAST(b.pos AS TEXT) AS position,b.member,b.available,b.bytes,b.stored,
    t.${key} AS identity,p.id AS publication,CAST(b.publication AS TEXT) AS publicationPosition,
    substr(t.payload,${offset + 1},${partBytes}) AS payload,
    CASE WHEN b.copy=1 ${cached ? `AND b.publication<>${cached.position}` : ""}
      THEN substr(CAST(p.manifest AS BLOB),${offset + 1},${partBytes}) END AS manifest
  FROM bounded b JOIN ${table} t ON t.rowid=b.record
  LEFT JOIN replica_publications p ON p.rowid=b.publication
  WHERE b.ordinal=1 OR (b.ordinal<=${size} AND b.total<=${partBytes})
  ORDER BY b.ordinal`);
  const rows = await read(0);
  const manifests = new Map<string, Uint8Array>();
  if (cached) manifests.set(cached.id, cached.bytes);
  const frames: Uint8Array[] = [];
  for (const row of rows) {
    const payload: Uint8Array[] = [],
      manifest: Uint8Array[] = [];
    const reused =
      typeof row.publication === "string" && row.manifest === null
        ? manifests.get(row.publication)
        : undefined;
    if (cursor && reused && reused === cached?.bytes) cursor.reused = true;
    if (row.publication !== null && row.manifest === null && !reused)
      throw new Error("复制发布清单已变化，请稍后补传");
    let readBytes = reused?.length ?? 0;
    const bytes = Number(row.stored);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 32 * 1024 * 1024)
      throw new Error("REPLICA_CAPACITY: 复制分页载荷长度无效");
    for (let offset = 0; readBytes < bytes; offset += partBytes) {
      // 原包和发布清单不可变。分段读取时若位置已改指其他身份，整页不推进。
      const part = offset ? (await read(offset))[0] : row;
      if (
        !part ||
        part.position !== row.position ||
        part.identity !== row.identity ||
        part.publication !== row.publication ||
        part.publicationPosition !== row.publicationPosition ||
        part.bytes !== row.bytes ||
        part.stored !== row.stored ||
        !isReplicaBytes(part.payload) ||
        (part.manifest !== null && !isReplicaBytes(part.manifest))
      )
        throw new Error("复制发件原件变化或损坏，请稍后补传");
      const partLength = part.payload.length + (part.manifest?.length ?? 0);
      if (!partLength || readBytes + partLength > bytes) throw new Error("复制发件分段长度无效");
      readBytes += partLength;
      payload.push(part.payload);
      if (part.manifest) manifest.push(part.manifest);
    }
    const event = await queryPacket(
      query,
      payload.length === 1 && payload[0] ? payload[0] : Buffer.concat(payload)
    );
    const group =
      reused ??
      (manifest.length === 1 ? manifest[0] : manifest.length ? Buffer.concat(manifest) : undefined);
    if (
      event.length + (group?.length ?? 0) !== Number(row.bytes) ||
      !event.length ||
      (row.publication !== null && !group?.length)
    )
      throw new Error("复制发件原件缺失");
    if (group) {
      const position = row.publicationPosition;
      if (
        typeof position !== "string" ||
        !/^[1-9][0-9]{0,18}$/.test(position) ||
        typeof row.publication !== "string"
      )
        throw new Error("复制发布分页位置损坏");
      manifests.set(row.publication, group);
      if (cursor && group.length <= 16 * 1024 * 1024)
        cursor.last = { position, id: row.publication, bytes: group };
    }
    frames.push(group ? wrapReplicaPublicationFrame(event, manifestDecoder.decode(group)) : event);
  }
  return { frames, last: rows.at(-1), hasMore: Number(rows[0]?.available ?? 0) > rows.length };
}

/** 元数据不做删除压缩时，SQLite rowid 是本机耐久插入顺序，不是跨端事件身份。 */
export async function readReplicaFramePage(
  query: FrameQuery,
  after?: string,
  attempt = 0,
  size = 128
): Promise<ReplicaFramePage> {
  return framePage(query, after, attempt, size);
}

async function framePage(
  query: FrameQuery,
  after: string | undefined,
  attempt: number,
  size: number,
  manifest?: ManifestCursor
): Promise<ReplicaFramePage> {
  if (!Number.isSafeInteger(size) || size < 1 || size > 128)
    throw new Error("复制发件分页预算无效");
  const schema = String((await query("PRAGMA schema_version"))[0]?.schema_version);
  if (!/^[0-9]+$/.test(schema)) throw new Error("复制发件结构水位缺失");
  let cursor = readCursor(after);
  const restarted = after !== undefined && cursor.schema !== schema;
  if (restarted && manifest) manifest.last = undefined;
  if (cursor.schema !== schema)
    cursor = { events: "0", inbox: "0", publications: "0", member: "", schema };
  const publicationFilter = `p.rowid>=${cursor.publications} AND (p.rowid>${cursor.publications} OR m.event_id>'${cursor.member.replaceAll("'", "''")}')`;
  // 只排除游标后确实没有候选的流。未封组原件、收件变体和跨页清单仍按原分页规则处理。
  const pending =
    after && !restarted
      ? (
          await query(`SELECT
        EXISTS(SELECT 1 FROM replica_events WHERE rowid>${cursor.events}) AS events,
        EXISTS(SELECT 1 FROM replica_inbox WHERE rowid>${cursor.inbox}) AS inbox,
        EXISTS(SELECT 1 FROM replica_publications p CROSS JOIN replica_publication_members m
          ON m.publication_id=p.id WHERE ${publicationFilter}) AS publications`)
        )[0]
      : undefined;
  const empty = (stream: "events" | "inbox" | "publications") =>
    pending?.[stream] === 0n || pending?.[stream] === 0;
  const frames: Uint8Array[] = [];
  let hasMore = false;
  for (const [stream, table, filter] of [
    ["events", "replica_events", ""],
    ["inbox", "replica_inbox", "AND t.status IN('known','received') AND t.event_id IS NOT NULL"],
  ] as const) {
    if (empty(stream)) continue;
    const eventId = stream === "events" ? "id" : "event_id";
    const page = await readStream(
      query,
      table,
      `SELECT t.rowid AS pos,NULL AS member,t.rowid AS record,p.rowid AS publication,
        length(t.payload) AS diskBytes,${packetLengthSql("t.payload")} AS payloadBytes
       FROM ${table} t
       LEFT JOIN replica_publication_members m ON m.event_id=t.${eventId}
       LEFT JOIN replica_publications p ON p.id=m.publication_id
       WHERE t.rowid>${cursor[stream]} ${filter}
       AND NOT EXISTS(SELECT 1 FROM replica_publication_pending q WHERE q.event_id=t.${eventId})
       ORDER BY t.rowid`,
      size,
      manifest
    );
    if (page.last) {
      if (typeof page.last.position !== "string") throw new Error("复制分页位置损坏");
      cursor[stream] = page.last.position;
    }
    frames.push(...page.frames);
    hasMore ||= page.hasMore;
  }
  if (!empty("publications")) {
    const publications = await readStream(
      query,
      "replica_events",
      `SELECT p.rowid AS pos,m.event_id AS member,e.rowid AS record,p.rowid AS publication,
       length(e.payload) AS diskBytes,${packetLengthSql("e.payload")} AS payloadBytes
     FROM replica_publications p JOIN replica_publication_members m ON m.publication_id=p.id
     JOIN replica_events e ON e.id=m.event_id
     WHERE ${publicationFilter}
     ORDER BY p.rowid,m.event_id`,
      size,
      manifest
    );
    if (publications.last) {
      const { position, member } = publications.last;
      if (typeof position !== "string" || typeof member !== "string")
        throw new Error("复制发布分页位置损坏");
      cursor.publications = position;
      cursor.member = member;
    }
    frames.push(...publications.frames);
    hasMore ||= publications.hasMore;
  }
  if (String((await query("PRAGMA schema_version"))[0]?.schema_version) !== schema) {
    if (attempt >= 2) throw new Error("复制发件期间结构持续变化，请稍后补传");
    return {
      ...(await readReplicaFramePage(query, undefined, attempt + 1, size)),
      restarted: true,
    };
  }
  return { frames, cursor: JSON.stringify(cursor), hasMore, ...(restarted ? { restarted } : {}) };
}
