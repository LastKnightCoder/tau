import type { MainReplicationDeclarations } from "../../main-replication";
import { dataTableReplicationPolicy } from "./20_content.replication";
import { PLUGIN_REFERENCE_TABLES, pluginCreateTargets } from "../../plugin-storage";
import type { TablePolicy } from "../../replication";

const pluginReferences = [...new Set(Object.values(PLUGIN_REFERENCE_TABLES))].map(targetTable => ({
  targetTable,
  required: false,
}));
export const pluginRecordReplicationPolicy = {
  identity: "natural",
  codecGroups: [
    {
      columns: [
        "plugin_id",
        "collection",
        "data",
        "create_time",
        "update_time",
        "storage_contract",
      ],
      codec: "plugin-record-value@1",
      references: [...pluginReferences, { targetTable: "resource_blobs", required: true }],
    },
  ],
  columnScopes: { orphaned_time: "local" },
} satisfies TablePolicy;
export const pluginEntityReplicationPolicy = {
  identity: "keyed",
  identityKey: ["plugin_id", "kind", "key"],
  references: [
    { columns: ["content_id"], targetTable: "contents", targetColumns: ["id"], retains: true },
  ],
  codecGroups: [
    {
      columns: ["meta", "storage_contract"],
      codec: "plugin-entity-meta@1",
      references: [...pluginReferences, { targetTable: "resource_blobs", required: true }],
    },
  ],
  codecs: { update_time: "max-integer@1" },
  columnScopes: { orphaned_time: "local" },
} satisfies TablePolicy;
export const pluginLinkReplicationPolicy = {
  identity: "natural",
  references: [{ columns: ["from_id"], targetTable: "plugin_entities", targetColumns: ["id"] }],
  codecGroups: [
    {
      columns: ["to_kind", "to_id", "to_created_at"],
      codec: "plugin-link-target@1",
      references: pluginReferences,
    },
  ],
} satisfies TablePolicy;

export const pluginCreateReceiptReplicationPolicy = {
  identity: "natural",
  references: [
    {
      columns: ["entity_id"],
      targetTable: "todo_item",
      targetColumns: ["id"],
      discriminator: "entity",
      variants: pluginCreateTargets,
      required: false,
    },
  ],
  atomicGroups: [
    [
      "input_hash",
      "entity",
      "entity_id",
      "created_at",
      "operation_id",
      "input_value",
      "input_contract",
    ],
  ],
  codecGroups: [
    {
      columns: ["input_value", "input_contract"],
      codec: "plugin-create-input@1",
      references: [
        ...pluginReferences,
        { targetTable: "entity_identities", required: false },
        { targetTable: "resource_blobs", required: true },
      ],
    },
  ],
  codecs: { retired: "plugin-create-retirement@1" },
} satisfies TablePolicy;

export default {
  plugin_kv: {
    policy: { identity: "natural", atomicGroups: [["value", "update_time"]] },
  },
  plugin_records: {
    policy: pluginRecordReplicationPolicy,
  },
  plugin_entity_kinds: {
    policy: { identity: "natural", atomicGroups: [["label", "icon", "update_time"]] },
  },
  plugin_element_resources: {
    policy: { identity: "natural", atomicGroups: [["resources", "update_time"]] },
  },
  plugin_table_receipts: { policy: { scope: "local" } },
  plugin_table_changes: { policy: { scope: "local" } },
  plugin_table_deletions: {
    policy: {
      codecGroups: [
        {
          columns: ["title", "payload"],
          codec: "plugin-table-deletion@1",
          references: [
            ...dataTableReplicationPolicy.codecGroups[0].references,
            { targetTable: "database_item", required: false },
            { targetTable: "data_table_views", required: false },
            { targetTable: "entity_identities", required: false },
            { targetTable: "data_tables", required: true },
          ],
        },
      ],
      atomicGroups: [["plugin_id", "title", "payload", "create_time", "restored_time"]],
    },
  },
  plugin_ref_grants: { policy: { scope: "local" } },
  plugin_entities: {
    policy: pluginEntityReplicationPolicy,
  },
  plugin_links: {
    policy: pluginLinkReplicationPolicy,
  },
  plugin_operations: {
    policy: {
      codecGroups: [
        {
          columns: ["entity", "entity_id", "payload"],
          codec: "plugin-operation-snapshot@1",
          references: [
            { targetTable: "contents", required: false, targetCatalog: "single-key-facts" },
            { targetTable: "entity_identities", required: false },
            { targetTable: "contents", required: true, retains: true },
            { targetTable: "resource_blobs", required: true },
          ],
        },
      ],
      atomicGroups: [
        [
          "plugin_id",
          "action",
          "entity",
          "entity_id",
          "title",
          "payload",
          "create_time",
          "restored_time",
        ],
      ],
    },
  },
  plugin_create_receipts: {
    policy: pluginCreateReceiptReplicationPolicy,
  },
} satisfies MainReplicationDeclarations;
