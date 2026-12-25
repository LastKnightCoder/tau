import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useStage } from "@embedpdf/react/stage";
import type { NativePdfSource } from "../../../services/ebooks";
import { toast } from "../../../components/toast";
import { ebooksT } from "../i18n";
import { nativePdf } from "./nativePdf";

interface Link {
  index: number;
  uri: string | null;
  rect: [number, number, number, number];
}
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function NativePdfLinks({
  source,
  index,
  transform,
}: {
  source: NativePdfSource;
  index: number;
  transform: { pageToViewRect: (box: Box) => Box };
}) {
  const [links, setLinks] = useState<Link[]>([]);
  const stage = useStage();
  useEffect(() => {
    let active = true;
    setLinks([]);
    void nativePdf(source)
      .call<Link[]>({ kind: "links", index })
      .then(rows => {
        if (active) setLinks(rows);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [source, index]);
  return links.map(({ index: target, uri, rect: [x, y, width, height] }, i) => {
    const box = transform.pageToViewRect({ x, y, width, height });
    return (
      <button
        key={i}
        type="button"
        className="absolute z-10"
        aria-label={uri ?? ebooksT("page", { page: target + 1 })}
        style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
        onClick={e => {
          e.stopPropagation();
          if (uri) void openUrl(uri).catch(() => toast.error(ebooksT("link.failed")));
          else stage.goToPage(target);
        }}
      />
    );
  });
}
