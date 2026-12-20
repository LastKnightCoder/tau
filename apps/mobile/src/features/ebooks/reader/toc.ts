import type { EbookTocItem } from "@tau/epub-engine";
export interface FlattenedTocItem {
  id: string;
  label: string;
  href?: string | null;
  pageIndex?: number;
  level: number;
}

export function flattenEbookToc(
  items: readonly EbookTocItem[] | undefined,
  level = 0
): FlattenedTocItem[] {
  if (!items?.length) return [];
  const out: FlattenedTocItem[] = [];
  items.forEach((item, idx) => {
    out.push({
      id: `${level}-${idx}-${item.href ?? item.label}`,
      label: item.label,
      href: item.href,
      level,
    });
    if (item.subitems?.length) {
      out.push(...flattenEbookToc(item.subitems, level + 1));
    }
  });
  return out;
}
