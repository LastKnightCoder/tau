import { useEffect, useState } from "react";
import { pdfSourceFingerprint } from "./nativeAnnotationSource";

export function usePdfSourceFingerprint(bytes: Uint8Array | null, attempt = 0) {
  const [source, setSource] = useState<{
    bytes: Uint8Array;
    fingerprint: string;
    attempt: number;
  } | null>(null);
  useEffect(() => {
    let active = true;
    if (bytes)
      void pdfSourceFingerprint(bytes)
        .catch(() => "")
        .then(fingerprint => {
          if (active) setSource({ bytes, fingerprint, attempt });
        });
    return () => {
      active = false;
    };
  }, [bytes, attempt]);
  return source?.bytes === bytes && source.attempt === attempt ? source.fingerprint : null;
}
