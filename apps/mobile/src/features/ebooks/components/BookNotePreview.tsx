import { memo } from "react";
import { Editor } from "@tau/editor";
import { cn } from "@tau/ui";
import type { BookAnnotationRecord } from "../../../services/ebooks";
import { useMobileContentKit } from "../../../services/editorKit";
import { useEbooksI18n } from "../i18n";
import { editableNoteText, parseAnnotationNotes, PICKABLE_COLORS } from "../model";

export const BookNotePreview = memo(function BookNotePreview({
  notes,
  editingId,
}: {
  notes: string;
  editingId?: string;
}) {
  const { t } = useEbooksI18n();
  const kit = useMobileContentKit("read", "compact");
  return parseAnnotationNotes(notes).map(entry => {
    if (entry.id === editingId) return null;
    const text = typeof entry.note === "string" ? entry.note : editableNoteText(entry);
    if (text !== null || !Array.isArray(entry.note)) {
      return (
        <div key={entry.id} className="wrap-anywhere whitespace-pre-wrap">
          {text || t("note.rich")}
        </div>
      );
    }
    return (
      <div key={entry.id} className="min-w-0 overflow-x-auto">
        <Editor
          key={JSON.stringify(entry.note)}
          kit={kit}
          initValue={entry.note}
          readonly
          showDragHandle={false}
          className="min-w-0 wrap-anywhere [--block-distance:0.65em]"
        />
      </div>
    );
  });
});

export function BookMarginNote({
  annotation,
  top,
  onEdit,
}: {
  annotation: BookAnnotationRecord;
  top?: number;
  onEdit: (id: number) => void;
}) {
  const { t } = useEbooksI18n();
  const color = PICKABLE_COLORS.find(c => c.key === annotation.color) ?? PICKABLE_COLORS[0];
  return (
    <div
      style={top === undefined ? undefined : { top: Math.max(0, top - 28) }}
      className={cn(
        "border-line-1 bg-surface shadow-card flex flex-col gap-1 rounded-xl border p-2.5",
        top === undefined ? "relative" : "absolute inset-x-0"
      )}
    >
      <div
        className="text-ink-2 line-clamp-2 border-l-2 pl-2 text-[11px]"
        style={{ borderLeftColor: color.dotColor }}
      >
        {annotation.quoteText}
      </div>
      <div
        inert
        className={cn(
          "text-ink-1 space-y-1 text-[12.5px] leading-snug",
          top !== undefined && "max-h-11 overflow-hidden"
        )}
      >
        <BookNotePreview notes={annotation.notes} />
      </div>
      <button
        type="button"
        aria-label={annotation.quoteText || t("reading.writeNote")}
        onClick={() => onEdit(annotation.id)}
        className="absolute inset-0 rounded-xl"
      />
    </div>
  );
}
