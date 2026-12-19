import { useEffect, useState } from "react";
import { Button } from "@tau/ui";
import { supplyCaptureOriginal } from "../../../services/tauri";
import { usePageLifecycle } from "../../../router";
import { pendingCaptureRepair } from "../../../services/replica-capture-repair";
import { useSyncI18n, type SyncMessageKey } from "./i18n";

const labels: Record<string, SyncMessageKey> = {
  flashcards: "hold.flashcards",
  vl_quiz_item: "hold.quiz",
  project: "hold.project",
  database_item: "hold.item",
  vibe_learning_project: "hold.notebook",
  pdf_annotations: "hold.pdf",
  ebook_annotations: "hold.ebook",
  image: "hold.image",
  "inline-image": "hold.image",
  "video-screenshot": "hold.shot",
  audio: "hold.audio",
  video: "hold.video",
  "file-attachment": "hold.file",
  previewUrl: "hold.preview",
  localFilePath: "hold.local",
  prompt: "hold.prompt",
  detail: "hold.detail",
  answerRich: "hold.answer",
  explanationRich: "hold.explanation",
  desc: "hold.desc",
};

interface RepairProps {
  database: string;
  syncing: boolean;
  retry: () => Promise<unknown> | void;
}
export function CaptureRepair(props: RepairProps) {
  const [revision, bump] = useState(0);
  usePageLifecycle({ onResume: () => bump(n => n + 1) });
  return <RepairPanel {...props} revision={revision} />;
}
export function RepairPanel({
  database,
  syncing,
  retry,
  revision,
}: RepairProps & { revision?: number }) {
  const { t } = useSyncI18n();
  const [refresh, reload] = useState(0);
  const [reading, setReading] = useState<"loading" | "ready" | "failed">("loading");
  const [failure, setFailure] = useState(false);
  const [pending, setPending] = useState<Awaited<ReturnType<typeof pendingCaptureRepair>>>(null);
  const [selection, setSelection] = useState<File>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (busy || syncing) return;
    let active = true;
    setReading("loading");
    void pendingCaptureRepair(database)
      .then(result => {
        if (!active) return;
        setPending(result);
        setReading("ready");
      })
      .catch(() => {
        if (active) setReading("failed");
      });
    return () => {
      active = false;
    };
  }, [database, syncing, revision, busy, refresh]);
  const issue = pending?.issues[0];
  useEffect(
    () => setSelection(undefined),
    [
      pending?.generation,
      pending?.digest,
      issue?.batch,
      issue?.hash,
      issue?.field,
      issue?.path,
      issue?.node,
    ]
  );
  const disabled = busy || syncing || reading !== "ready";
  const warning = reading === "failed" && (
    <div role="alert" className="setting-group mb-3.5 space-y-3 p-4">
      <p className="text-danger text-tau-sm">{t("hold.readFailed")}</p>
      <Button disabled={busy || syncing} onClick={() => reload(n => n + 1)}>
        {t("hold.reload")}
      </Button>
    </div>
  );
  if (!pending) return warning;
  const resolve = async () => {
    if (disabled) return;
    setBusy(true);
    setFailure(false);
    try {
      if (issue) {
        if (!selection) return;
        await supplyCaptureOriginal(selection, {
          database,
          issue,
          digest: pending.digest,
          generation: pending.generation,
        });
        setSelection(undefined);
      }
      await retry();
    } catch {
      setFailure(true);
    } finally {
      setBusy(false);
    }
  };
  const label = (value: string) => t(labels[value] ?? "hold.note");
  return (
    <>
      {warning}
      <div className="setting-group mb-3.5 space-y-3 p-4">
        <p className="text-ink-1 font-medium">{t("hold.title", { amount: pending.count })}</p>
        <p className="text-ink-2 text-tau-sm">{t("hold.hint")}</p>
        {issue && (
          <>
            <label className="text-ink-1 text-tau-sm block">
              {t("hold.source", {
                item: label(issue.table),
                id: issue.row,
                field: label(issue.field),
                kind: label(labels[issue.path] ? issue.path : issue.kind),
                batch: issue.batch,
                position: issue.position,
              })}
              <input
                key={JSON.stringify([
                  pending.generation,
                  pending.digest,
                  issue.batch,
                  issue.field,
                  issue.node,
                  issue.path,
                ])}
                className="mt-2 block w-full"
                type="file"
                disabled={disabled}
                onChange={e => setSelection(e.currentTarget.files?.[0])}
              />
            </label>
            <p className="text-ink-2 text-tau-sm">
              {t(issue.expected ? "hold.exact" : "hold.choose")}
            </p>
          </>
        )}
        {failure && (
          <p role="alert" className="text-danger text-tau-sm">
            {t("hold.failed")}
          </p>
        )}
        <Button disabled={disabled || (!!issue && !selection)} onClick={() => void resolve()}>
          {t(issue ? "hold.supply" : "hold.retry")}
        </Button>
      </div>
    </>
  );
}
