import { useContentChatI18n } from "../chat.i18n";
import { memo, useMemo, type ReactNode } from "react";
import { MARKDOWN_LINK_CLASS, MarkdownRenderer } from "@tau/chat-ui/conversation";
import { useController } from "./context";

const CITE_HREF = "#tau-cite-";
const TS_HREF = "#tau-ts-";

/** 解析 mm:ss 或 h:mm:ss 为总秒数 */
export function parseCitationTimestamp(raw: string): number | null {
  const parts = raw.split(":").map(Number);
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts;
    return s < 60 ? m * 60 + s : null;
  }
  const [h, m, s] = parts;
  return m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
}

/**
 * [n] 段落引用与 [mm:ss] / [h:mm:ss] 视频时间戳引用 → 可点击链接
 * （跳过已是 Markdown 链接的 [x](…) 与脚注定义 [x]:）
 */
export const linkCites = (text: string) =>
  text
    .replace(/\[(\d{1,2}:\d{2}(?::\d{2})?)\](?![(:])/g, (full, ts: string) => {
      const sec = parseCitationTimestamp(ts);
      return sec === null ? full : `[${ts}](${TS_HREF}${sec})`;
    })
    .replace(/\[(\d{1,3})\](?![(:])/g, (_, n: string) => `[${n}](${CITE_HREF}${n})`);

/**
 * AI 回答：与桌面同一个 Markdown 渲染（排版、代码块、公式、内容引用），
 * 另把 [n] 段落引用与 [mm:ss] 视频时间戳画成徽标，点击滚回原文或跳转播放进度。
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const { t } = useContentChatI18n();
  const controller = useController();
  const components = useMemo(
    () => ({
      a: ({ href, children }: { href?: string; children?: ReactNode }) => {
        if (href?.startsWith(TS_HREF)) {
          const seconds = Number(href.slice(TS_HREF.length));
          return (
            <button
              type="button"
              title={t("cite.seek")}
              onClick={() => controller.seekVideo(seconds)}
              className="bg-accent-soft text-accent-text hover:bg-accent hover:text-ink-inverse font-tau-mono mx-px inline-flex h-[18px] items-center rounded-[5px] px-1.5 align-[1px] text-[10.5px] leading-none font-semibold tabular-nums transition-colors"
            >
              {children}
            </button>
          );
        }
        if (href?.startsWith(CITE_HREF)) {
          const index = Number(href.slice(CITE_HREF.length));
          return (
            <button
              type="button"
              title={t("cite.locate")}
              onClick={() => controller.scrollToBlock(index)}
              className="bg-accent-soft text-accent-text hover:bg-accent hover:text-ink-inverse mx-px inline-grid h-[17px] min-w-[17px] place-items-center rounded-[5px] px-1 align-[1px] text-[10.5px] leading-none font-semibold"
            >
              {children}
            </button>
          );
        }
        return (
          <a href={href} target="_blank" rel="noreferrer" className={MARKDOWN_LINK_CLASS}>
            {children}
          </a>
        );
      },
    }),
    [controller, t]
  );
  return (
    <MarkdownRenderer
      content={linkCites(text)}
      components={components}
      enableDocumentReference
      onReferenceClick={() => void controller.chat.openInTau()}
    />
  );
});
