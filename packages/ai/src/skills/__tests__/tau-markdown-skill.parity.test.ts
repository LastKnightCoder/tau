import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { INTERNAL_SKILLS } from "../internal";
import { buildTauMarkdownSkillArtifacts } from "../../../../../scripts/build-tau-markdown-skill.mjs";

it("原生语法和节点资料变更后，内置 Skill 产物与构建结果一致", () => {
  const { files } = buildTauMarkdownSkillArtifacts();
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(readFileSync(file.path, "utf8"), file.path).toBe(file.content);
  }
});

it("每篇扩展说明都能从语法目录按需读取，主文不内联各节点全文", async () => {
  const skill = INTERNAL_SKILLS.find(item => item.folderName === "tau-markdown");
  if (!skill?.readResource) throw new Error("缺少可读取资料的 Tau Markdown Skill");
  const lines = readFileSync(
    new URL("../../../../markdown/README.md", import.meta.url),
    "utf8"
  ).split(/\r?\n/);
  const start = lines.indexOf("<!-- tau-markdown-skill:start -->");
  const end = lines.indexOf("<!-- tau-markdown-skill:end -->");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start + 1);
  expect(skill.readmeContent).toContain(
    lines
      .slice(start + 1, end)
      .join("\n")
      .trim()
  );
  const root = fileURLToPath(new URL("../../../../editor/src/extensions/", import.meta.url));
  const sources = globSync("*/tau-markdown.md", { cwd: root });
  expect(sources.length).toBeGreaterThan(0);
  const paths = sources.map(file => `references/${dirname(file)}.md`);
  const links = Array.from(
    skill.readmeContent.matchAll(/\]\((references\/[^)]+\.md)\)/g),
    match => match[1]
  );
  expect(new Set(links)).toEqual(new Set(paths));
  expect(new Set(skill.resourcePaths)).toEqual(new Set(paths));
  for (const [index, file] of sources.entries()) {
    const original = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n").trim();
    expect(skill.readmeContent).not.toContain(original);
    expect((await skill.readResource(paths[index]))?.trim(), file).toBe(original);
  }
  expect(await skill.readResource("constructor")).toBeUndefined();
});
