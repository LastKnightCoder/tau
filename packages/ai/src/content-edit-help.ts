import { TOOL_PAGE_HELP } from "./tool-output";

export const READ_CONTENT_HELP =
  "用 contents.contentId 读取 Tau Markdown 正文和 snapshotId。只有实体 ID 时先调 resolve_entity_content_id。" +
  "续读沿用同一 snapshotId，将 nextRange 传给 range，按顺序拼接 markdown。" +
  TOOL_PAGE_HELP;

export const FIND_CONTENT_HELP =
  "在 get_content_markdown 的 snapshotId 中定位原文，未读取时传 target:{contentId}。支持 exact、normalized、fuzzy。后续编辑沿用返回的 snapshotId 和 matchId。";

export const EDIT_CONTENT_HELP =
  "批量插入、删除、替换或改写全文。沿用 get_content_markdown 或 find_content_ranges 返回的 snapshotId。" +
  "精确修改用 match-id，整块用 block-id 和原文 collabId。全文替换先读完全部页，再用 full-document 并保留版本头。" +
  "保留原生结构、身份和无关属性。涉及格式或节点属性时按需查阅可用的 tau-markdown Skill。dryRun=true 仅预演。";
