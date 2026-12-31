import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Dialog, DialogBody, Input } from "@tau/ui";
import { useHlsSource } from "@tau/shared/src/components/MediaPlayer/useHlsSource";
import { useRemoteVideoStream } from "@/hooks/useRemoteVideoStream";
import type { MediaNoteRef } from "@/types/media-note";
import { useMediaNoteI18n } from "./i18n";
import { useMediaNoteCommands } from "./useMediaNoteCommands";
import { invalidateMediaNotes } from "./libraryQueries";

type Target = MediaNoteRef & { createTime: number; url: string };

// 直接试播候选地址，避免已有缓存掩盖失效链接。
function PlaybackProbe({
  kind,
  url,
  onResult,
}: {
  kind: MediaNoteRef["kind"];
  url: string;
  onResult: (playable: boolean) => void;
}) {
  const { streamUrl, mode, error } = useRemoteVideoStream(url, false);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  useHlsSource(video, streamUrl ?? undefined, mode === "hls");
  // 每次试播只向发起时的原条目和连接交付一次结果。
  const pending = useRef<typeof onResult | null>(onResult);
  const finish = useCallback((playable: boolean) => {
    const deliver = pending.current;
    pending.current = null;
    deliver?.(playable);
  }, []);

  useEffect(() => {
    if (error) finish(false);
  }, [error, finish]);
  useEffect(() => {
    const timeout = window.setTimeout(() => finish(false), 30_000);
    return () => window.clearTimeout(timeout);
  }, [finish]);

  if (!streamUrl) return null;
  return kind === "video" ? (
    <video
      ref={setVideo}
      hidden
      crossOrigin="anonymous"
      preload="auto"
      src={mode === "hls" ? undefined : streamUrl}
      onCanPlay={event => finish(event.currentTarget.videoWidth > 0)}
      onError={() => finish(false)}
    />
  ) : (
    <audio
      hidden
      preload="auto"
      src={streamUrl}
      onCanPlay={() => finish(true)}
      onError={() => finish(false)}
    />
  );
}

export function RemoteMediaRelink({ target }: { target: Target }) {
  const { t } = useMediaNoteI18n();
  const { commands, databaseName, connectionId, isCurrent } = useMediaNoteCommands();
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [phase, setPhase] = useState<"idle" | "checking" | "saving">("idle");
  const [error, setError] = useState("");
  const { kind, id, createTime, url: expectedUrl } = target;
  const url = address.trim().replace(/^https?:/i, protocol => protocol.toLowerCase());
  const placeholder = t(kind === "video" ? "library.relink.videoUrl" : "library.relink.audioUrl");
  const close = () => {
    setOpen(false);
    setAddress("");
    setPhase("idle");
    setError("");
  };
  useEffect(close, [databaseName, connectionId, kind, id, createTime, expectedUrl]);

  const check = () => {
    if (!url || url === expectedUrl || phase !== "idle") return;
    if (!/^https?:\/\//i.test(url)) {
      setError(t("library.relink.failed"));
      return;
    }
    setError("");
    setPhase("checking");
  };

  const complete = async (playable: boolean) => {
    if (!isCurrent()) return close();
    if (!playable) {
      setPhase("idle");
      setError(t("library.relink.failed"));
      return;
    }
    setPhase("saving");
    try {
      await commands.relinkMediaNoteRemote({ ref: { kind, id }, createTime, expectedUrl, url });
      invalidateMediaNotes(databaseName);
      close();
    } catch {
      if (!isCurrent()) return;
      setPhase("idle");
      setError(t("library.relink.saveFailed"));
    }
  };

  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        {t("library.relink.action")}
      </Button>
      <Dialog
        open={open}
        locked={phase === "saving"}
        onOpenChange={value => {
          if (!value) close();
        }}
        title={t(kind === "video" ? "library.relink.video" : "library.relink.audio")}
        footer={
          <>
            <Button size="sm" variant="ghost" disabled={phase === "saving"} onClick={close}>
              {t("library.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!url || url === expectedUrl || phase !== "idle"}
              loading={phase !== "idle"}
              onClick={check}
            >
              {phase === "checking" ? t("library.relink.checking") : t("library.relink.confirm")}
            </Button>
          </>
        }
      >
        <DialogBody className="space-y-2">
          <Input
            data-autofocus=""
            type="url"
            autoComplete="off"
            spellCheck={false}
            aria-label={placeholder}
            placeholder={placeholder}
            value={address}
            disabled={phase !== "idle"}
            onChange={event => {
              setAddress(event.target.value);
              setError("");
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) check();
            }}
          />
          <p className="text-tau-meta text-ink-2">{t("library.relink.notice")}</p>
          {error && (
            <p role="alert" className="text-tau-meta text-danger">
              {error}
            </p>
          )}
          {phase === "checking" && <PlaybackProbe kind={kind} url={url} onResult={complete} />}
        </DialogBody>
      </Dialog>
    </>
  );
}
