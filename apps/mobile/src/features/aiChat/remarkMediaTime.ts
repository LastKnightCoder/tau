interface Node {
  type: string;
  value?: string;
  children?: Node[];
  data?: Record<string, unknown>;
}

// 只处理普通 Markdown 文本，保留代码、链接与原始消息。
export function remarkMediaTime() {
  function visit(node: Node) {
    if (!node.children || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap(child => {
      if (child.type !== "text" || !child.value) {
        visit(child);
        return [child];
      }
      const result: Node[] = [];
      const value = child.value;
      let start = 0;
      for (const match of value.matchAll(/\[(?:(\d{1,3}):)?(\d{1,3}):([0-5]\d)\]/g)) {
        const [, hours, minutes, seconds] = match;
        if (hours && Number(minutes) > 59) continue;
        const time = Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
        if (match.index > start)
          result.push({ type: "text", value: value.slice(start, match.index) });
        result.push({
          type: "mediaTime",
          data: { hName: "span", hProperties: { className: "media-time", "data-time": time } },
          children: [{ type: "text", value: match[0] }],
        });
        start = match.index + match[0].length;
      }
      if (!start) return [child];
      if (start < value.length) result.push({ type: "text", value: value.slice(start) });
      return result;
    });
  }
  return visit;
}
