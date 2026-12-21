/**
 * 标签选择器（Popover）：搜索 / 多选 / 新建 + 单个标签的重命名、改色与清理（二级视图）。
 * 列表按使用次数排序（rankTags）；键盘 ↑↓ 选择、↵ 切换或创建、输入为空时 ⌫ 摘掉最后一个。
 * 条目上的标签编辑与输入条的「# 标签」按钮共用本件；TagManagePanel 同时复用于侧栏日记标签浮层。
 */

import { useDiaryI18n } from "../i18n";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Check, ChevronLeft, Eraser, Hash, MoreHorizontal, Plus } from "lucide-react";
import {
  Input,
  ConfirmDialog,
  IconButton,
  Popover,
  TAG_COLORS,
  cn,
  type PopoverProps,
  type TagColor,
} from "@tau/ui";
import { normalizeTagName, type DiaryTag } from "../model";
import { TagDot } from "./bits";

export interface TagPickerProps {
  trigger: ReactElement;
  selected: string[];
  onChange: (next: string[]) => void;
  /** 已按使用次数排好的标签（rankTags） */
  tags: DiaryTag[];
  counts: Map<string, number>;
  onRename: (name: string, nextName: string) => Promise<void> | void;
  onRecolor: (name: string, color: TagColor) => void;
  onClear: (name: string) => void;
  placement?: PopoverProps["placement"];
}

export function TagPicker({
  trigger,
  placement = "bottom-start",
  onClear,
  ...rest
}: TagPickerProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      trigger={trigger}
      open={open}
      onOpenChange={setOpen}
      placement={placement}
      arrow={false}
      className="w-[268px]"
    >
      {open && (
        <TagPickerPanel
          {...rest}
          onClear={name => {
            setOpen(false);
            onClear(name);
          }}
        />
      )}
    </Popover>
  );
}

