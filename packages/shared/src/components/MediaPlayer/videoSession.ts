/** 本机播放地址按会话唯一，正文、白板与笔记中的播放器共用这一层事件绑定。 */
interface VideoSession {
  playing?(): void;
}
const sessions = new Map<string, VideoSession>();

export function registerVideoSession(src: string, session: VideoSession) {
  sessions.set(src, session);
  return () => {
    if (sessions.get(src) === session) sessions.delete(src);
  };
}

export function bindVideoSession(video: HTMLVideoElement, src?: string) {
  const session = src && sessions.get(src);
  if (!session) return;
  const started = () => session.playing?.();
  video.addEventListener("playing", started, { once: true });
  return () => {
    video.removeEventListener("playing", started);
  };
}
