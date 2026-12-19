import * as Y from "yjs";
import { useEffect, useInsertionEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Descendant } from "slate";
import { NodeTree } from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import type { EditorDocument, EditorKit, EditorExtension } from "@tau/editor";
import { inlineResourceImplementations } from "@tau/db-schema/inline-resources";
import { createNodeTreeDocument, type NodeTreeDocumentOptions } from "./nodeTreeDocument";

interface TransientContentRegistry {
  subscribe(listener: () => void): () => void;
  getRevision(): number;
  prepareEditorContracts(extensions: readonly EditorExtension[]): Promise<
    NonNullable<NodeTreeDocumentOptions["versions"]> & {
      createDocument(
        content: readonly Descendant[],
        contracts?: ContentContractDictionary
      ): Promise<{ content: unknown[]; contracts: ContentContractDictionary }>;
      additionalContracts(existing: ContentContractDictionary): ContentContractDictionary;
    }
  >;
}

export function useTransientContentDocument(
  registry: TransientContentRegistry,
  input: Descendant[] | undefined,
  contracts: ContentContractDictionary | undefined,
  kit: EditorKit,
  readonly: boolean,
  onChange: ComponentChange | undefined
) {
  const output = useRef<Descendant[] | undefined>(undefined),
    initial = useRef(input);
  if (input !== output.current) initial.current = input;
  const source = initial.current;
  const callback = useRef(onChange);
  callback.current = onChange;
  const revision = useSyncExternalStore(
    registry.subscribe,
    registry.getRevision,
    registry.getRevision
  );
  const current = useRef<{ source: Descendant[]; tree: NodeTree } | undefined>(undefined);
  const trees = useRef(new Set<NodeTree>());
  const [prepared, setPrepared] = useState<{
    source: Descendant[];
    document: EditorDocument;
    revision: number;
    kit: EditorKit;
    readonly: boolean;
  }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!source) return;
    let cancelled = false;
    setError(undefined);
    void registry
      .prepareEditorContracts(kit.extensions)
      .then(async catalog => {
        let tree = current.current?.source === source ? current.current.tree : undefined;
        if (!tree) {
          const value = await catalog.createDocument(source, contracts);
          tree = new NodeTree(new Y.Doc({ gc: false }));
          const documentTree = tree;
          try {
            await tree.installContracts(
              { ...value.contracts, ...catalog.additionalContracts(value.contracts) },
              null
            );
            value.content.forEach((node, index) =>
              documentTree.insertNode(
                node as import("@tau/collaboration").ContentNode,
                null,
                index,
                null,
                true
              )
            );
            if (cancelled) {
              tree.dispose();
              tree.doc.destroy();
              return;
            }
            current.current = { source, tree };
            trees.current.add(tree);
          } catch (failure) {
            tree.dispose();
            tree.doc.destroy();
            throw failure;
          }
        } else
          await tree.installContracts(catalog.additionalContracts(tree.contracts.toJSON()), null);
        const implementations = await inlineResourceImplementations(tree.contracts.toJSON());
        if (cancelled) return;
        setPrepared({
          source,
          revision,
          kit,
          readonly,
          document: createNodeTreeDocument(tree, {
            versions: {
              current: type => catalog.current(type),
              resolve: node => {
                const id =
                  typeof node.tauContract === "string" && implementations.get(node.tauContract);
                return catalog.resolve(id ? { ...node, tauContract: id } : node);
              },
            },
            readonly,
            normalizeOnConnect: false,
            onChange: (value, editor) => {
              output.current = value;
              callback.current?.(value, editor);
            },
          }),
        });
      })
      .catch(failure => {
        if (!cancelled) {
          // 临时文档没有可标识的 ID，只留失败原因
          console.error("[content] 草稿契约读取失败", failure);
          setError(failure instanceof Error ? failure.message : "草稿契约无法读取，原内容已保留");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [source, contracts, kit, readonly, revision, registry]);
  useInsertionEffect(
    () => () => {
      for (const tree of trees.current) {
        tree.dispose();
        tree.doc.destroy();
      }
      trees.current.clear();
    },
    []
  );
  return {
    document:
      prepared &&
      prepared.source === source &&
      prepared.revision === revision &&
      prepared.kit === kit &&
      prepared.readonly === readonly
        ? prepared.document
        : undefined,
    error,
  };
}
type ComponentChange = NonNullable<
  import("react").ComponentProps<typeof import("@tau/editor").Editor>["onChange"]
>;
