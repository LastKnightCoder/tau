import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { InkSelectionSource } from "@tau/ink/selection";
import { defineI18n } from "@tau/i18n";
import { useI18n } from "@tau/i18n/react";
import { Button, Dialog, DialogBody, Textarea, toast } from "@tau/ui";
import { desktopI18n } from "@/app/i18n/runtime";
import type { createScopedCard } from "@/commands/card";
import { recognizeInk } from "@/commands/ink-ocr";
import { getWindowReadConnection } from "@/services/command-context";
import { defaultCardEventBus } from "@/utils/event-bus/card-event-bus";
import { getContentLength } from "@/utils/helper";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import enUS from "./locales/en-US.json";

const messages = defineI18n({
  fallbackLocale: "zh-CN",
  resources: { "zh-CN": zhCN, "zh-TW": zhTW, "en-US": enUS },
});

export function RecognitionDialog({
  source,
  close,
  databaseName,
  connectionId,
  createCard,
}: {
  source: InkSelectionSource;
  close(): void;
  databaseName: string;
  connectionId: string;
  createCard: typeof createScopedCard;
}) {
  const { t } = useI18n(messages, desktopI18n);
  const [text, setText] = useState("");
  const [attempt, retry] = useState(0);
  const [status, setStatus] = useState<"reading" | "empty" | "failed" | "ready" | "changed">(
    "reading"
  );
  const [saving, setSaving] = useState<"card" | "insert" | "copy">();
  const busy = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = useCallback(
    () => getWindowReadConnection(databaseName)?.connectionId === connectionId && source.current(),
    [databaseName, connectionId, source]
  );
  useEffect(() => {
    let stopped = false;
    async function read() {
      try {
        const png = await source.png();
        if (stopped) return;
        if (!current()) return setStatus("changed");
        const result = (await recognizeInk(png)).trim();
        if (stopped) return;
        if (!current()) return setStatus("changed");
        setText(result);
        setStatus(result ? "ready" : "empty");
      } catch {
        if (!stopped) setStatus(current() ? "failed" : "changed");
      }
    }
    void read();
    return () => {
      stopped = true;
    };
  }, [attempt, current, source]);

  const save = async (action: "copy" | "card" | "insert") => {
    if (!text.trim() || busy.current) return;
    if (!current()) return setStatus("changed");
    busy.current = true;
    setSaving(action);
    try {
      if (action === "copy") {
        await navigator.clipboard.writeText(text);
      } else if (action === "insert") {
        if (!source.insert) return;
        await source.insert(text);
      } else {
        const content = text.split(/\r?\n/).map(line => ({
          type: "paragraph" as const,
          children: [{ type: "formatted" as const, text: line }],
        }));
        const card = await createCard(databaseName, {
          content,
          count: getContentLength(content),
          tags: [],
          isTop: false,
        });
        if (getWindowReadConnection(databaseName)?.connectionId === connectionId)
          defaultCardEventBus.createEditor().publishCardEvent("card:created", card);
      }
      if (mounted.current) close();
    } catch {
      if (!mounted.current) return;
      if (!current()) setStatus("changed");
      else toast.error(t("actionFailed"));
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(undefined);
    }
  };
  return (
    <Dialog
      open
      title={t("title")}
      locked={!!saving}
      onOpenChange={next => {
        if (!next) close();
      }}
      footer={
        status === "ready" ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={!!saving || !text.trim()}
              onClick={() => void save("copy")}
            >
              {t("copy")}
            </Button>
            <Button
              variant={source.insert ? "secondary" : "primary"}
              size="sm"
              disabled={!!saving || !text.trim()}
              loading={saving === "card"}
              onClick={() => void save("card")}
            >
              {t("card")}
            </Button>
            {source.insert && (
              <Button
                size="sm"
                variant="primary"
                disabled={!!saving || !text.trim()}
                loading={saving === "insert"}
                onClick={() => void save("insert")}
              >
                {t("insert")}
              </Button>
            )}
          </>
        ) : status === "failed" || status === "empty" ? (
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setStatus("reading");
              retry(n => n + 1);
            }}
          >
            {t("retry")}
          </Button>
        ) : undefined
      }
    >
      <DialogBody>
        {status === "ready" ? (
          <Textarea
            data-autofocus
            aria-label={t("title")}
            rows={7}
            value={text}
            disabled={!!saving}
            onChange={e => setText(e.target.value)}
          />
        ) : (
          <p role="status" className="text-ink-2 text-sm">
            {t(status)}
          </p>
        )}
      </DialogBody>
    </Dialog>
  );
}
