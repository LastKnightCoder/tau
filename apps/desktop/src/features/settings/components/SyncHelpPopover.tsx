import { Popover } from "@tau/ui";
import { useSyncI18n } from "../sync/i18n";

export type SyncHelpTopic =
  | "legacyPlugins"
  | "diagnostics"
  | "errorRecovery"
  | "frequency"
  | "downloadMode"
  | "overwriteNoAuto"
  | "removeDevice";

export function SyncHelpPopover({ topic }: { topic: SyncHelpTopic }) {
  const { t } = useSyncI18n();
  const title = t(`help.${topic}.title`);

  return (
    <Popover
      placement="bottom-start"
      className="w-[320px]"
      trigger={
        <button
          type="button"
          aria-label={title}
          title={title}
          className="border-line-1 bg-hover text-ink-2 hover:bg-accent-soft hover:text-accent-text hover:border-accent inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-full border text-[11px] leading-none font-semibold transition-colors outline-none focus-visible:shadow-[var(--tau-focus-ring)]"
        >
          ?
        </button>
      }
    >
      <Popover.Header>{title}</Popover.Header>
      <Popover.Body className="text-tau-meta text-ink-2 space-y-2 leading-relaxed">
        {topic === "frequency" ? (
          <>
            <ul className="list-disc space-y-1.5 pl-4">
              <li>{t("help.frequency.b1")}</li>
              <li>{t("help.frequency.b2")}</li>
              <li>{t("help.frequency.b3")}</li>
            </ul>
            <p className="border-line-2 text-ink-3 border-t pt-2 text-[12px]">
              {t("help.frequency.note")}
            </p>
          </>
        ) : topic === "downloadMode" ? (
          <ul className="list-disc space-y-1.5 pl-4">
            <li>{t("help.downloadMode.b1")}</li>
            <li>{t("help.downloadMode.b2")}</li>
          </ul>
        ) : (
          <p>{t(`help.${topic}.body`)}</p>
        )}
      </Popover.Body>
    </Popover>
  );
}
