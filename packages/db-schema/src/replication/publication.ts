import type { ReplicaEvent, ReplicaPublicationGroup } from "./model";
import type { ReplicationProfile } from "./profile";
import {
  validateCapturedEvent,
  type ReplicaDecodeLimits,
  UnsupportedReplicaProtocol,
} from "./codec";
import { assertCounter, canonicalJson, compareText, readObject, readText } from "./value";

export function readReplicaPublicationGroup(
  input: unknown,
  maxMembers: number
): ReplicaPublicationGroup {
  const value = readObject(input);
  const id = readText(value.id);
  if (
    !Number.isSafeInteger(maxMembers) ||
    maxMembers < 1 ||
    !Array.isArray(value.events) ||
    !value.events.length ||
    value.events.length > maxMembers
  )
    throw new Error("复制发布组超过成员预算或为空");
  const events = value.events
    .map(member => {
      const event = readText(member),
        separator = event.lastIndexOf("#");
      if (separator <= 0 || event.slice(0, separator).includes("#"))
        throw new Error("复制发布事件身份无效");
      assertCounter(event.slice(separator + 1));
      return event;
    })
    .sort(compareText);
  if (new Set(events).size !== events.length) throw new Error("复制发布事件重复");
  if (new Set(events.map(event => event.slice(0, event.lastIndexOf("#")))).size !== 1)
    throw new Error("复制发布组不能跨越事件来源");
  return { id, events };
}

export function wrapReplicaPublicationFrame(bytes: Uint8Array, manifest: string): Uint8Array {
  const event = readObject(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (event.kind === "publication") return bytes;
  return new TextEncoder().encode(
    canonicalJson({ kind: "publication", protocol: 2, group: JSON.parse(manifest), event })
  );
}

export function readReplicaPublicationFrame(
  bytes: Uint8Array,
  profile: ReplicationProfile,
  limits: ReplicaDecodeLimits
): { group: ReplicaPublicationGroup; event: ReplicaEvent } | undefined {
  if (bytes.length > limits.maxBytes) throw new Error("复制发布片段超过接纳预算");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    value = readObject(JSON.parse(text));
  const publication = validateReplicaPublicationFrame(value, profile, limits);
  if (publication && text !== canonicalJson(value)) throw new Error("复制发布片段不是规范编码");
  return publication;
}

// 分片解码已逐段核过原始字节的规范编码，不必再构造包含所有大字段的字符串。
export function validateReplicaPublicationFrame(
  input: unknown,
  profile: ReplicationProfile,
  limits: ReplicaDecodeLimits
) {
  const value = readObject(input);
  if (value.kind === undefined) return undefined;
  if (value.kind !== "publication" || value.protocol !== 2)
    throw new UnsupportedReplicaProtocol("复制发布片段版本不兼容");
  const group = readReplicaPublicationGroup(value.group, limits.maxDependencies);
  const event = validateCapturedEvent(value.event, profile, limits);
  if (
    !group.events.includes(event.id) ||
    group.events.some(id => !id.startsWith(`${event.actor}#`))
  )
    throw new Error("复制发布组与事件来源不一致");
  if (Object.keys(value).length !== 4 || canonicalJson(value.group) !== canonicalJson(group))
    throw new Error("复制发布片段不是规范编码");
  return { group, event };
}
