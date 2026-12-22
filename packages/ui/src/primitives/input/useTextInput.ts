import {
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
  type HTMLAttributes,
} from "react";
import { isCompositionKey } from "./inputKeyDown";

type Control = HTMLInputElement | HTMLTextAreaElement;
type TextProps<T extends Control> = Pick<
  HTMLAttributes<T>,
  "onCompositionStart" | "onCompositionEnd" | "onKeyDown" | "onBlur" | "defaultValue"
> & {
  value?: string | number | readonly string[];
  onChange?: (event: ChangeEvent<T>) => void;
};

/** 预编辑文本只供控件显示。业务 onChange 只接收已确认的输入，onInput 仍跟随浏览器。 */
export function useTextInput<T extends Control>(props: TextProps<T>) {
  const [preview, setPreview] = useState<string | null>(null);
  const composition = useRef<{ before: string; explicit: boolean } | null>(null);
  const last = useRef(String(props.defaultValue ?? ""));
  const trailing = useRef<string | null>(null);

  const end = () => {
    composition.current = null;
    setPreview(null);
  };
  return {
    value: props.value == null ? props.value : (preview ?? props.value),
    onCompositionStart(event: CompositionEvent<T>) {
      trailing.current = null;
      const before = event.currentTarget.value;
      composition.current = { before, explicit: true };
      if (props.value != null) setPreview(before);
      props.onCompositionStart?.(event);
    },
    onChange(event: ChangeEvent<T>) {
      const value = event.currentTarget.value;
      const duplicate = trailing.current === value;
      trailing.current = null;
      if (duplicate) return;
      // 有些键盘只在 input 上标记 isComposing，没有独立的起止事件。
      if (composition.current?.explicit || (event.nativeEvent as InputEvent).isComposing) {
        composition.current ??= { before: String(props.value ?? last.current), explicit: false };
        if (props.value != null) setPreview(value);
        event.stopPropagation();
        return;
      }
      if (composition.current) end();
      last.current = value;
      props.onChange?.(event);
    },
    onCompositionEnd(event: CompositionEvent<T>) {
      const before = composition.current?.before;
      end();
      props.onCompositionEnd?.(event);
      const value = event.currentTarget.value;
      if (before === undefined || value === before) return;
      last.current = trailing.current = value;
      queueMicrotask(() => {
        trailing.current = null;
      });
      // 部分浏览器在 compositionend 前已经派发了最后一个 input，不再产生 change。
      const change: ChangeEvent<T> = Object.create(event, {
        type: { value: "change" },
        target: { value: event.currentTarget },
      });
      props.onChange?.(change);
    },
    onKeyDown(event: KeyboardEvent<T>) {
      if (composition.current || isCompositionKey(event.nativeEvent)) event.stopPropagation();
      else props.onKeyDown?.(event);
    },
    onBlur(event: FocusEvent<T>) {
      // 没有收到 compositionend 就失焦时，保存回调也只能读到上一次确认的文字。
      if (composition.current) {
        event.currentTarget.value = String(props.value ?? composition.current.before);
        end();
      }
      trailing.current = null;
      props.onBlur?.(event);
    },
  };
}
