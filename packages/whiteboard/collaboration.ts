export { createWhiteboardBinding, getWhiteboardDocument } from "./src/collaboration/binding";
export type { WhiteboardBindingOptions, WhiteboardCanvasType } from "./src/collaboration/binding";
export { WhiteboardContractCatalog } from "./src/collaboration/catalog";
export type { WhiteboardContractEntry } from "./src/collaboration/catalog";
export { hostWhiteboardExtensions } from "./src/extensions/authorApi";
export { assertWhiteboardElementVersions } from "./src/extensions/versions";

export {
  prepareBuiltinWhiteboardTypes,
  prepareWhiteboardTextContracts,
} from "./src/collaboration/builtins";
export { prepareInkWorkers } from "./src/ink/prepare";
export type { PenSurface, AttachPen } from "./src/ink/workspace";
export { createInkWorkspace, prepareInkWorkspace } from "./src/ink/workspace";

export { DocumentPageSchematic } from "./src/schematic/DocumentPageSchematic";
export { writeWhiteboardFile } from "./src/collaboration/transfer-file";