function TagPickerPanel({
  selected,
  onChange,
  tags,
  counts,
  onRename,
  onRecolor,
  onClear,
}: Omit<TagPickerProps, "trigger" | "placement">) {
  const { t, locale } = useDiaryI18n();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [managing, setManaging] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const wasManagingRef = useRef(false);

  const q = query.trim();
  const list = useMemo(
    () => tags.filter(t => t.name.toLowerCase().includes(q.toLowerCase())),
    [tags, q]
  );
  const creatable = q && !tags.some(t => t.name === q) ? q : null;
  const total = list.length + (creatable ? 1 : 0);

  const toggle = (name: string) =>
    onChange(selected.includes(name) ? selected.filter(t => t !== name) : [...selected, name]);
  const create = (name: string) => {
    setQuery("");
    setHighlight(0);
    if (!selected.includes(name)) onChange([...selected, name]);
  };

  const managed = managing ? tags.find(t => t.name === managing) : null;

  // 从二级管理页返回列表时把焦点还给搜索框，保证键盘 ↑↓ / Esc 连续可用
  useEffect(() => {
    if (managed) {
      wasManagingRef.current = true;
    } else if (wasManagingRef.current) {
      wasManagingRef.current = false;
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [managed]);

  if (managed)
    return (
      <TagManagePanel
        tag={managed}
        count={counts.get(managed.name) ?? 0}
        tags={tags}
        counts={counts}
        onBack={() => setManaging(null)}
        onRename={async (from, to) => {
          const target = normalizeTagName(to);
          setManaging(target);
          try {
            await onRename(from, target);
          } catch (error) {
            setManaging(from);
            throw error;
          }
        }}
        onRecolor={color => onRecolor(managed.name, color)}
        onClear={() => onClear(managed.name)}
      />
    );

  return (
    <div className="p-1.5">
      <label className="bg-hover rounded-tau-sm mb-1.5 flex h-8 items-center gap-2 px-2.5">
        <Hash className="text-ink-3 size-[14px] shrink-0" strokeWidth={1.75} />
        <Input
          data-unstyled
          ref={searchInputRef}
          data-autofocus
          value={query}
          placeholder={t("tag.search")}
          onChange={e => {
            setQuery(e.target.value);
            setHighlight(0);
          }}
          onKeyDown={e => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              setHighlight(h => (total ? (h + step + total) % total : 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (highlight < list.length) toggle(list[highlight].name);
              else if (creatable) create(creatable);
            } else if (e.key === "Backspace" && !query && selected.length) {
              onChange(selected.slice(0, -1));
            }
          }}
          className="text-tau-body placeholder:text-ink-3 min-w-0 flex-1 bg-transparent outline-none"
        />
      </label>
      <div role="listbox" aria-multiselectable className="max-h-[280px] overflow-y-auto">
        {list.map((tag, i) => (
          <div
            key={tag.name}
            role="option"
            aria-selected={selected.includes(tag.name)}
            onMouseEnter={() => setHighlight(i)}
            onClick={() => toggle(tag.name)}
            className={cn(
              "group/row text-tau-body flex h-8 cursor-pointer items-center gap-2.5 rounded-[8px] pl-2 pr-1",
              i === highlight && "bg-hover"
            )}
          >
            <span className="text-accent-text grid size-4 shrink-0 place-items-center">
              {selected.includes(tag.name) && <Check className="size-[14px]" strokeWidth={2.2} />}
            </span>
            <TagDot color={tag.color} />
            <span className="min-w-0 flex-1 truncate">{tag.name}</span>
            <span className="text-tau-sm text-ink-3 tabular-nums">
              {(counts.get(tag.name) ?? 0).toLocaleString(locale)}
            </span>
            {/* 固定槽位原位淡入：悬停不改变行宽（PREFERENCES） */}
            <IconButton
              title={t("tag.manage")}
              className="size-6 rounded-[7px] opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
              onClick={e => {
                e.stopPropagation();
                setManaging(tag.name);
              }}
            >
              <MoreHorizontal className="size-[14px]" strokeWidth={1.75} />
            </IconButton>
          </div>
        ))}
        {creatable && (
          <div
            role="option"
            aria-selected={false}
            onMouseEnter={() => setHighlight(list.length)}
            onClick={() => create(creatable)}
            className={cn(
              "text-tau-body text-accent-text flex h-8 cursor-pointer items-center gap-2.5 rounded-[8px] px-2",
              highlight === list.length && "bg-hover"
            )}
          >
            <Plus className="size-[14px] shrink-0" strokeWidth={1.75} />
            <span className="truncate">{t("tag.create", { name: creatable })}</span>
          </div>
        )}
        {!total && <p className="text-tau-meta text-ink-3 px-2 py-2.5">{t("tag.empty")}</p>}
      </div>
      <div className="text-tau-sm text-ink-3 mt-1.5 flex items-center gap-3 px-2 pt-1.5 pb-0.5">
        <span>{t("tag.selectKey")}</span>
        <span>{t("tag.addKey")}</span>
        {selected.length > 0 && (
          <button
            type="button"
            className="text-accent-text ml-auto hover:underline"
            onClick={() => onChange([])}
          >
            {t("tag.clearSelected")}
          </button>
        )}
      </div>
    </div>
  );
}

export interface TagManagePanelProps {
  tag: DiaryTag;
  count: number;
  tags: DiaryTag[];
  counts: Map<string, number>;
  /** 传入时在左上角显示返回按钮（TagPicker 二级页使用；侧栏独立浮层省略） */
  onBack?: () => void;
  onRename: (name: string, nextName: string) => Promise<void> | void;
  onRecolor: (color: TagColor) => void;
  onClear: () => void;
}

/** 轻量标签编辑面板（原位改名 / 撞名合并提示 / 七色圆点 / 清理），侧栏与 TagPicker 共用 */
export function TagManagePanel({
  tag,
  count,
  tags,
  counts,
  onBack,
  onRename,
  onRecolor,
  onClear,
}: TagManagePanelProps) {
  const { t, locale } = useDiaryI18n();
  const [draft, setDraft] = useState(tag.name);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(tag.name);
  }, [tag.name]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [tag.name]);

  const normalized = normalizeTagName(draft);
  const dirty = draft !== tag.name;
  const empty = dirty && !normalized;
  const existing =
    normalized && normalized !== tag.name ? tags.find(item => item.name === normalized) : null;
  const existingCount = existing ? (counts.get(existing.name) ?? 0) : 0;
  const merging = Boolean(existing);
  const canSubmit = Boolean(normalized && normalized !== tag.name) && !saving;

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    try {
      await onRename(tag.name, normalized);
    } catch {
      // 调用方已弹出错误提示，保留输入内容以便用户重试
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-2.5">
      <div className="mb-2.5 flex items-center gap-1.5">
        {onBack && (
          <IconButton title={t("back")} className="size-6 rounded-[7px]" onClick={onBack}>
            <ChevronLeft className="size-[14px]" strokeWidth={1.75} />
          </IconButton>
        )}
        <span className="text-tau-meta text-ink-2 font-medium">{t("tag.manage")}</span>
        <span className="text-tau-sm text-ink-3 ml-auto tabular-nums">
          {t("summary.count", { count, amount: count.toLocaleString(locale) })}
        </span>
      </div>

      <div
        className={cn(
          "bg-surface flex h-[34px] items-center gap-2 rounded-[9px] border pr-1.5 pl-2.5 transition-[border-color,box-shadow] duration-[150ms]",
          empty
            ? "border-danger"
            : merging
              ? "border-warn focus-within:shadow-[var(--tau-focus-ring)]"
              : "border-line-1 focus-within:border-accent focus-within:shadow-[var(--tau-focus-ring)]"
        )}
      >
        <TagDot color={tag.color} />
        <Input
          data-unstyled
          ref={inputRef}
          data-autofocus
          value={draft}
          disabled={saving}
          aria-label={t("tag.nameLabel")}
          placeholder={t("tag.namePlaceholder")}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter") {
              e.preventDefault();
              void submit();
            } else if (e.key === "Escape") {
              if (draft !== tag.name) {
                e.preventDefault();
                e.stopPropagation();
                setDraft(tag.name);
              } else if (onBack) {
                e.preventDefault();
                e.stopPropagation();
                onBack();
              }
            }
          }}
          className="text-tau-body text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent font-medium outline-none"
        />
        {canSubmit && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void submit()}
            className={cn(
              "text-tau-sm text-ink-inverse h-[22px] shrink-0 cursor-pointer rounded-[6px] px-2 font-medium transition-colors disabled:opacity-40",
              merging ? "bg-warn hover:brightness-95" : "bg-accent hover:bg-accent-hover"
            )}
          >
            {t(merging ? "tag.merge" : "tag.save")}
          </button>
        )}
      </div>

      {empty ? (
        <p className="bg-danger-soft text-danger text-tau-sm mt-2 rounded-[8px] px-2.5 py-1.5 leading-[1.45]">
          {t("tag.nameEmpty")}
        </p>
      ) : merging ? (
        <p className="bg-warn-soft text-ink-1 text-tau-sm mt-2 rounded-[8px] px-2.5 py-1.5 leading-[1.45]">
          {t("tag.mergeHint", {
            name: normalized,
            count: existingCount,
            amount: existingCount.toLocaleString(locale),
          })}
        </p>
      ) : canSubmit ? (
        <p className="text-tau-sm text-ink-3 mt-1.5 px-0.5">
          {count > 0
            ? t("tag.renameHint", { count, amount: count.toLocaleString(locale) })
            : t("tag.renameHintEmpty")}
        </p>
      ) : null}

      <div className="text-tau-tiny text-ink-3 mt-3 mb-1.5 px-0.5">{t("tag.colors")}</div>
      <ColorRow value={tag.color} onChange={onRecolor} />

      <div className="bg-line-2 my-2.5 h-px" />
      <button
        type="button"
        onClick={onClear}
        className="text-tau-body text-danger hover:bg-danger-soft flex h-8 w-full cursor-pointer items-center gap-2 rounded-[8px] px-2"
      >
        <Eraser className="size-[14px]" strokeWidth={1.75} />
        {t("tag.clearMenu")}
      </button>
    </div>
  );
}

