import { usePageLifecycle } from "../../../router";
import { toast } from "../../../components/toast";
import { useEbooksI18n } from "../i18n";
import { useEffect, useRef, useState } from "react";
import BottomSheet from "../../../components/BottomSheet";
import type { BookAnnotationRecord } from "../../../services/ebooks";
import {
  annotationNotePlainText,
  parseAnnotationNotes,
  editableNoteText,
  textNotePatch,
  PICKABLE_COLORS,
} from "../model";

interface BookNoteSheetProps {
  scope: string;
  open: boolean;
  annotation: BookAnnotationRecord | null;
  onSaveNotes: (
    ann: BookAnnotationRecord,
    patch: ReturnType<typeof textNotePatch>
  ) => Promise<BookAnnotationRecord>;
  onExcerptToDoc?: (ann: BookAnnotationRecord) => void;
  onClose: () => void;
}

export function BookNoteSheet({
  open,
  scope,
  annotation,
  onSaveNotes,
  onExcerptToDoc,
  onClose,
}: BookNoteSheetProps) {
  const { t } = useEbooksI18n();
  const draftKey = JSON.stringify([
    "book-note-draft",
    scope,
    annotation?.id,
    annotation?.createTime,
  ]);
  const [recovered] = useState(() => {
    if (!annotation) return;
    try {
      const data = JSON.parse(localStorage.getItem(draftKey) ?? "null");
      if (
        typeof data?.id === "string" &&
        typeof data.text === "string" &&
        typeof data.saved === "string" &&
        typeof data.notes === "string"
      ) {
        const persisted = parseAnnotationNotes(annotation.notes).find(
          entry => entry.id === data.id
        );
        if ((persisted ? editableNoteText(persisted) : "") === data.text) {
          localStorage.removeItem(draftKey);
          return;
        }
        return data as { owner?: string; id: string; text: string; saved: string; notes: string };
      }
    } catch {
      /* 本机存储不可用时，仍可在面板里重试或复制草稿。 */
    }
  });
  const [target, setTarget] = useState(annotation);
  const current = useRef(
    annotation && recovered ? { ...annotation, notes: recovered.notes } : annotation
  );
  const entries = parseAnnotationNotes(target?.notes ?? "[]");
  const editable = entries.find(entry => editableNoteText(entry) !== null);
  const noteId = useRef(recovered?.id ?? editable?.id ?? crypto.randomUUID());
  const initial = recovered?.saved ?? (editable ? (editableNoteText(editable) ?? "") : "");
  const [draft, setDraft] = useState(recovered?.text ?? initial);
  const value = useRef(draft);
  const saved = useRef(initial);
  const inFlight = useRef(false);
  const [dirty, setDirty] = useState(!!recovered);
  const [closing, setClosing] = useState(false);
  const owner = useRef(crypto.randomUUID());
  const persist = (editing = false) => {
    const changed = inFlight.current || value.current !== saved.current;
    setDirty(changed);
    try {
      const existing = JSON.parse(localStorage.getItem(draftKey) ?? "null");
      if (
        !editing &&
        existing?.owner &&
        existing.owner !== owner.current &&
        existing.owner !== recoveredOwner.current
      )
        return;
      if (!changed) localStorage.removeItem(draftKey);
      else
        localStorage.setItem(
          draftKey,
          JSON.stringify({
            owner: owner.current,
            id: noteId.current,
            text: value.current,
            saved: saved.current,
            notes: JSON.stringify(
              parseAnnotationNotes(current.current?.notes ?? "[]").filter(
                entry => entry.id === noteId.current
              )
            ),
          })
        );
    } catch {
      if (editing) toast.error(t("note.failed"));
    }
  };
  const recoveredOwner = useRef(recovered?.owner);
  const timer = useRef<number | undefined>(undefined);
  const tail = useRef(Promise.resolve(true));
  const save = useRef(onSaveNotes);
  save.current = onSaveNotes;
  const [failed, setFailed] = useState(!!recovered);
  const flush = () => {
    clearTimeout(timer.current);
    tail.current = tail.current.then(async () => {
      const row = current.current;
      const text = value.current;
      if (!row || text === saved.current) {
        setFailed(false);
        return true;
      }
      try {
        inFlight.current = true;
        const next = await save.current(row, textNotePatch(row, noteId.current, text));
        current.current = next;
        setTarget(next);
        saved.current = text;
        inFlight.current = false;
        persist();
        setFailed(false);
        return true;
      } catch {
        inFlight.current = false;
        persist();
        setFailed(true);
        toast.error(t("note.failed"));
        return false;
      }
    });
    return tail.current;
  };
  usePageLifecycle({
    onPause: () => {
      void flush();
    },
    onLeave: () => {
      void flush();
    },
  });
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => {
    const persist = () => {
      void flushRef.current();
    };
    const visibility = () => {
      if (document.hidden) persist();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", persist);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", persist);
      persist();
    };
  }, []);
  const handleChange = (text: string) => {
    setDraft(text);
    value.current = text;
    persist(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), 550);
  };
  const copyAndClose = async () => {
    const text = value.current;
    try {
      await navigator.clipboard.writeText(text);
      await tail.current;
      if (value.current !== text) return;
      clearTimeout(timer.current);
      value.current = saved.current;
      persist();
      onClose();
    } catch {
      toast.error(t("copyFailed"));
    }
  };
  const confirmClose = async () => {
    setClosing(true);
    const ready = (await flush()) && saved.current === value.current;
    if (!ready) setClosing(false);
    return ready;
  };

  const colorSpec = PICKABLE_COLORS.find(c => c.key === annotation?.color) ?? PICKABLE_COLORS[0];

  return (
    <BottomSheet
      open={open && Boolean(annotation)}
      title={t("reader.margin")}
      beforeDismiss={confirmClose}
      onClose={onClose}
    >
      {annotation && (
        <div className="space-y-3 pb-2">
          <div
            className="text-ink-1 border-l-[3px] pl-2.5 text-[13px] leading-relaxed"
            style={{ borderLeftColor: colorSpec.dotColor }}
          >
            {annotation.quoteText || t("note.empty")}
          </div>
          {entries
            .filter(entry => entry.id !== noteId.current)
            .map(entry => (
              <div key={entry.id} className="text-ink-2 whitespace-pre-wrap">
                {annotationNotePlainText(JSON.stringify([entry])) || t("note.rich")}
              </div>
            ))}
          {failed && (
            <div className="flex justify-between">
              <button type="button" onClick={() => void flush()}>
                {t("note.retry")}
              </button>
              <button type="button" onClick={() => void copyAndClose()}>
                {t("note.copyDraft")}
              </button>
            </div>
          )}
          <textarea
            disabled={closing}
            rows={4}
            autoFocus
            value={draft}
            onChange={e => handleChange(e.target.value)}
            placeholder={t("note.placeholder")}
            className="border-line-1 bg-surface text-ink-1 focus:border-accent w-full resize-none rounded-xl border p-3 text-[14px] leading-relaxed outline-none"
          />
          <div className="flex items-center justify-between gap-2 text-[12px]">
            {dirty ? (
              <button
                type="button"
                disabled={closing}
                onClick={async () => {
                  if (await confirmClose()) onClose();
                }}
              >
                {t("note.close")}
              </button>
            ) : (
              <span className="text-ink-3">{t("note.saved")}</span>
            )}
            {onExcerptToDoc && (
              <button
                type="button"
                onClick={async () => {
                  if (!(await flush()) || saved.current !== value.current) return;
                  onExcerptToDoc(current.current ?? annotation);
                  onClose();
                }}
                className="text-accent-text font-semibold"
              >
                {t("note.excerpt")}
              </button>
            )}
          </div>
        </div>
      )}
    </BottomSheet>
  );
}
