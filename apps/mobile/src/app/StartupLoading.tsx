import { useEffect, useState } from "react";
import { BookOpen, Check } from "lucide-react";
import { useStore } from "zustand";
import appIcon from "../assets/app-icon.png";
import { KeyboardViewportProvider } from "../components/KeyboardViewportProvider";
import { RecoveryReader } from "./RecoveryReader";
import { useKeepScreenAwake } from "../hooks/useKeepScreenAwake";
import { startupUpgrade, upgradeStages } from "../services/replica-upgrade-progress";
import { useShellI18n } from "./shell.i18n";

function clock(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60]
    .map(value => String(value).padStart(2, "0"))
    .join(":");
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.floor(bytes / 1024).toLocaleString() + " KiB";
  return (bytes / 1024 / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " MiB";
}

function Meter({
  label,
  percent,
  value,
  compact = false,
}: {
  label: string;
  percent?: number;
  value?: string;
  compact?: boolean;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent}
      aria-valuetext={value}
      aria-valuemin={0}
      aria-valuemax={100}
      className={`bg-hover overflow-hidden rounded-full ${compact ? "h-[5px]" : "h-[7px]"}`}
    >
      {percent === undefined ? (
        <div className="sync-progress-indeterminate bg-accent h-full rounded-full" />
      ) : (
        <div
          className="bg-accent h-full rounded-full motion-safe:transition-[width] motion-safe:duration-200"
          style={{ width: percent + "%" }}
        />
      )}
    </div>
  );
}

