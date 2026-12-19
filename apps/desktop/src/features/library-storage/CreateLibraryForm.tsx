import { useRef, useState, type ReactNode } from "react";
import { CircleAlert, FolderOpen, FolderSearch, QrCode, RotateCcw } from "lucide-react";
import { Button, Input } from "@tau/ui";
import { selectFile } from "@/commands/file";
import { createLibrary, openLibraryDirectory } from "@/commands/library-storage";
import type { CreateLibraryRequest, LibraryLocation } from "@/commands/contracts/library-storage";
import { useLibraryStorageI18n } from "./i18n";
import { isDialogCancel, libraryFailure, type LibraryFailure } from "./errors";
import { joinDirectory } from "./move-state";
import { Banner, RawError, Route } from "./parts";

export function CreateLibraryForm({
  defaultParent,
  defaultName = "",
  names = [],
  replaces,
  footnote,
  inDialog = false,
  onPair,
  onCancel,
  onCreated,
}: {
  defaultParent: string;
  defaultName?: string;
  names?: readonly string[];
  /** 文件已不在的旧库：建成后由主进程从列表移除，新库可以沿用它的名称。 */
  replaces?: CreateLibraryRequest["replaces"];
  footnote?: ReactNode;
  inDialog?: boolean;
  onPair?: (location: { parent: string; name: string }) => void;
  onCancel?: () => void;
  onCreated(location: LibraryLocation): void | Promise<void>;
}) {
  const { t } = useLibraryStorageI18n();
  const [name, setName] = useState(defaultName);
  const [parent, setParent] = useState(defaultParent);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<(LibraryFailure & { from: "create" | "open" }) | null>(
    null
  );
  const intention = useRef({ id: crypto.randomUUID(), fingerprint: "" });
  const base = name.trim().replace(/\.db$/i, "");
  const duplicate = names.some(value => value.toLowerCase() === `${base}.db`.toLowerCase());
  const finalDirectory = base && parent ? joinDirectory(parent, base) : "";
  const locationError = () => {
    if (failure?.from !== "create") return;
    switch (failure.code) {
      case "conflict":
        return t("location.conflict", { path: finalDirectory });
      case "unavailable":
        return t("location.unavailable", { path: parent });
      case "install-directory":
        return t("location.installDirectory");
      case "invalid-path":
        return t("location.invalid");
    }
  };
  const locationMessage = locationError();
  const nameFailure =
    failure?.from === "create" && failure.code === "invalid-name" ? failure : null;
  const generalFailure = failure && !locationMessage && !nameFailure ? failure : null;
  const blocked = !base || !parent || duplicate || Boolean(locationMessage) || Boolean(nameFailure);

  const choose = async () => {
    try {
      const selected = await selectFile({ properties: ["openDirectory", "createDirectory"] });
      if (selected?.[0]) {
        setParent(selected[0]);
        setFailure(null);
      }
    } catch (error) {
      if (!isDialogCancel(error)) setFailure({ ...libraryFailure(error), from: "create" });
    }
  };
  const create = async () => {
    if (blocked || busy) return;
    setBusy(true);
    setFailure(null);
    const fingerprint = JSON.stringify([name.trim(), parent]);
    if (intention.current.fingerprint !== fingerprint)
      intention.current = { id: crypto.randomUUID(), fingerprint };
    try {
      const result = await createLibrary({
        id: intention.current.id,
        name: name.trim(),
        parent,
        ...(replaces ? { replaces } : {}),
      });
      await onCreated(result.location);
    } catch (error) {
      setFailure({ ...libraryFailure(error), from: "create" });
    } finally {
      setBusy(false);
    }
  };
  const open = async () => {
    try {
      const selected = await selectFile({ properties: ["openDirectory"] });
      if (!selected?.[0]) return;
      setBusy(true);
      setFailure(null);
      await onCreated(await openLibraryDirectory(selected[0]));
    } catch (error) {
      if (!isDialogCancel(error)) setFailure({ ...libraryFailure(error), from: "open" });
    } finally {
      setBusy(false);
    }
  };

  const openButton = (
    <Button variant="ghost" icon={FolderSearch} disabled={busy} onClick={() => void open()}>
      {inDialog ? t("action.openShort") : t("action.open")}
    </Button>
  );

  return (
    <form
      className="flex min-w-0 flex-col"
      onSubmit={event => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor="library-name" className="text-tau-meta text-ink-2 font-semibold">
          {t("name.label")}
        </label>
        <Input
          id="library-name"
          autoFocus
          value={name}
          placeholder={t("name.placeholder")}
          spellCheck={false}
          readOnly={busy}
          aria-invalid={duplicate || Boolean(nameFailure) || undefined}
          onChange={event => {
            setName(event.target.value);
            setFailure(null);
          }}
        />
        {(duplicate || nameFailure) && (
          <FieldError>{duplicate ? t("name.duplicate") : nameFailure?.message}</FieldError>
        )}
      </div>
      <div className="mt-4 flex min-w-0 flex-col gap-1.5">
        <span className="text-tau-meta text-ink-2 font-semibold">{t("location.label")}</span>
        <Route
          rows={[
            {
              label: t("location.parent"),
              path: parent,
              trailing: (
                <Button size="sm" icon={FolderOpen} disabled={busy} onClick={() => void choose()}>
                  {t("location.change")}
                </Button>
              ),
            },
            ...(finalDirectory
              ? [
                  {
                    label: t("location.final"),
                    accent: true,
                    path: finalDirectory,
                    note: t("location.finalHint"),
                  },
                ]
              : []),
          ]}
        />
        {locationMessage && <FieldError>{locationMessage}</FieldError>}
      </div>
      {generalFailure ? (
        <Banner tone="danger" className="mt-4">
          {generalFailure.from === "create" ? t("create.failed") : t("open.wrong")}
          <RawError>{generalFailure.message}</RawError>
        </Banner>
      ) : footnote ? (
        <p className="text-tau-meta text-ink-3 mt-3">{footnote}</p>
      ) : null}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        {!inDialog && openButton}
        {onPair && (
          <Button
            variant="ghost"
            icon={QrCode}
            disabled={busy}
            onClick={() => onPair({ parent, name })}
          >
            {t("action.pair")}
          </Button>
        )}
        <span className="flex-1" />
        {inDialog && openButton}
        {inDialog && (
          <Button disabled={busy} onClick={onCancel}>
            {t("action.cancel")}
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          icon={generalFailure?.from === "create" ? RotateCcw : undefined}
          loading={busy}
          loadingText={t("action.creating")}
          disabled={blocked}
        >
          {generalFailure?.from === "create" ? t("action.retry") : t("action.create")}
        </Button>
      </div>
    </form>
  );
}

function FieldError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-tau-meta text-danger flex items-start gap-1.5">
      <CircleAlert size={14} strokeWidth={1.75} className="mt-[2px] flex-none" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}
