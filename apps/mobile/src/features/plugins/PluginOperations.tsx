import { pluginTranslator } from "./i18n";
import { pluginControlsTranslator, usePluginControlsI18n } from "./controls.i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { MobileDataAdapter } from "../../app/plugins/data";
import { cn } from "@tau/ui";
import { toast } from "../../components/toast";
const t = pluginControlsTranslator.t;

export function PluginOperations({
  data,
  pluginId,
  database,
}: {
  data: MobileDataAdapter;
  pluginId: string;
  database: string;
}) {
  usePluginControlsI18n();
  const client = useQueryClient();
  const key = ["plugin-operations", database, pluginId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => data.operations(pluginId),
    refetchOnWindowFocus: true,
  });

  if (!query.error && query.data?.length === 0) {
    return (
      <section className="mt-4 space-y-2">
        <div className="flex items-center justify-between gap-3 px-3">
          <h3 className="text-ink-2 text-[12.5px] font-medium">
            {t("operations.recentSevenDays")}
          </h3>
          <span className="text-ink-3 text-[12px]">{t("operations.empty")}</span>
        </div>
      </section>
    );
  }

  return (
    <section className="mt-4 space-y-2">
      <div className="flex items-center justify-between gap-2 px-3">
        <h3 className="text-ink-2 text-[12.5px] font-medium">{t("operations.recentSevenDays")}</h3>
      </div>
      {query.error && (
        <p
          role="alert"
          className="bg-danger-soft text-danger rounded-[12px] px-3.5 py-2.5 text-[12.5px]"
        >
          {String(query.error)}
        </p>
      )}
      {query.data && query.data.length > 0 && (
        <div className="setting-group divide-line-2 flex flex-col divide-y px-4">
          {query.data.map(operation => {
            const done = !!operation.restoredAt;
            const disabled = done || operation.pending;
            return (
              <div key={operation.id} className="flex items-center justify-between gap-3 py-3">
                <span className="text-ink-1 min-w-0 truncate text-[14px] font-medium">
                  {operation.entity === "pomodoro-session"
                    ? pluginTranslator.t("pomodoro.session") + " · "
                    : operation.entity === "pomodoro-preset"
                      ? pluginTranslator.t("pomodoro.preset") + " · "
                      : ""}
                  {operation.title || t("common.noTitleContent")}
                </span>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() =>
                    void data
                      .restore(pluginId, operation.id)
                      .then(() => client.invalidateQueries({ queryKey: key }))
                      .catch(error => toast.error(String(error)))
                  }
                  className={cn(
                    "shrink-0 rounded-[9px] px-3 py-1 text-[12px] font-semibold transition-opacity active:opacity-80",
                    disabled ? "text-ink-3" : "bg-accent-soft text-accent-text"
                  )}
                >
                  {operation.pending
                    ? t("common.pending")
                    : done
                      ? t("operations.restored")
                      : t("common.restore")}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
