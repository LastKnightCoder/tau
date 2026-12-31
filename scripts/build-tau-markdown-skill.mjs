#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, "packages/ai/src/skills/internal");
const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

export function buildTauMarkdownSkillArtifacts() {
  const source = read(path.join(root, "packages/markdown/README.md"));
  const section = source
    .match(/<!-- tau-markdown-skill:start -->([\s\S]*?)<!-- tau-markdown-skill:end -->/)?.[1]
    .trim();
  if (!section) throw new Error("packages/markdown/README.md 缺少 Tau Markdown 语法说明");

  const extensions = path.join(root, "packages/editor/src/extensions");
  const resources = {};
  const links = [];
  for (const slug of readdirSync(extensions).sort()) {
    const file = path.join(extensions, slug, "tau-markdown.md");
    if (!existsSync(file)) continue;
    const content = read(file).trim();
    const title = content.match(/^# ([^\n]+)\n/)?.[1].trim();
    if (!/^[a-z0-9-]+$/.test(slug) || !title || /[\[\]]/.test(title))
      throw new Error(`节点参考的目录名、一级标题或正文无效：${file}`);
    const name = `references/${slug}.md`;
    resources[name] = content + "\n";
    links.push(`- [${title}](${name})`);
  }
  if (!links.length) throw new Error("未找到编辑器扩展的 tau-markdown.md");

  const readme =
    [
      "# Tau Markdown",
      section,
      "## 节点参考",
      "按需读取与当前编辑有关的文件。桌面用 `read_skill_file`，手机用 `read_skill_resource`。未列出的节点保留原有结构，避免猜测属性。",
      links.join("\n"),
    ].join("\n\n") + "\n";
  const banner = "// 由 scripts/build-tau-markdown-skill.mjs 自动生成，请勿手工修改。\n\n";
  return {
    readme,
    resources,
    files: [
      {
        path: path.join(output, "tau-markdown.generated.ts"),
        content:
          banner +
          `export const TAU_MARKDOWN_README = ${JSON.stringify(readme)};\n\n` +
          `export const TAU_MARKDOWN_PATHS = ${JSON.stringify(Object.keys(resources), null, 2)} as const;\n`,
      },
      {
        path: path.join(output, "tau-markdown-resources.generated.ts"),
        content:
          banner +
          `export const resources: Readonly<Record<string, string>> = ${JSON.stringify(resources, null, 2)};\n`,
      },
    ],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { resources, files } = buildTauMarkdownSkillArtifacts();
  const check = process.argv.includes("--check");
  for (const file of files) {
    if (existsSync(file.path) && readFileSync(file.path, "utf8") === file.content) continue;
    if (check) throw new Error(`${file.path} 已过期，请运行 pnpm docs:skill:build`);
    writeFileSync(file.path, file.content);
  }
  console.log(
    `[tau-markdown-skill] ${check ? "OK" : "built"} references=${Object.keys(resources).length}`
  );
}
