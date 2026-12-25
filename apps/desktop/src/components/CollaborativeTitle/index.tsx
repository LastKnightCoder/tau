import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import * as Y from "yjs";
import { replaceText, type ContentSessionTarget, type SharedContent } from "@tau/collaboration";
import { holdRemoteDocumentUpdates, type ContentCollaborationBinding } from "@tau/editor-collab";
import { EditText, Input, type EditTextHandle } from "@tau/ui";
import useContentSession from "@/hooks/useContentSession";
import useCollaborationDocument from "@/hooks/useCollaborationDocument";
import useCollaborationPresence from "@/hooks/useCollaborationPresence";

type TitleProps =
  | (ComponentProps<typeof EditText> & { singleLine?: false })
  | (Pick<ComponentProps<"input">, "className" | "placeholder" | "aria-label"> & {
      singleLine: true;
      defaultValue: string;
      contentEditable: boolean;
      onChange: (title: string) => void;
    });

type Props = TitleProps & {
  contentId: number;
  source: Omit<ContentSessionTarget, "contentId">;
};

type FieldProps = TitleProps & {
  binding?: ContentCollaborationBinding;
  article?: SharedContent;
  frozen?: boolean;
  /** 悬停提示的错误文案 */
  error?: string;
};

/** 按本地内容接入会话的标题（文章 / 项目文档等编辑页） */
export default function CollaborativeTitle({ contentId, source, ...props }: Props) {
  const { entry, error: sessionError } = useContentSession(contentId, source);
  const { binding, article, frozen, error } = useCollaborationDocument(
    entry?.documentId,
    entry?.mode
  );
  return (
    <CollaborativeTitleField
      {...props}
      binding={binding}
      article={article}
      frozen={frozen}
      error={error || sessionError}
    />
  );
}

/**
 * 协作标题输入：直接消费调用方已建立的会话绑定（协作页同一视图的正文与标题共用一个
 * binding）。远端改动时按 Y 相对位置恢复本地选区，输入法组合期间不写入共享文本。
 */
