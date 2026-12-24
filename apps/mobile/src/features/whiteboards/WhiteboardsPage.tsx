import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Plus, Presentation, Search } from "lucide-react";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { useNavigator, usePageLifecycle } from "../../router";
import { useMobileI18n } from "../../services/i18n-react";
import { listWhiteboards, createWhiteboard, type BoardEntry } from "./session";
import { captureContentWriteContext } from "../../services/content-write-context";
import { registerReplicaReader } from "../../services/contentWriteCoordinator";

export default function WhiteboardsPage() {
  const nav = useNavigator();
  const { t } = useMobileI18n();
  const [boards, setBoards] = useState<BoardEntry[]>();
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const invalidate = useCallback(() => ++sequence.current, []);
  const refresh = useCallback(() => {
    const ticket = invalidate();
    void listWhiteboards()
      .then(data => {
        if (ticket === sequence.current) {
          setBoards(data);
          setFailed(false);
        }
      })
      .catch(() => {
        if (ticket === sequence.current) setFailed(true);
      });
  }, [invalidate]);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void captureContentWriteContext()
      .then(context => {
        if (!disposed) off = registerReplicaReader(context, refresh);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      invalidate();
      off?.();
    };
  }, [refresh, invalidate]);
  usePageLifecycle({ onResume: refresh });
  const show = (id: string) => nav.push("whiteboard", { kind: "document", id });
  const filtered = boards?.filter(b => b.title.toLowerCase().includes(search.trim().toLowerCase()));
  const create = async (form: HTMLFormElement) => {
    if (pending) return;
    setPending(true);
    try {
      const id = await createWhiteboard(
        String(new FormData(form).get("title") ?? "").trim() || t("whiteboard.title"),
        t("whiteboard.first")
      );
      setCreating(false);
      refresh();
      show(id);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="bg-page text-ink-1 flex h-full min-h-0 flex-col">
      <PageHeader
        title={t("feature.whiteboards")}
        onBack={() => nav.goBack("ui")}
        actions={
          <PageHeaderButton
            aria-label={t("whiteboard.new")}
            disabled={pending}
            icon={<Plus size={22} />}
            onClick={() => setCreating(!creating)}
          />
        }
      />
      <div className="flex-1 overflow-auto px-4 pb-8">
        {creating ? (
          <form
            className="mb-4 flex items-center gap-3"
            onSubmit={e => {
              e.preventDefault();
              void create(e.currentTarget);
            }}
          >
            <input
              name="title"
              autoFocus
              maxLength={120}
              aria-label={t("whiteboard.name")}
              placeholder={t("whiteboard.name")}
              className="bg-surface h-11 min-w-0 flex-1 rounded-xl px-3"
            />
            <button disabled={pending} className="text-accent-text h-11 font-semibold">
              {t("whiteboard.create")}
            </button>
          </form>
        ) : (
          <label className="bg-surface text-ink-3 mb-4 flex h-11 items-center gap-2 rounded-xl px-3">
            <Search size={18} />
            <input
              type="search"
              aria-label={t("whiteboard.search")}
              className="text-ink-1 h-full min-w-0 grow bg-transparent"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder={t("whiteboard.search")}
            />
          </label>
        )}
        {failed && (
          <div role="alert" className="text-ink-2 py-5">
            {t("whiteboard.failed")}{" "}
            <button onClick={refresh} className="text-accent-text">
              {t("whiteboard.retry")}
            </button>
          </div>
        )}
        {!failed && filtered?.length === 0 && (
          <div className="text-ink-3 py-16 text-center">
            {t(boards?.length ? "whiteboard.noResults" : "whiteboard.empty")}
          </div>
        )}
        <div
          className="grid gap-x-6"
          style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%, 310px),1fr))" }}
        >
          {filtered?.map(b => (
            <button
              type="button"
              key={b.boardId}
              disabled={!b.documentId}
              onClick={() => b.documentId && show(b.documentId)}
              className="border-line-1 active:bg-press flex min-w-0 items-center gap-3 border-b py-4 text-left"
            >
              <Presentation size={22} className="text-accent-text shrink-0" />
              <div className="flex min-w-0 grow flex-col gap-1">
                <span className="truncate font-medium">{b.title || t("whiteboard.title")}</span>
                <span className="text-ink-3 text-xs">
                  {b.documentId ? new Date(b.updated).toLocaleDateString() : t("whiteboard.legacy")}
                </span>
              </div>
              <ChevronRight className="text-ink-3 shrink-0" size={16} />
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
