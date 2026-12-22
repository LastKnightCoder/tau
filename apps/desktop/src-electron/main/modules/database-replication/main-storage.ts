import type { TablePolicy } from "@tau/db-schema/replication";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import type { ReplicaStoreOptions } from "@tau/database-replication/store";
import { contentReplicaProjection } from "./content-projection";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import type { MainReplicaRootPorts } from "@tau/database-replication/main/retention-roots";

export function desktopMainReplicaStoreOptions(
  policies: Readonly<Record<string, TablePolicy>>,
  retention?: MainReplicaRootPorts,
  localWhiteboard?: Parameters<typeof mainReplicaStoreOptions>[1]["localWhiteboard"]
): ReturnType<typeof mainReplicaStoreOptions> & Pick<ReplicaStoreOptions, "batchReceive"> {
  return {
    ...mainReplicaStoreOptions(policies, {
      content: contentReplicaProjection,
      retention,
      localWhiteboard,
      readContentCheckpoint: (db, id) => ContentDocumentStateTable.read(db, id),
    }),
    batchReceive: true,
  };
}