export function CollaborativeTitleField({
  binding,
  article,
  frozen = false,
  error,
  onChange,
  ...props
}: FieldProps) {
  const subscribeTitle = useCallback(
    (notify: () => void) => {
      const text = binding?.doc.getText("title");
      if (!text) return () => undefined;
      text.observe(notify);
      return () => text.unobserve(notify);
    },
    [binding]
  );
  const readTitle = useCallback(
    () => (binding ? binding.doc.getText("title").toString() : article?.title),
    [binding, article?.title]
  );
  const title = useSyncExternalStore(subscribeTitle, readTitle);
  const editable = Boolean(binding && props.contentEditable && !frozen);
  const presence = useCollaborationPresence(binding, !editable);
  const container = useRef<HTMLSpanElement>(null);
  const input = useRef<EditTextHandle | HTMLInputElement | null>(null);
  const [initialTitle] = useState(props.defaultValue);
  const releaseUpdates = useRef<(() => void) | undefined>(undefined);
  const selection = useRef<{ anchor: Y.RelativePosition; focus: Y.RelativePosition } | undefined>(
    undefined
  );
  const callback = useRef(onChange);
  callback.current = onChange;
  const readInput = useCallback(() => {
    if (input.current instanceof HTMLInputElement) return input.current.value;
    const value = input.current?.getValue() ?? "";
    // Chromium 清空可编辑区域后会留下占位的 <br>。
    if (
      value === "\n" &&
      container.current?.querySelector("[contenteditable]")?.innerHTML === "<br>"
    )
      return "";
    return value;
  }, []);
  const syncInput = useCallback(
    (title: string) => {
      if (!binding || releaseUpdates.current) return;
      if (readInput() !== title) {
        if (input.current instanceof HTMLInputElement) input.current.value = title;
        else input.current?.setValue(title);
        if (selection.current) {
          const anchor = Y.createAbsolutePositionFromRelativePosition(
            selection.current.anchor,
            binding.doc
          );
          const focus = Y.createAbsolutePositionFromRelativePosition(
            selection.current.focus,
            binding.doc
          );
          if (anchor && focus)
            restoreSelection(input.current, container.current, anchor.index, focus.index);
        }
      }
      selection.current = undefined;
    },
    [binding, readInput]
  );
  // 已确认的输入立即进入文档，冲刷正文时不能替输入法确认候选词。
  const commitTitle = () => {
    if (releaseUpdates.current || !binding || !editable || !input.current) return;
    const title = readInput().slice(0, 500);
    const text = binding.doc.getText("title");
    if (title !== text.toString())
      binding.doc.transact(() => replaceText(text, title), binding.origin);
  };
  const finishComposition = (confirmed: boolean) => {
    const release = releaseUpdates.current;
    if (!release) return;
    releaseUpdates.current = undefined;
    try {
      if (confirmed) commitTitle();
    } finally {
      release();
    }
    // 部分输入法会紧接着再发 input，先把合并后的标题和选区同步回来。
    if (binding) syncInput(binding.doc.getText("title").toString());
  };
  useEffect(() => {
    if (!binding) return;
    if (!editable) {
      syncInput(binding.doc.getText("title").toString());
      return;
    }
    const before = (transaction: Y.Transaction) => {
      selection.current = undefined;
      if (transaction.origin === binding.origin) return;
      const range = readSelection(input.current, container.current);
      if (!range) return;
      const title = binding.doc.getText("title");
      selection.current = {
        anchor: Y.createRelativePositionFromTypeIndex(title, Math.min(title.length, range.anchor)),
        focus: Y.createRelativePositionFromTypeIndex(title, Math.min(title.length, range.focus)),
      };
    };
    binding.doc.on("beforeTransaction", before);
    return () => {
      binding.doc.off("beforeTransaction", before);
      releaseUpdates.current?.();
      releaseUpdates.current = undefined;
    };
  }, [binding, editable, syncInput]);
  useEffect(() => {
    if (!binding || title === undefined) return;
    syncInput(title);
    callback.current?.(title);
  }, [binding, title, syncInput]);
  return (
    <span
      ref={container}
      style={{ display: "contents" }}
      title={error}
      onFocusCapture={presence.onFocus}
      onBlurCapture={presence.onBlur}
      onInputCapture={event => {
        if (!(event.nativeEvent as InputEvent).isComposing) commitTitle();
      }}
      onCompositionStartCapture={() => {
        if (binding && editable) releaseUpdates.current ??= holdRemoteDocumentUpdates(binding.doc);
      }}
      onCompositionEndCapture={() => finishComposition(true)}
      onBlur={() => finishComposition(false)}
    >
      {props.singleLine ? (
        <Input
          data-unstyled
          ref={node => {
            input.current = node;
          }}
          defaultValue={initialTitle}
          readOnly={!editable}
          maxLength={500}
          aria-label={props["aria-label"]}
          placeholder={props.placeholder}
          className={props.className}
          onKeyDown={event => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      ) : (
        <EditText
          {...props}
          placeholder={(title ?? initialTitle)?.trim() ? undefined : props.placeholder}
          ref={value => {
            input.current = value;
            if (typeof props.ref === "function") props.ref(value);
            else if (props.ref) props.ref.current = value;
          }}
          contentEditable={editable}
        />
      )}
    </span>
  );
}

function readSelection(
  input: EditTextHandle | HTMLInputElement | null,
  container: HTMLSpanElement | null
) {
  if (input instanceof HTMLInputElement) {
    if (document.activeElement !== input) return;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    return input.selectionDirection === "backward"
      ? { anchor: end, focus: start }
      : { anchor: start, focus: end };
  }
  const range = window.getSelection();
  if (!range?.anchorNode || !container?.contains(range.anchorNode) || !range.focusNode) return;
  const root = container.querySelector("[contenteditable]");
  if (!root) return;
  const offset = (node: Node, end: number) => {
    const value = document.createRange();
    value.selectNodeContents(root);
    value.setEnd(node, end);
    return value.toString().length;
  };
  return {
    anchor: offset(range.anchorNode, range.anchorOffset),
    focus: offset(range.focusNode, range.focusOffset),
  };
}

function restoreSelection(
  input: EditTextHandle | HTMLInputElement | null,
  container: HTMLSpanElement | null,
  anchor: number,
  focus: number
) {
  if (input instanceof HTMLInputElement) {
    input.setSelectionRange(
      Math.min(anchor, focus),
      Math.max(anchor, focus),
      anchor > focus ? "backward" : "forward"
    );
    return;
  }
  const text = container?.querySelector("[contenteditable]")?.firstChild;
  if (text?.nodeType !== Node.TEXT_NODE) return;
  const length = text.textContent?.length ?? 0;
  window
    .getSelection()
    ?.setBaseAndExtent(text, Math.min(anchor, length), text, Math.min(focus, length));
}
