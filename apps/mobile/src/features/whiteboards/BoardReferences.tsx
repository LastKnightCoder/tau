import { useEffect, useState } from "react";
import { BookOpen, FileText, Link2, Presentation } from "lucide-react";
import {
  placeDocuments,
  SELECT_TOOL_ID,
  type BoardElement,
  type WhiteboardAPI,
} from "@tau/whiteboard";
import { searchAllContent } from "../../services/tauri";
import { useMobileI18n } from "../../services/i18n-react";
import { listWhiteboards, type MobileBoardSession } from "./session";

export function ReferenceFace({ element }: { element: BoardElement }) {
  const { t } = useMobileI18n();
  const Icon =
    element.type === "whiteboard"
      ? Presentation
      : element.type === "webview"
        ? Link2
        : element.type === "excerpt"
          ? BookOpen
          : FileText;
  const body = (
    <div className="bg-surface border-line-1 text-ink-1 size-full overflow-hidden rounded-xl border p-3">
      <div className="flex items-center gap-2">
        <Icon className="text-accent-text shrink-0" size={17} />
        <strong className="truncate">
          {element.title ||
            element.name ||
            element.sourceTitle ||
            element.url ||
            t("whiteboard.docs")}
        </strong>
      </div>
      <div className="text-ink-2 mt-2 text-sm whitespace-pre-wrap">
        {element.quote || element.description || element.url}
      </div>
      {element.note && <p className="mt-2 text-sm">{element.note}</p>}
    </div>
  );
  return element.type === "whiteboard" || element.type === "webview" ? (
    <foreignObject x={element.x} y={element.y} width={element.width} height={element.height}>
      {body}
    </foreignObject>
  ) : (
    body
  );
}

type Option = {
  kind: "card" | "article" | "project-item" | "whiteboard";
  id: number;
  title: string;
  excerpt?: string;
};
export function ReferencePicker({
  session,
  api,
  boards,
  run,
}: {
  session: MobileBoardSession;
  api: WhiteboardAPI;
  boards: boolean;
  run: (action: () => Promise<void>) => void;
}) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Option[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    let stale = false;
    async function search(): Promise<Option[]> {
      if (boards)
        return (await listWhiteboards({ previews: false }))
          .filter(
            row =>
              row.documentId &&
              row.documentId !== session.identity.documentId &&
              row.title.toLowerCase().includes(query.toLowerCase())
          )
          .map(row => ({ kind: "whiteboard", id: row.boardId, title: row.title }));
      if (!query.trim()) return [];
      const results = await searchAllContent({
        query: query.trim(),
        types: ["card", "article", "project-item"],
        pageSize: 40,
      });
      return results.items.flatMap(item => {
        const kind = item.type;
        if (kind !== "card" && kind !== "article" && kind !== "project-item") return [];
        return [
          {
            kind,
            id: item.id,
            title: item.title || item.excerpt.slice(0, 80),
            excerpt: item.excerpt,
          },
        ];
      });
    }
    setError(false);
    const timer = setTimeout(
      () =>
        void search()
          .then(list => {
            if (!stale) setItems(list);
          })
          .catch(() => {
            if (!stale) setError(true);
          }),
      160
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [boards, query, session]);
  async function place(item: Option) {
    const current = api.captureSubmission();
    const entity = await session.referenceEntity(item.kind, item.id);
    if (!current()) throw new Error("目标页面已变化");
    api.setActiveTool(SELECT_TOOL_ID);
    const v = api.viewPort;
    const at = { x: v.minX + v.width / 2, y: v.minY + v.height / 2 };
    if (item.kind !== "whiteboard") {
      placeDocuments(
        api,
        [{ entity, title: item.title, entityRef: { kind: item.kind, id: item.id } }],
        { at, align: "center" }
      );
    } else {
      const id = crypto.randomUUID();
      api.apply({
        type: "insert_node",
        path: [api.children.length],
        node: {
          id,
          type: "whiteboard",
          entity,
          name: item.title,
          description: item.title,
          x: at.x - 130,
          y: at.y - 40,
          width: 260,
          height: 80,
          maxWidth: 520,
          maxHeight: 320,
          resized: false,
        },
      });
      api.select([id]);
    }
  }
  return (
    <>
      <input
        autoFocus={!boards}
        type="search"
        className="bg-page mb-2 h-11 w-full rounded-xl px-3"
        placeholder={t(boards ? "whiteboard.search" : "whiteboard.findSource")}
        value={query}
        onChange={e => setQuery(e.target.value)}
      />
      {items.map(item => (
        <button
          className="active:bg-press flex w-full min-w-0 flex-col justify-center rounded-lg px-3 py-3 text-left"
          key={item.kind + item.id}
          onClick={() => run(() => place(item))}
        >
          <strong className="w-full truncate">{item.title || t("whiteboard.title")}</strong>
          {item.excerpt && <span className="text-ink-2 line-clamp-2 text-sm">{item.excerpt}</span>}
        </button>
      ))}
      {error ? (
        <p role="alert">{t("whiteboard.actionError")}</p>
      ) : (
        !items.length &&
        (boards || query) && <p className="text-ink-3 py-3">{t("whiteboard.noResults")}</p>
      )}
    </>
  );
}
