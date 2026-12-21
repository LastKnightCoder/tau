import * as Y from "yjs";
import {
  isCollaborationResource,
  isManagedResource,
  isSafeResource,
  mapContractDocumentResources,
} from "@tau/collaboration";
import { createSharedTextField, createNodeTreeDocument } from "@tau/editor-collab";
import type { EditorTextField } from "@tau/editor/source-contracts";
import type { EditorDocument } from "@tau/editor";
import { canvasElement, flattenModel, authorElement, refresh } from "./projection";
import { assertWritable, canEditElement } from "./element-access";
import { formatBoardText, type BoardTextFormat } from "../utils/textFormat";
import { isElementLocked } from "../utils/ElementEditUtil";
import { enterGroup } from "./commands";
import type { CanvasBinding } from "./binding";

export function pageTitle(binding: CanvasBinding, id: string): EditorTextField {
  const text = binding.model.pages.get(id)?.get("title");
  if (!(text instanceof Y.Text) || binding.closed) throw new Error("页面文字已失效");
  const handle = createSharedTextField(
    text,
    binding.history,
    () =>
      !binding.closed &&
      binding.options.canWrite?.() !== false &&
      !!binding.board?.captureSubmission()() &&
      binding.model.read().pages.some(page => page.id === id),
    (changes, origin) => {
      assertWritable(binding, false);
      enterGroup(binding, `page-title:${id}`);
      binding.writing = true;
      try {
        binding.model.submit(
          changes.map(edit => ({ type: "edit_page_title", id, edit })),
          origin
        );
      } finally {
        binding.writing = false;
        refresh(binding);
      }
    },
    false
  );
  binding.fields.add(handle);
  return {
    ...handle,
    dispose: () => {
      handle.dispose();
      binding.fields.delete(handle);
    },
  };
}

export function textField(
  binding: CanvasBinding,
  id: string,
  field: string | null = null
): EditorTextField {
  const preview = binding.board?.creationPreviewSession;
  const draft = preview?.getElement(id);
  if (preview && draft) {
    const codec = binding.options.types[draft.type];
    const contract =
      codec &&
      (binding.model.contracts.get(codec.contractId) ??
        binding.options.preparedContracts?.find(entry => entry.id === codec.contractId)?.contract);
    if (
      !field ||
      !contract ||
      contract.domain !== "whiteboard-element" ||
      !contract.textFields.includes(field)
    )
      throw new Error("文本字段未声明");
    return preview.textField(id, element => {
      const value = element[field];
      return typeof value === "string" ? value : "";
    });
  }
  if (binding.closed || !binding.board || !authorElement(binding, id))
    throw new Error("文本目标已失效");
  const handle = createSharedTextField(
    binding.model.text(id, field),
    binding.history,
    () => canEditElement(binding, id),
    (changes, origin) => {
      assertWritable(binding);
      if (binding.gesture) {
        binding.board?.interactions.cancel();
        binding.endGesture(false);
      }
      const catalog = binding.options.catalog;
      const entry = catalog?.get(authorElement(binding, id)?.contractId ?? "");
      if (entry) {
        binding.validating = true;
        try {
          binding.model.preflight(candidate => {
            candidate.submit(
              changes.map(edit => ({ type: "edit_text", id, field, edit })),
              origin
            );
            const snapshot = candidate.read();
            const node = flattenModel([
              ...snapshot.pages.flatMap(page => [...page.children, ...page.recovery]),
              ...snapshot.recovery,
            ]).find(node => node.id === id);
            if (node && catalog) catalog.validate(entry, node.data);
          });
        } finally {
          binding.validating = false;
        }
      }
      enterGroup(binding, `field:${id}:${field}`);
      binding.writing = true;
      try {
        binding.model.submit(
          changes.map(edit => ({ type: "edit_text", id, field, edit })),
          origin
        );
      } finally {
        binding.writing = false;
        refresh(binding);
      }
    },
    false
  );
  binding.fields.add(handle);
  return {
    ...handle,
    dispose: () => {
      handle.dispose();
      binding.fields.delete(handle);
    },
  };
}

