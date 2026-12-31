import { INTERNAL_SKILLS } from "@tau/ai/skills/internal";
import { must } from "../main/test-support";

// 隔离评测只注册正文工具，直接提供与两端 Agent 按需读取相同的语法和表格资料。
export async function loadTableEditingHelp() {
  const skill = must(
    INTERNAL_SKILLS.find(item => item.folderName === "tau-markdown"),
    "Tau Markdown Skill"
  );
  const table = must(await skill.readResource?.("references/table.md"), "原生表格语法");
  return [skill.readmeContent, table].join("\n\n");
}