export function StartupLoading() {
  const { t } = useShellI18n();
  const current = useStore(startupUpgrade, state =>
    state.current?.visible ? state.current : null
  );
  useKeepScreenAwake(current !== null);
  const [reading, setReading] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(
      () => setElapsed(Math.floor((performance.now() - start) / 1000)),
      1000
    );
    return () => clearInterval(timer);
  }, []);
  if (reading && current?.database)
    return (
      <KeyboardViewportProvider>
        <RecoveryReader
          database={current.database}
          onBack={() => setReading(false)}
          backLabel={t("startup.upgrade.title")}
        />
      </KeyboardViewportProvider>
    );
  const detail = current?.detail;
  const task = detail?.task;
  const format =
    task === "copy" || task === "export" || task === "save"
      ? size
      : (value: number) => value.toLocaleString();
  const count = detail
    ? [format(detail.completed), ...(detail.total ? [format(detail.total)] : [])].join(" / ")
    : null;
  const installing = detail?.task === "save" && detail.total === detail.completed;
  const label = installing
    ? t("startup.task.commit")
    : task
      ? t(`startup.task.${task}`)
      : current
        ? t(`startup.upgrade.${current.stage}`)
        : t("startup.loading");
  const percent =
    detail?.total && !installing
      ? Math.min(100, Math.floor((100 * detail.completed) / detail.total))
      : undefined;
  const active = current ? upgradeStages.indexOf(current.stage) : -1;
  const stepNumber = active >= 0 ? active + 1 : 1;

  return (
    <main
      className="bg-page text-ink-1 flex min-h-dvh flex-col justify-center overflow-y-auto px-4 pt-[calc(var(--mobile-safe-top)+24px)] pb-[calc(var(--mobile-safe-bottom)+32px)]"
      style={{ minHeight: "100dvh", backgroundColor: "var(--tau-bg-page)" }}
    >
      {current ? (
        <section className="mx-auto w-full max-w-md space-y-5">
          <div className="space-y-4 px-1">
            <header className="flex items-center justify-between gap-3">
              <img
                src={appIcon}
                width={44}
                height={44}
                className="shadow-lift rounded-[13px]"
                alt="Tau"
              />
              <span
                role="timer"
                className="bg-surface shadow-card text-ink-2 inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[12.5px] font-medium tabular-nums"
              >
                <span
                  aria-hidden="true"
                  className="bg-accent h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse"
                />
                {t("startup.elapsed", { time: clock(elapsed) })}
              </span>
            </header>

            <div className="space-y-1.5">
              <h1 className="text-ink-1 text-[24px] leading-tight font-extrabold tracking-tight">
                {t("startup.upgrade.title")}
              </h1>
              <p className="text-ink-2 text-[14px] leading-relaxed">
                {t("startup.upgrade.keepOpen")}
              </p>
              {current.database && (
                <button
                  type="button"
                  onClick={() => setReading(true)}
                  className="text-accent-text inline-flex min-h-11 items-center gap-2 text-sm font-semibold"
                >
                  <BookOpen size={16} aria-hidden="true" />
                  {t("recovery.read")}
                </button>
              )}
            </div>
          </div>

          <div className="bg-surface shadow-card overflow-hidden rounded-[22px]">
            <div className="space-y-3 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="bg-accent-soft text-accent-text inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-semibold tabular-nums">
                  {t("startup.upgrade.step", { current: stepNumber, total: upgradeStages.length })}
                </span>
                {percent !== undefined ? (
                  <span className="text-accent-text text-[20px] leading-none font-bold tracking-tight tabular-nums">
                    {percent}%
                  </span>
                ) : (
                  <span className="text-accent-text text-[12.5px] font-medium">
                    {t("startup.working")}
                  </span>
                )}
              </div>

              <div>
                <div className="text-ink-1 text-[16.5px] leading-snug font-bold">
                  {t(`startup.upgrade.${current.stage}`)}
                </div>
                <div className="mt-1 flex items-baseline justify-between gap-3">
                  <span className="text-ink-2 truncate text-[13.5px]" role="status">
                    {detail ? label : t("startup.working")}
                  </span>
                  {count && !installing && (
                    <span className="text-ink-3 shrink-0 text-[12.5px] tabular-nums">{count}</span>
                  )}
                </div>
              </div>

              <div className="pt-0.5">
                <Meter
                  key={task ?? current.stage}
                  label={label}
                  percent={percent}
                  value={!installing && count ? count : undefined}
                />
              </div>
            </div>

            <ol className="border-line-2 space-y-2.5 border-t px-4 py-3">
              {upgradeStages.map((stage, i) => {
                const duration = current.durations[stage];
                const done = i < active;
                const selected = i === active;
                return (
                  <li
                    key={stage}
                    aria-current={selected ? "step" : undefined}
                    className="flex min-h-[26px] items-center gap-3"
                  >
                    <span
                      aria-hidden="true"
                      className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full ${
                        done ? "bg-ok-soft text-ok" : selected ? "bg-accent-soft" : "bg-transparent"
                      }`}
                    >
                      {done ? (
                        <Check size={13} strokeWidth={2.8} />
                      ) : selected ? (
                        <span className="bg-accent h-2 w-2 rounded-full motion-safe:animate-pulse" />
                      ) : (
                        <span className="border-line-1 h-2 w-2 rounded-full border-[1.5px]" />
                      )}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-[14px] ${
                        selected ? "text-ink-1 font-semibold" : done ? "text-ink-2" : "text-ink-3"
                      }`}
                    >
                      {t(`startup.upgrade.${stage}`)}
                    </span>
                    {done && duration !== undefined && duration >= 1000 ? (
                      <span className="text-ink-3 shrink-0 text-[12px] tabular-nums">
                        {clock(Math.round(duration / 1000))}
                      </span>
                    ) : selected ? (
                      <span className="text-accent-text shrink-0 text-[12px] font-medium">
                        {t("startup.upgrade.active")}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </div>
        </section>
      ) : (
        <div className="mx-auto flex flex-col items-center">
          <img
            src={appIcon}
            width={62}
            height={62}
            alt="Tau"
            className="shadow-lift rounded-[18px]"
          />
          <div className="mt-6 w-32">
            <Meter label={label} compact />
          </div>
          <p role="status" className="text-ink-2 mt-4 text-[15px] font-medium">
            {label}
          </p>
          {elapsed >= 2 && (
            <span role="timer" className="text-ink-3 mt-2 text-[12.5px] tabular-nums">
              {t("startup.elapsed", { time: clock(elapsed) })}
            </span>
          )}
        </div>
      )}
    </main>
  );
}