export function textDocument(binding: CanvasBinding, id: string): EditorDocument | undefined {
  if (binding.closed || !binding.board) return;
  const element = canvasElement(binding.board.children, id);
  if (!element || !binding.options.types[element.type]?.bodyProperty) return;
  if (element.type === "richtext" && element.entity?.kind === "content") return;
  const body = binding.model.elements.get(id)?.get("fieldBindings") as
    | { body?: { mode: string } }
    | undefined;
  if (body?.body?.mode !== "richtext") return;
  let document = binding.documents.get(id);
  if (!document) {
    const mindBody = element.type === "mind-node";
    const tree = binding.model.richText(id);
    const documentId = binding.options.documentId ?? tree.doc.guid;
    const prepared = (binding.options.preparedContracts ?? []).filter(
      entry => entry.contract.domain === "editor-node"
    );
    document = createNodeTreeDocument(tree, {
      clipboardDocumentId: documentId,
      flushFragmentWrites: binding.options.flushFragmentWrites,
      prepareFragment: async (source, content, contracts) => {
        const mapped = await mapContractDocumentResources(
          { title: "", bannerBg: "", bannerPosition: "center", content },
          { ...tree.contracts.toJSON(), ...contracts },
          async reference => {
            if (!isManagedResource(reference)) {
              if (!isSafeResource(reference)) throw new Error("片段包含未托管的资源");
              return reference;
            }
            if (source === documentId && isCollaborationResource(reference)) return reference;
            if (!source || !binding.options.importResource)
              throw new Error("无法确认附件来源，请打开源白板后重新复制");
            const target = await binding.options.importResource(reference, source);
            if (!target || !isSafeResource(target)) throw new Error("白板附件导入失败");
            return target;
          }
        );
        return mapped.content;
      },
      history: binding.history,
      connectedEditors: binding.editors,
      versions: binding.options.editorVersions,
      normalizeOnConnect: false,
      canWrite: () => canEditElement(binding, id),
      mutate: (write, origin, textEdit) => {
        assertWritable(binding);
        if (!canEditElement(binding, id)) throw new Error("富文本目标已失效");
        if (binding.gesture) {
          binding.board?.interactions.cancel();
          binding.endGesture(false);
        }
        enterGroup(binding, `text:${id}`);
        const before = binding.readSnapshot();
        binding.writing = true;
        let projected = false;
        try {
          const result = textEdit
            ? binding.model.tryLocalBodyEdit(id, textEdit, origin)
            : mindBody && binding.model.tryLocalBodyStructure(id, prepared, write, origin);
          if (result) {
            if (result.isolated) projected = binding.publishBody(before, id);
            return;
          }
          binding.model.withPreparedContracts(
            prepared,
            candidate => write(candidate.richText(id)),
            origin
          );
        } finally {
          binding.writing = false;
          if (!projected) refresh(binding);
        }
      },
    });
    binding.documents.set(id, document);
  }
  return document;
}

export function formatText(
  binding: CanvasBinding,
  ids: readonly string[],
  format: BoardTextFormat
) {
  const board = assertWritable(binding);
  flushInputs(binding);
  const targets = ids.filter(id => {
    const el = canvasElement(board.children, id);
    return (
      el &&
      !isElementLocked(el) &&
      !el.entity &&
      !el.contentId &&
      !el.readonly &&
      ["geometry", "richtext", "arrow"].includes(el.type) &&
      canEditElement(binding, id)
    );
  });
  if (!targets.length) return;
  enterGroup(binding);
  binding.writing = true;
  try {
    binding.model.withPreparedContracts(
      [],
      candidate => {
        for (const id of targets) formatBoardText(candidate.richText(id), format, binding.origin);
      },
      binding.origin
    );
  } finally {
    binding.writing = false;
    refresh(binding);
  }
}

export function flushInputs(binding: CanvasBinding): void {
  for (const editor of binding.editors) editor.flushNodeTreeInputs();
  for (const field of binding.fields) field.flushInputs?.();
}
