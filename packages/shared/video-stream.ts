/** 两端都只把代理地址和必要的轨道元数据交给播放器。 */
interface DashTrack {
  codecs: string;
  bandwidth: number;
  initialization: string;
  indexRange: string;
}
interface DashSource {
  duration: number;
  video: DashTrack;
  audio: DashTrack;
}

function validRange(value: string) {
  if (!/^\d{1,12}-\d{1,12}$/.test(value)) return false;
  const [first, last] = value.split("-").map(Number);
  return first <= last && last - first < 8 * 1024 * 1024;
}

export function validDash(source: DashSource): boolean {
  return (
    Number.isFinite(source.duration) &&
    source.duration > 0 &&
    [source.video, source.audio].every(
      track =>
        !!track &&
        typeof track.codecs === "string" &&
        /^[a-zA-Z0-9.\-]{1,96}$/.test(track.codecs) &&
        Number.isSafeInteger(track.bandwidth) &&
        track.bandwidth > 0 &&
        typeof track.initialization === "string" &&
        validRange(track.initialization) &&
        typeof track.indexRange === "string" &&
        validRange(track.indexRange)
    )
  );
}

export function dashManifest(source: DashSource, videoUrl: string, audioUrl: string) {
  if (!validDash(source)) throw new Error("INVALID_DASH_METADATA");
  const adaptation = (kind: "video" | "audio", url: string) => {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/video-stream\/[\w-]+\/media$/.test(url))
      throw new Error("INVALID_DASH_PROXY");
    const track = source[kind];
    return `<AdaptationSet contentType="${kind}" mimeType="${kind}/mp4">
      <Representation id="${kind}" bandwidth="${track.bandwidth}" codecs="${track.codecs}">
        <BaseURL>${url}</BaseURL>
        <SegmentBase indexRange="${track.indexRange}">
          <Initialization range="${track.initialization}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>`;
  };
  return `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" mediaPresentationDuration="PT${source.duration}S" minBufferTime="PT1.5S">
    <Period start="PT0S">${adaptation("video", videoUrl)}${adaptation("audio", audioUrl)}</Period>
  </MPD>`;
}

/** 两轨收到过期响应的时刻可能不同，每一轨都消费同一次续签结果。 */
export function dashRefresh<T extends DashSource>(
  source: T,
  refresh: (signal: AbortSignal) => Promise<T>
) {
  let current = source;
  let version = 0;
  const seen = { video: 0, audio: 0 };
  let pending: Promise<void> | undefined;
  return async (kind: "video" | "audio", signal: AbortSignal) => {
    if (seen[kind] === version) {
      pending ??= refresh(signal)
        .then(next => {
          if (
            !validDash(next) ||
            next.duration !== source.duration ||
            (["video", "audio"] as const).some(
              k =>
                source[k].codecs !== next[k].codecs ||
                source[k].indexRange !== next[k].indexRange ||
                source[k].initialization !== next[k].initialization ||
                source[k].bandwidth !== next[k].bandwidth
            )
          )
            throw new Error("DASH_TRACK_CHANGED");
          current = next;
          version++;
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
    }
    signal.throwIfAborted();
    seen[kind] = version;
    return current;
  };
}

export function dashCodecs(): string[] {
  if (typeof window === "undefined") return [];
  const mse =
    (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ??
    window.MediaSource;
  if (!mse?.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')) return [];
  return ["avc1.64001F", "hev1.1.6.L120.90", "hvc1.1.6.L120.90", "av01.0.08M.08"]
    .filter(codec => mse.isTypeSupported(`video/mp4; codecs="${codec}"`))
    .map(codec => codec.split(".")[0]);
}

export const isDashSource = (src?: string) =>
  !!src && src.startsWith("blob:") && src.endsWith("#tau.mpd");
export function createDashUrl(manifest: string) {
  return URL.createObjectURL(new Blob([manifest], { type: "application/dash+xml" })) + "#tau.mpd";
}
export function revokeDashUrl(src: string) {
  if (isDashSource(src)) URL.revokeObjectURL(src.split("#")[0]);
}
