import {
  AudioLines,
  Clapperboard,
  FileText,
  FolderKanban,
  Layers,
  PenLine,
  Puzzle,
  type LucideIcon,
} from "lucide-react";
import { useEntityKindMeta, type KindIcon } from "@/components/EntityKind";
import type { PinnedContentKind } from "@/services/pinned-cards";
import { pinnedCardsTranslator } from "./i18n";

const BASE_META: Record<
  PinnedContentKind,
  { label: () => string; icon: LucideIcon; tone: string }
> = {
  card: {
    label: () => pinnedCardsTranslator.t("type.card"),
    icon: Layers,
    tone: "bg-ok-soft text-ok",
  },
  article: {
    label: () => pinnedCardsTranslator.t("type.article"),
    icon: FileText,
    tone: "bg-info-soft text-info",
  },
  "project-item": {
    label: () => pinnedCardsTranslator.t("type.project-item"),
    icon: FolderKanban,
    tone: "bg-tag-4-soft text-tag-4",
  },
  "diary-moment": {
    label: () => pinnedCardsTranslator.t("type.diary-moment"),
    icon: PenLine,
    tone: "bg-warn-soft text-warn",
  },
  "plugin-entity": {
    label: () => pinnedCardsTranslator.t("type.plugin-entity"),
    icon: Puzzle,
    tone: "bg-tag-5-soft text-tag-5",
  },
  "video-note-item": {
    label: () => pinnedCardsTranslator.t("type.video-note-item"),
    icon: Clapperboard,
    tone: "bg-info-soft text-info",
  },
  "audio-note-item": {
    label: () => pinnedCardsTranslator.t("type.audio-note-item"),
    icon: AudioLines,
    tone: "bg-info-soft text-info",
  },
};

export function usePinnedKindMeta(
  kind: PinnedContentKind,
  refId: number
): { label: string; icon: KindIcon; tone: string } {
  const base = BASE_META[kind];
  const fallback = { label: base.label(), icon: base.icon };
  const resolved = useEntityKindMeta({ kind, id: refId }, fallback);
  return {
    label: resolved.label,
    icon: resolved.icon,
    tone: base.tone,
  };
}
