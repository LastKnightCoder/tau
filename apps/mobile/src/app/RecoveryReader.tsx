import { useState } from "react";
import { AlertCircle } from "lucide-react";
import { Button } from "@tau/ui";
import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "../components/PageHeader";
import { SearchField } from "../components/SearchField";
import { databaseDisplayName } from "../services/database-name";
import { recoveryCards } from "../services/tauri";
import { useShellI18n } from "./shell.i18n";

export function RecoveryReader({
  database,
  onBack,
  backLabel,
}: {
  database: string;
  onBack(): void;
  backLabel: string;
}) {
  const { t } = useShellI18n();
  return (
    <div className="mobile-kb-screen bg-page text-ink-1 flex flex-col">
      <PageHeader
        onBack={onBack}
        backLabel={backLabel}
        center={
          <div className="text-center">
            <div className="text-ink-1 truncate text-[15.5px] leading-tight font-bold">
              {databaseDisplayName(database)}
            </div>
            <div className="text-ink-2 mt-0.5 text-[12px] leading-tight">{t("recovery.read")}</div>
          </div>
        }
      />
      <div className="mobile-page-scroll flex-1 overflow-y-auto px-4 pt-2">
        <div className="mx-auto max-w-lg">
          <Reader database={database} />
        </div>
      </div>
    </div>
  );
}

function Reader({ database }: { database: string }) {
  const { t } = useShellI18n();
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [offset, setOffset] = useState(0);
  const page = useQuery({
    queryKey: ["recovery", database, term, offset],
    queryFn: () => recoveryCards(database, term, offset),
    networkMode: "always",
    retry: false,
    gcTime: 0,
  });
  return (
    <section className="space-y-3.5">
      <form
        className="flex items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          setOffset(0);
          setTerm(query);
        }}
      >
        <SearchField
          tone="surface"
          className="shadow-card min-w-0 flex-1"
          placeholder={t("recovery.search")}
          value={query}
          onValueChange={value => {
            setQuery(value);
            if (!value && term) {
              setOffset(0);
              setTerm("");
            }
          }}
        />
        <Button type="submit" variant="primary" className="h-10 shrink-0 rounded-full px-4">
          {t("recovery.search")}
        </Button>
      </form>
      {page.isError && (
        <div
          role="alert"
          className="bg-danger-soft text-danger flex items-start gap-2.5 rounded-2xl px-4 py-3 text-[13.5px] leading-relaxed"
        >
          <AlertCircle size={16} strokeWidth={2} className="mt-[2px] shrink-0" aria-hidden="true" />
          <span className="flex-1">{t("recovery.unavailable")}</span>
          <Button variant="ghost" onClick={() => void page.refetch()} disabled={page.isFetching}>
            {t("action.retry")}
          </Button>
        </div>
      )}
      {page.isPending && (
        <p role="status" className="text-ink-3 py-8 text-center text-[13.5px]">
          {t("startup.working")}
        </p>
      )}
      {page.data?.items.length === 0 && (
        <p className="text-ink-3 py-10 text-center text-[14px]">{t("recovery.empty")}</p>
      )}
      <div className="space-y-3">
        {page.data?.items.map(item => (
          <article
            key={item.id}
            className="bg-surface shadow-card rounded-[18px] p-4 text-[15px] leading-[1.65] break-words whitespace-pre-wrap select-text"
          >
            {item.text || t("recovery.media")}
          </article>
        ))}
      </div>
      {(offset > 0 || page.data?.more) && (
        <div className="flex items-center justify-between pt-1">
          <Button
            variant="ghost"
            className="h-10 rounded-xl px-4"
            disabled={!offset}
            onClick={() => setOffset(offset - 20)}
          >
            {t("recovery.previous")}
          </Button>
          <Button
            variant="secondary"
            className="h-10 rounded-xl px-4"
            disabled={!page.data?.more}
            onClick={() => setOffset(offset + 20)}
          >
            {t("recovery.next")}
          </Button>
        </div>
      )}
    </section>
  );
}
