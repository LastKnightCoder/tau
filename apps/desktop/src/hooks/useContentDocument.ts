import type { Descendant } from "slate";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  NodeTree,
  NODE_DOCUMENT_VERSION,
  type ContentSessionTarget,
  type SharedContent,
} from "@tau/collaboration";
import {
  createNodeTreeDocument,
  useTransientContentDocument as useTransientDocument,
  type ContentCollaborationBinding,
} from "@tau/editor-collab";
import { type EditorDocument, type EditorKit, type EditorExtension } from "@tau/editor";
import useCollaborationDocument, {
  type LocalContentListener,
} from "@/hooks/useCollaborationDocument";
import useContentSession from "@/hooks/useContentSession";
import {
  getContentBinding,
  registerContentBinding,
  subscribeContentBindings,
} from "@/services/contentBindings";
import { collaborationKit } from "./useCollaborationKit";
import { desktopContentPlugins } from "../../shared/content-plugins";
import { beginPerfOperation } from "@/utils/perf-trace";

const nodeTrees = new WeakMap<ContentCollaborationBinding, NodeTree>();
function treeFor(binding: ContentCollaborationBinding) {
  let tree = nodeTrees.get(binding);
  if (!tree) {
    tree = new NodeTree(binding.doc);
    nodeTrees.set(binding, tree);
    binding.doc.on("destroy", tree.dispose);
  }
  return tree;
}

export interface ContentDocument {
  /** 传给 `<Editor document>`；换源期间沿用上一份，编辑器不重建（01 §7.3 第 2、3 层） */
  document?: EditorDocument;
  binding?: ContentCollaborationBinding;
  article?: SharedContent;
  articleOrigin?: "local" | "remote";
  error?: string;
  /** 会话被冻结（主进程正在切换共享状态） */
  frozen: boolean;
  /** 正在换源：底层会话换了身份（发起 / 结束共享），新订阅还没就绪 */
  swapping: boolean;
}

/** 发起或结束共享时切换文档源，保留正文谱系以复用编辑器外壳。 */
export default function useContentDocument(
  contentId?: number,
  source?: Omit<ContentSessionTarget, "contentId">,
  options: {
    kit?: EditorKit;
    extensions?: readonly EditorExtension[];
    readonlyPreview?: boolean;
    writable?: boolean;
    onLocalContent?: LocalContentListener;
  } = {}
): ContentDocument & { sessionError?: string } {
  const { kit, extensions, readonlyPreview = false, writable = false } = options;
  const { entry, error: sessionError, databaseName } = useContentSession(contentId, source);
  const documentId = entry?.documentId;
  const existingBinding = useSyncExternalStore(subscribeContentBindings, () =>
    readonlyPreview && documentId ? getContentBinding(contentId, documentId) : undefined
  );
  const { binding, article, articleOrigin, error, frozen } = useCollaborationDocument(
    existingBinding ? undefined : documentId,
    entry?.mode,
    contentId,
    options.onLocalContent
  );
  const lineage = contentId ? `content:${databaseName}:${contentId}` : undefined;
  const bound = useBoundContentDocument(existingBinding ?? binding, {
    frozen,
    kit,
    extensions,
    lineage,
    contentId,
    readonly: readonlyPreview,
  });
  useEffect(() => {
    if (!contentId || !binding || readonlyPreview) return;
    return registerContentBinding(contentId, binding, writable);
  }, [contentId, binding, readonlyPreview, writable]);
  return {
    ...bound,
    article,
    articleOrigin,
    error: bound.error || error,
    sessionError,
    swapping: (readonlyPreview || Boolean(documentId)) && bound.swapping,
  };
}