/** 七色圆点行：选中态外圈描边 + 勾 */
export function ColorRow({
  value,
  onChange,
}: {
  value: TagColor;
  onChange: (c: TagColor) => void;
}) {
  const { t } = useDiaryI18n();
  return (
    <div role="radiogroup" aria-label={t("tag.colorLabel")} className="flex gap-2 px-1">
      {TAG_COLORS.map(color => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={value === color}
          aria-label={t(`color.${color}`)}
          title={t(`color.${color}`)}
          onClick={() => onChange(color)}
          className={cn(
            "ring-offset-surface grid size-5 place-items-center rounded-full ring-offset-2 focus-visible:shadow-[var(--tau-focus-ring)]",
            value === color && "ring-[1.5px] ring-current"
          )}
        >
          <TagDot color={color} className="size-5" />
        </button>
      ))}
    </div>
  );
}

/** 清理标签确认：从所有条目上摘除并删出标签库，条目本身不动 */
export function ClearTagDialog({
  name,
  count,
  onOpenChange,
  onConfirm,
}: {
  name: string | null;
  count: number;
  onOpenChange: (open: boolean) => void;
  onConfirm: (name: string) => Promise<unknown>;
}) {
  const { t, locale } = useDiaryI18n();
  return (
    <ConfirmDialog
      open={name != null}
      onOpenChange={onOpenChange}
      title={t("tag.clearTitle")}
      context={name ?? undefined}
      description={t("tag.clearDescription")}
      impact={
        count ? t("tag.clearImpact", { count, amount: count.toLocaleString(locale) }) : undefined
      }
      confirmText={t("tag.clearConfirm")}
      danger
      onConfirm={() => (name ? onConfirm(name) : undefined)}
    />
  );
}
