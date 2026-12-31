import { Input } from "@tau/ui";
import { mediaT } from "../i18n";
import { useRef, useEffect, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import type {
  MediaNoteDeleteImpact,
  MediaNoteEntry,
  MediaWatchStatus,
} from "../../../services/mediaNotes";
import { getMediaNoteDeleteImpact } from "../../../services/mediaNotes";
import { watchStatusLabel } from "../model";
import { AdaptiveDrawerSheet } from "./AdaptiveDrawerSheet";
import { useWindowClass } from "../../../router/windowClass";
import MobileConfirmDialog from "../../../components/MobileConfirmDialog";
import { toast } from "../../../components/toast";

function statusDotClass(status: MediaWatchStatus): string {
  switch (status) {
    case "watching":
      return "bg-accent";
    case "done":
      return "bg-tag-2";
    case "archived":
      return "bg-ink-3";
    case "unwatched":
    default:
      return "bg-ink-3/60";
  }
}

export function MediaDetailMetaPill(props: { entry: MediaNoteEntry; onClick: () => void }) {
  const { entry, onClick } = props;
  const statusText = watchStatusLabel(entry.watchStatus, entry.kind);
  const tagCount = entry.tags.length;

  return (
    <button
      type="button"
      onClick={onClick}
      className="bg-surface border-line-1 text-ink-1 active:bg-press inline-flex h-8 max-w-[168px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-semibold"
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(entry.watchStatus)}`} />
      <span className="truncate">
        {statusText}
        {tagCount > 0 ? mediaT("tags.count", { value: tagCount }) : ""}
      </span>
      <ChevronDown size={13} className="text-ink-3 shrink-0" />
    </button>
  );
}

interface MediaMetaSheetProps {
  onRelink?: () => void;
  download?: { label: string; onClick: () => void; disabled?: boolean };
  open: boolean;
  entry: MediaNoteEntry;
  onClose: () => void;
  onUpdateMeta: (patch: {
    title?: string;
    author?: string;
    venue?: string;
    memo?: string;
    addTags?: string[];
    removeTags?: string[];
    watchStatus?: MediaWatchStatus | "unarchive";
  }) => Promise<void>;
  onOpenProject: (projectId: number) => void;
  onDelete: () => Promise<void>;
}

export function MediaMetaSheet(props: MediaMetaSheetProps) {
  const { open, entry, onClose, onUpdateMeta, onOpenProject, onDelete } = props;

  const windowClass = useWindowClass();
  const isCompact = windowClass === "compact";

  type Draft = Partial<Pick<MediaNoteEntry, "title" | "author" | "venue" | "memo">>;
  const [draft, setDraft] = useState<Draft>({});
  const { title, author, venue, memo } = { ...entry, ...draft };
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [tagPreview, setTagPreview] = useState<string[] | null>(null);
  const tags = tagPreview ?? entry.tags;
  const tagBusy = useRef(false);
  const [newTag, setNewTag] = useState("");
  const [saving, setSaving] = useState(false);

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteImpact, setDeleteImpact] = useState<MediaNoteDeleteImpact | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft({});
    setDetailsExpanded(false);
    setTagPreview(null);
    setNewTag("");
  }, [open, entry.key]);

  const statusChoices: Array<{ value: MediaWatchStatus; label: string }> = [
    { value: "unwatched", label: watchStatusLabel("unwatched", entry.kind) },
    { value: "watching", label: watchStatusLabel("watching", entry.kind) },
    { value: "done", label: watchStatusLabel("done", entry.kind) },
  ];

  const handleStatusChange = async (next: MediaWatchStatus | "unarchive") => {
    try {
      await onUpdateMeta({ watchStatus: next });
    } catch {
      toast({ type: "error", text: mediaT("status.failed") });
    }
  };

  const handleAddTag = async () => {
    const cleaned = newTag
      .trim()
      .split("/")
      .map(s => s.trim())
      .filter(Boolean)
      .join("/");
    if (!cleaned) return;
    if (tags.includes(cleaned)) {
      setNewTag("");
      return;
    }
    const nextTags = [...tags, cleaned];
    if (tagBusy.current) return;
    tagBusy.current = true;
    setTagPreview(nextTags);
    setNewTag("");
    try {
      await onUpdateMeta({ addTags: [cleaned] });
    } catch {
      setNewTag(prev => prev || cleaned);
      toast({ type: "error", text: mediaT("tags.failed") });
    } finally {
      tagBusy.current = false;
      setTagPreview(null);
    }
  };

  const handleRemoveTag = async (target: string) => {
    const nextTags = tags.filter(t => t !== target);
    if (tagBusy.current) return;
    tagBusy.current = true;
    setTagPreview(nextTags);
    try {
      await onUpdateMeta({ removeTags: [target] });
    } catch {
      toast({ type: "error", text: mediaT("tags.removeFailed") });
    } finally {
      tagBusy.current = false;
      setTagPreview(null);
    }
  };

  const handleSaveFields = async () => {
    const nextTitle = title.trim();
    if (!nextTitle) {
      toast({ type: "warning", text: mediaT("title.required") });
      return;
    }
    setSaving(true);
    try {
      if (Object.keys(draft).length)
        await onUpdateMeta(
          Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, value.trim()]))
        );
      toast({ type: "success", text: mediaT("meta.updated") });
      onClose();
    } catch {
      toast({ type: "error", text: mediaT("save.failed") });
    } finally {
      setSaving(false);
    }
  };

  const handleRequestDelete = async () => {
    try {
      const impact = await getMediaNoteDeleteImpact([{ kind: entry.kind, id: entry.id }]);
      setDeleteImpact(impact);
      setConfirmDeleteOpen(true);
    } catch {
      toast({ type: "error", text: mediaT("delete.impactFailed") });
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await onDelete();
      setConfirmDeleteOpen(false);
      onClose();
    } catch {
      toast({ type: "error", text: mediaT("delete.failed") });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <AdaptiveDrawerSheet open={open} title={mediaT("meta.title")} onClose={onClose}>
        <div className="space-y-5">
          {/* 状态切换 */}
          <div className="space-y-2">
            <div className="text-ink-3 text-[12px] font-semibold">{mediaT("meta.progress")}</div>
            <div className="grid grid-cols-3 gap-2">
              {statusChoices.map(opt => {
                const active = entry.watchStatus === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => void handleStatusChange(opt.value)}
                    className={`rounded-xl py-2 text-[13px] font-semibold transition-colors ${
                      active
                        ? "bg-accent-soft text-accent-text"
                        : "bg-hover text-ink-2 active:bg-press"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() =>
                void handleStatusChange(entry.watchStatus === "archived" ? "unarchive" : "archived")
              }
              className="bg-hover text-ink-2 active:bg-press flex w-full items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-medium"
            >
              {entry.watchStatus === "archived" ? (
                <>
                  <ArchiveRestore size={14} />
                  <span>{mediaT("meta.restore")}</span>
                </>
              ) : (
                <>
                  <Archive size={14} />
                  <span>{mediaT("meta.archive")}</span>
                </>
              )}
            </button>
          </div>

          {/* 标签 */}
          <div className="space-y-2">
            <div className="text-ink-3 text-[12px] font-semibold">{mediaT("tags")}</div>
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {tags.map(tag => (
                  <span
                    key={tag}
                    className="bg-accent-soft text-accent-text inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium"
                  >
                    <span>#{tag}</span>
                    <button
                      type="button"
                      onClick={() => void handleRemoveTag(tag)}
                      className="opacity-70 hover:opacity-100"
                      aria-label={mediaT("tags.remove", { value: tag })}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="flex items-center gap-2">
              <Input
                data-unstyled
                type="text"
                value={newTag}
                onChange={e => setNewTag(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddTag();
                  }
                }}
                placeholder={mediaT("tags.hint")}
                className="border-line-1 bg-hover text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 rounded-xl border px-3 py-2 text-[13px] outline-none"
              />
              <button
                type="button"
                onClick={() => void handleAddTag()}
                className="bg-accent-soft text-accent-text grid h-9 w-9 shrink-0 place-items-center rounded-xl"
                aria-label={mediaT("tags.add")}
              >
                <Plus size={16} />
              </button>
            </div>
          </div>

          {/* 所属项目 */}
          {entry.linkedProjects.length > 0 && (
            <div className="space-y-2">
              <div className="text-ink-3 text-[12px] font-semibold">{mediaT("projects")}</div>
              <div className="flex flex-wrap gap-1.5">
                {entry.linkedProjects.map(project => (
                  <button
                    key={`${project.id}-${project.itemId}`}
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenProject(project.id);
                    }}
                    className="bg-tag-3-soft text-tag-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-semibold"
                  >
                    <FolderOpen size={12} />
                    <span>{project.title}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 基础信息：平板右侧抽屉常驻展开，手机端默认收起让首屏完整露出全部操作 */}
          <div className="space-y-3">
            {isCompact ? (
              <button
                type="button"
                onClick={() => setDetailsExpanded(prev => !prev)}
                className="bg-hover text-ink-1 active:bg-press flex w-full items-center justify-between rounded-xl px-3.5 py-2.5 text-[13.5px] font-semibold"
              >
                <span className="inline-flex items-center gap-2">
                  <Pencil size={14} className="text-ink-2" />
                  <span>{mediaT("details.edit")}</span>
                </span>
                {detailsExpanded ? (
                  <ChevronUp size={16} className="text-ink-3" />
                ) : (
                  <ChevronDown size={16} className="text-ink-3" />
                )}
              </button>
            ) : (
              <div className="text-ink-3 text-[12px] font-semibold">{mediaT("details")}</div>
            )}

            {(!isCompact || detailsExpanded) && (
              <>
                <div className="space-y-1">
                  <label className="text-ink-2 block text-[11.5px]">{mediaT("title")}</label>
                  <input
                    type="text"
                    value={title}
                    onChange={e => setDraft({ ...draft, title: e.target.value })}
                    className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2 text-[14px] outline-none"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label className="text-ink-2 block text-[11.5px]">{mediaT("author")}</label>
                    <input
                      type="text"
                      value={author}
                      onChange={e => setDraft({ ...draft, author: e.target.value })}
                      className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2 text-[13.5px] outline-none"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-ink-2 block text-[11.5px]">{mediaT("venue")}</label>
                    <input
                      type="text"
                      value={venue}
                      onChange={e => setDraft({ ...draft, venue: e.target.value })}
                      className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2 text-[13.5px] outline-none"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label className="text-ink-2 block text-[11.5px]">{mediaT("memo")}</label>
                  <textarea
                    rows={2}
                    value={memo}
                    onChange={e => setDraft({ ...draft, memo: e.target.value })}
                    className="border-line-1 bg-hover text-ink-1 w-full resize-none rounded-xl border px-3 py-2 text-[13.5px] outline-none"
                  />
                </div>
              </>
            )}
          </div>

          {props.onRelink && (
            <button
              type="button"
              className="text-accent-text bg-accent-soft active:bg-press w-full rounded-xl px-4 py-2.5 text-sm font-semibold"
              onClick={props.onRelink}
            >
              {mediaT("relink.action")}
            </button>
          )}
          {props.download && (
            <button
              type="button"
              className="text-accent-text bg-accent-soft w-full rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-60"
              onClick={props.download.onClick}
              disabled={props.download.disabled}
            >
              {props.download.label}
            </button>
          )}
          <div className="flex items-center gap-2.5 pt-1">
            {(!isCompact || detailsExpanded) && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveFields()}
                className="bg-accent text-ink-inverse flex-1 rounded-xl py-2.5 text-[14px] font-semibold disabled:opacity-55"
              >
                {saving ? mediaT("meta.saving") : mediaT("meta.save")}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleRequestDelete()}
              className={`bg-tag-5-soft text-tag-5 inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-[14px] font-semibold ${
                isCompact && !detailsExpanded ? "w-full" : ""
              }`}
            >
              <Trash2 size={15} />
              <span>{mediaT("delete")}</span>
            </button>
          </div>
        </div>
      </AdaptiveDrawerSheet>

      <MobileConfirmDialog
        open={confirmDeleteOpen}
        title={mediaT("delete.title")}
        description={
          deleteImpact
            ? mediaT("delete.details", {
                value: deleteImpact.noteCount,
                projects: deleteImpact.linkedProjectCount,
              })
            : mediaT("delete.warning")
        }
        confirmText={deleting ? mediaT("deleting") : mediaT("delete.confirm")}
        danger
        loading={deleting}
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
