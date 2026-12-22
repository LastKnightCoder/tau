/**
 * Textarea —— 多行文本输入（与 Input 同形）。
 *
 * 与 Input 共用形制语言（surface + line-1 + focus ring）；差异只有三点：
 * 多行布局、纵向起始对齐、maxLength 传值时右下角自动出计数器
 * （超限转 danger——超限即不可再输，计数是唯一提示，安静而确定）。
 * 错误态同样走原生 aria-invalid（视觉与读屏同源），文案归 Field 体系。
 */

import { useState, type ComponentProps } from "react";
import { cn } from "../../cn";
import { useTextInput } from "./useTextInput";

export interface TextareaProps extends ComponentProps<"textarea"> {
  /** 直接渲染原生控件，样式和布局由调用方提供。 */
  "data-unstyled"?: boolean;
  /** 传值即在右下角渲染计数器（n / maxLength，超限转 danger） */
  maxLength?: number;
}

export function Textarea({
  "data-unstyled": unstyled,
  className,
  onChange,
  defaultValue,
  maxLength,
  rows,
  ...props
}: TextareaProps) {
  const [mirror, setMirror] = useState(() => String(defaultValue ?? "").length);
  const input = useTextInput<HTMLTextAreaElement>({
    ...props,
    defaultValue,
    onChange(event) {
      if (!unstyled && props.value === undefined) setMirror(event.currentTarget.value.length);
      onChange?.(event);
    },
  });
  const control = (
    <textarea
      {...props}
      {...input}
      rows={rows ?? (unstyled ? undefined : 3)}
      maxLength={maxLength}
      defaultValue={defaultValue}
      className={
        unstyled
          ? className
          : cn(
              "text-ink-1 placeholder:text-ink-3 min-h-16 min-w-0 flex-1 resize-none bg-transparent",
              "text-[13px] leading-[1.65] outline-none",
              "read-only:text-ink-2 read-only:cursor-default",
              "selection:bg-selected",
              className
            )
      }
    />
  );
  if (unstyled) return control;

  const length = props.value !== undefined ? String(input.value).length : mirror;
  return (
    <div
      data-disabled={props.disabled || undefined}
      className={cn(
        "border-line-1 bg-surface group/textarea flex items-start gap-2",
        "rounded-tau-sm ease-tau-out w-full border transition-[border-color,box-shadow] duration-[160ms]",
        "hover:not-focus-within:border-ink-3/50 focus-within:border-accent focus-within:shadow-[var(--tau-focus-ring)]",
        "has-[[aria-invalid=true]]:border-danger has-[[aria-invalid=true]:hover]:border-danger",
        "has-[[aria-invalid=true]]:focus-within:border-danger",
        "has-[[aria-invalid=true]]:focus-within:shadow-[0_0_0_3px_var(--tau-danger-soft)]",
        "has-[textarea:read-only]:border-line-1 has-[textarea:read-only]:hover:border-line-1",
        "has-[textarea:read-only]:focus-within:border-line-1 has-[textarea:read-only]:focus-within:shadow-none",
        "data-[disabled]:pointer-events-none data-[disabled]:opacity-55",
        "p-2"
      )}
    >
      {control}
      {maxLength !== undefined && (
        <span
          aria-hidden
          className={cn(
            "text-ink-3 self-end px-0.5 pb-0.5 text-[11px] tabular-nums",
            length >= maxLength && "text-danger"
          )}
        >
          {length} / {maxLength}
        </span>
      )}
    </div>
  );
}
