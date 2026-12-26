export type BoardTarget =
  | { kind: "room"; id: string }
  | { kind: "document"; id: string }
  | { kind: "page"; id: number }
  | { kind: "project"; id: number }
  | { kind: "reference"; source: string; entity: string };
