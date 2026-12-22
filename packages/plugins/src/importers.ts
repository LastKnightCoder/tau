import type { Disposable } from "./contract";
import type { ImporterDefinition } from "@tau/content-import/author";

export { defineImporter, importDocumentUrl, importResourceUrl } from "@tau/content-import/author";
export type {
  ImporterDefinition,
  ImportSource,
  ImportFile,
  ImportResource,
  ImportProbe,
  ImportMatch,
  ImportScanContext,
  ImportItem,
  ImportBody,
  ImportDocument,
  ImportDiagnostic,
  ImportMetadata,
  ImportDatabaseRow,
} from "@tau/content-import/author";

/** Importers parse the selected source; the host owns preview, writes and undo. */
export interface PluginImporters {
  register(definition: ImporterDefinition): Disposable;
}
