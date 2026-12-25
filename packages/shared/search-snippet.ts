/** 引用和文字样式可以嵌套，普通方括号仍属于正文。 */
function directiveText(raw: string): string {
  const tokens =
    /:(?:content-link|chat-ref|pdfref|ebookref|vlref|tau-node|styled-text|underline|color|gradient|highlight)\[|:{3,}(?:file-attachment|audio|video|detail|highlight-block|columns?|note|tip|warning|info|danger|underline)\b|:time(?=\{)|\\[\\[\]]|[\[\]]/g;
  // 索引切块可能截断属性，JSON 字符串内的右花括号也不能提前结束属性。
  const attributes = /\{(?:[^"}]|"[^"]*(?:"|$))*(?:\}|$)/y;
  const brackets: boolean[] = [];
  let text = "";
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(raw))) {
    const token = match[0];
    text += raw.slice(start, match.index);
    if (token.startsWith("\\")) {
      text += token.slice(1);
    } else if (token.endsWith("[")) {
      brackets.push(token !== "[");
      if (token === "[") text += token;
    } else if (token === "]" && !brackets.pop()) {
      text += token;
    } else {
      attributes.lastIndex = tokens.lastIndex;
      const attrs = attributes.exec(raw);
      if (attrs) {
        tokens.lastIndex = attributes.lastIndex;
        if (token.endsWith("file-attachment")) {
          text += /\bfileName="([^"]*)"/.exec(attrs[0])?.[1] ?? "";
        }
      }
    }
    start = tokens.lastIndex;
  }
  return text + raw.slice(start);
}

export function stripSnippetDirectives(raw: string): string {
  if (!raw.includes(":") && !raw.includes("=") && !raw.includes("tau.contract-payload"))
    return raw.trim();
  const text = directiveText(raw.replace(/:::tau-node\{[\s\S]*?(?:\n:::(?=\s|$)|$)/g, ""));
  // 从属性中间开始的切片没有可配对的指令头，避免把残留载荷当作正文。
  if (
    /tau\.contract-payload|&quot;\w+&quot;:|\b(?:refId|contentId|pdfId|bookId|resourceId|annotationId)=\d|\b(?:localFilePath|filePath|metaInfo|json|session|entry|databaseName)="/.test(
      text
    )
  ) {
    return "";
  }
  return text.replace(/^[ \t]*:{3,}[ \t]*$/gm, " ").trim();
}

export function cleanSnippetText(raw: string): string {
  return stripSnippetDirectives(raw)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>+\s?/gm, "")
    .replace(/(\*{1,3}|~~|`)(\S(?:[^\n]*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

export function distinctSnippet(snippet: string, visible: string): string {
  const excerpt = snippet.replace(/\s+/g, "").replace(/^…|…$/g, "");
  return visible.replace(/\s+/g, "").includes(excerpt) ? "" : snippet;
}
