import { useEffect, useState } from "react";
import { useMediaExtension } from "../../extensions/media";
import { HostSupportHint } from "../HostSupportHint";
import { useElementContent } from "../../extensions/elementContent";
import ElementFrame, { type ElementFrameProps } from "../ElementFrame";
export default function VideoElement({ element, ...props }: ElementFrameProps) {
  const Component = useElementContent();
  const { resolveUrl } = useMediaExtension();
  const [url, setUrl] = useState<string>();
  const src = element.src;
  useEffect(() => {
    if (!resolveUrl || Component) return;
    let active = true;
    setUrl(undefined);
    void resolveUrl(src)
      .then(result => {
        if (active) setUrl(result);
      })
      .catch(() => {
        if (active) setUrl(undefined);
      });
    return () => {
      active = false;
    };
  }, [resolveUrl, src, Component]);
  if (Component) return <Component element={element} {...props} />;
  return (
    <ElementFrame element={element} {...props}>
      {element.metaInfo &&
      element.metaInfo.type !== "local" &&
      element.metaInfo.type !== "remote" ? (
        <HostSupportHint kind="video" />
      ) : (
        <video
          playsInline
          preload="metadata"
          src={resolveUrl ? url : element.src}
          controls
          className="max-h-full w-full"
        />
      )}
    </ElementFrame>
  );
}
