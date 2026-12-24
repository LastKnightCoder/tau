export type BoardTarget =
  | { kind: "document"; id: string }
  | { kind: "page"; id: number }
  | { kind: "project"; id: number }
  | { kind: "reference"; source: string; entity: string };