/** 正文页与独立协作房间共用版本准备和文档绑定。 */
export function useBoundContentDocument(
  binding: ContentCollaborationBinding | undefined,
  options: {
    frozen?: boolean;
    kit?: EditorKit;
    extensions?: readonly EditorExtension[];
    lineage?: string;
    contentId?: number;
    readonly?: boolean;
  } = {}
) {
  const {
    frozen = false,
    kit: scenarioKit,
    extensions,
    lineage,
    readonly = false,
    contentId,
  } = options;
  const current = useRef<{ binding: ContentCollaborationBinding; document: EditorDocument }>(null);
  const retainedDoc = binding?.doc ?? current.current?.binding.doc;
  useSyncExternalStore(
    notify => {
      retainedDoc?.on("destroy", notify);
      return () => retainedDoc?.off("destroy", notify);
    },
    () => retainedDoc?.isDestroyed ?? false
  );
  if (binding?.doc.isDestroyed) binding = undefined;
  if (current.current?.binding.doc.isDestroyed) current.current = null;
  const pluginRevision = useSyncExternalStore(
    desktopContentPlugins.subscribe,
    desktopContentPlugins.getRevision,
    desktopContentPlugins.getRevision
  );
  const structured = binding?.doc.getMap("meta").get("version") === NODE_DOCUMENT_VERSION;
  const baseKit = structured ? collaborationKit(binding, scenarioKit) : undefined;
  const kit =
    baseKit && extensions?.length ? baseKit.extend({ extensions, override: true }) : baseKit;
  const [prepared, setPrepared] = useState<{
    binding: ContentCollaborationBinding;
    kit: EditorKit;
    revision: number;
    document: EditorDocument;
  }>();
  const [preparationError, setPreparationError] = useState<string>();
  useEffect(() => {
    setPreparationError(undefined);
    if (!binding || !structured || !kit) return;
    let cancelled = false;
    const operation = beginPerfOperation("content.bind", { contentId });
    void operation
      .stage("contracts.prepare", () =>
        desktopContentPlugins.prepareEditorContracts(kit.extensions)
      )
      .then(async catalog => {
        if (cancelled || binding.doc.isDestroyed) return;
        const tree = treeFor(binding);
        if (!frozen && !readonly)
          await operation.stage("contracts.install", () =>
            tree.installContracts(
              catalog.additionalContracts(tree.contracts.toJSON()),
              binding.origin
            )
          );
        if (cancelled || binding.doc.isDestroyed) return;
        const document = operation.stage("document.bind", () =>
          createNodeTreeDocument(tree, {
            lineage,
            collaboration: binding,
            versions: catalog,
            readonly: frozen || readonly,
            cursors: !readonly,
            normalizeOnConnect: false,
          })
        );
        setPrepared({ binding, kit, revision: pluginRevision, document });
        operation.end();
      })
      .catch(failure => {
        operation.end("error");
        if (!cancelled) {
          // 界面上只有一句错误文案；编辑器打不开时需要知道是哪篇、因为什么
          console.error("[content] 文档契约准备失败", { lineage }, failure);
          setPreparationError(failure instanceof Error ? failure.message : "文档契约准备失败");
        }
      });
    return () => {
      cancelled = true;
      operation.end("cancelled");
    };
  }, [binding, structured, kit, pluginRevision, lineage, frozen, readonly, contentId]);
  const contractReady =
    !structured ||
    Boolean(
      prepared &&
      prepared.binding === binding &&
      prepared.kit === kit &&
      prepared.revision === pluginRevision
    );
  // 文档源按 binding 缓存：每次渲染新建会被内核视为换了文档
  if (binding && structured && contractReady && prepared)
    current.current = { binding, document: prepared.document };
  return {
    document: binding && !structured ? undefined : current.current?.document,
    binding: binding ?? current.current?.binding,
    error:
      binding && !structured ? "CONTENT_FORMAT_UNSUPPORTED: 正文格式不受支持" : preparationError,
    frozen: Boolean(binding) && (frozen || !structured || !contractReady),
    swapping: !binding && Boolean(current.current),
  };
}

/** 带契约的临时草稿复用节点绑定；只有持久正文才打开主进程内容会话。 */
export function useTransientContentDocument(
  input: Descendant[] | undefined,
  contracts: ContentContractDictionary | undefined,
  kit: EditorKit,
  readonly: boolean,
  onChange: ComponentChange | undefined
) {
  return useTransientDocument(desktopContentPlugins, input, contracts, kit, readonly, onChange);
}

type ComponentChange = NonNullable<
  import("react").ComponentProps<typeof import("@tau/editor").Editor>["onChange"]
>;
