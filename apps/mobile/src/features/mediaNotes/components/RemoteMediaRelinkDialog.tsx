import { useCallback, useEffect, useRef, useState } from "react";
import { isHlsSource, useHlsSource } from "@tau/shared";
import MobileConfirmDialog from "../../../components/MobileConfirmDialog";
import {
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../../services/content-write-context";
import { activeDatabase, closeBeforeLibraryReplacement } from "../../../services/database-runtime";
import {
  openMediaStream,
  type MediaNoteEntry,
  type relinkRemoteMediaNote,
} from "../../../services/mediaNotes";
import { mediaT } from "../i18n";

function isDirectLink(url: string) {
  if (!/^https?:\/\//.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

interface RelinkProps {
  entry: MediaNoteEntry;
  onClose: () => void;
  onSave: typeof relinkRemoteMediaNote;
}

export function RemoteMediaRelinkDialog({ entry, onClose, onSave }: RelinkProps) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<"idle" | "checking" | "saving">("idle");
  const [candidate, setCandidate] = useState<{
    context: ContentWriteContext;
    url: string;
    src: string;
    hls: boolean;
    controller: AbortController;
  }>();
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const probe = useRef<AbortController | null>(null);
  const [database] = useState(activeDatabase);
  const { kind, id, createTime, sourcePath: expectedUrl } = entry;
  const url = address.trim().replace(/^https?:/i, protocol => protocol.toLowerCase());
  const placeholder = mediaT(kind === "video" ? "relink.videoUrl" : "relink.audioUrl");
  useHlsSource(video, candidate?.src, !!candidate?.hls);
  const attachAudio = useCallback(
    (element: HTMLAudioElement | null) => {
      if (!element || !candidate) return;
      element.src = candidate.src;
      return () => {
        // 移除元素后 WebView 仍可能继续预加载直链。
        element.removeAttribute("src");
        element.load();
      };
    },
    [candidate]
  );

  useEffect(() => {
    const release = closeBeforeLibraryReplacement(database, async () => {
      probe.current?.abort();
      onClose();
    });
    return () => {
      release();
      probe.current?.abort();
    };
  }, [database, onClose]);

  const fail = (controller: AbortController) => {
    if (controller.signal.aborted) return;
    controller.abort();
    probe.current = null;
    setCandidate(undefined);
    setPhase("idle");
    setError(mediaT("relink.failed"));
  };

  const check = async () => {
    if (!url || url === expectedUrl || probe.current || phase !== "idle") return;
    if (!isDirectLink(url)) {
      setError(mediaT("url.invalid"));
      return;
    }
    const controller = new AbortController();
    probe.current = controller;
    const { signal } = controller;
    const timer = window.setTimeout(() => fail(controller), 30_000);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    setPhase("checking");
    setError("");
    try {
      const context = await captureContentWriteContext(database);
      // 与实际播放器一致，音频直读原地址，视频经原生代理试播。
      const stream =
        kind === "video"
          ? await openMediaStream(
              { kind: isHlsSource(url) ? "hls" : "stream", url },
              context,
              signal
            )
          : undefined;
      if (signal.aborted) return;
      setCandidate({
        context,
        url,
        src: stream?.url ?? url,
        hls: stream?.mode === "hls",
        controller,
      });
    } catch {
      fail(controller);
    }
  };

  const save = async () => {
    if (!candidate || candidate.controller.signal.aborted) return;
    candidate.controller.abort();
    setPhase("saving");
    setCandidate(undefined);
    try {
      await onSave({
        kind,
        id,
        createTime,
        expectedUrl,
        url: candidate.url,
        context: candidate.context,
      });
      onClose();
    } catch {
      probe.current = null;
      setPhase("idle");
      setError(mediaT("relink.saveFailed"));
    }
  };

  return (
    <MobileConfirmDialog
      open
      title={mediaT(kind === "video" ? "relink.video" : "relink.audio")}
      description={
        <div className="space-y-3">
          <p>{mediaT("relink.notice")}</p>
          <input
            type="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label={placeholder}
            placeholder={placeholder}
            value={address}
            disabled={phase !== "idle"}
            onChange={event => {
              setAddress(event.target.value);
              setError("");
            }}
            className="border-line-1 bg-hover text-ink-1 focus:border-accent w-full rounded-xl border px-3 py-2.5 text-[16px] outline-none placeholder:text-[13px]"
          />
          {error && (
            <p role="alert" className="text-tag-5">
              {error}
            </p>
          )}
          {candidate &&
            (kind === "video" ? (
              <video
                hidden
                ref={setVideo}
                playsInline
                muted
                crossOrigin="anonymous"
                preload="auto"
                src={candidate.hls ? undefined : candidate.src}
                onCanPlay={event =>
                  event.currentTarget.videoWidth > 0 ? void save() : fail(candidate.controller)
                }
                onError={() => fail(candidate.controller)}
              />
            ) : (
              <audio
                ref={attachAudio}
                hidden
                preload="auto"
                onCanPlay={() => void save()}
                onError={() => fail(candidate.controller)}
              />
            ))}
        </div>
      }
      confirmText={mediaT(
        phase === "checking"
          ? "relink.checking"
          : phase === "saving"
            ? "meta.saving"
            : "relink.confirm"
      )}
      confirmDisabled={phase !== "idle" || !url || url === expectedUrl}
      loading={phase === "saving"}
      onCancel={() => {
        probe.current?.abort();
        onClose();
      }}
      onConfirm={() => void check()}
    />
  );
}
