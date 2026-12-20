// 对话宿主能力：把宿主工具、内置 Skill 与 ask-question 注册到 MobileAiService，按库作用域释放。

import {
  ASK_QUESTION_DESCRIPTION,
  ASK_QUESTION_PARAMETERS,
  ASK_QUESTION_TOOL_NAME,
} from "@tau/shared/chat-core";
import type { MobileAiService } from "../ai";
import { createBookTools } from "./bookTools";
import { createMediaTools } from "./mediaTools";
import { internalSkillSource } from "./skills";
import {
  getContentMarkdownTool,
  getCurrentDateTool,
  searchKnowledgeTool,
  sqlQueryTool,
} from "./readTools";
import { releaseTaskOperationCache } from "./taskOperationLog";
import { TASK_TOOLS } from "./taskTools";
import { FLASHCARD_TOOLS } from "./flashcardTools";
import { NOTE_TOOLS } from "./noteTools";
import { ARTICLE_TOOLS } from "./articleTools";
import { CONTENT_LINK_TOOLS } from "./contentLinkTools";
import { PROJECT_TOOLS } from "./projectTools";
import { POMODORO_TOOLS } from "./pomodoroTools";
import { CONTEXT_TOOLS } from "./contextTools";
import { CONTENT_EDIT_TOOLS } from "./contentEditTools";
import { clearContentEditCachesForDatabase } from "./contentEditEngine";
import { clearReadImagePreviewCache, NETWORK_AND_VISION_TOOLS } from "./networkTools";
import { createMobileImageTools, latestUserImages } from "./imageTools";
import { HOST_TOOL_SOURCE, hostToolId, type HostTool } from "./tool";

const EXECUTION_IDENTITY = "host:mobile-chat:1";

export function hostToolsFor(
  databaseName: string,
  imageDependencies?: Parameters<typeof createMobileImageTools>[1],
  readMessages?: Parameters<typeof createMediaTools>[0]
): readonly HostTool[] {
  return [
    getCurrentDateTool,
    searchKnowledgeTool,
    getContentMarkdownTool,
    ...CONTENT_EDIT_TOOLS,
    sqlQueryTool(() => databaseName),
    ...NOTE_TOOLS,
    ...ARTICLE_TOOLS,
    ...PROJECT_TOOLS,
    ...CONTENT_LINK_TOOLS,
    ...POMODORO_TOOLS,
    ...TASK_TOOLS,
    ...FLASHCARD_TOOLS,
    ...CONTEXT_TOOLS,
    ...createMediaTools(readMessages),
    ...createBookTools(databaseName, readMessages),
    ...NETWORK_AND_VISION_TOOLS,
    ...createMobileImageTools(databaseName, imageDependencies),
  ];
}

/** 注册后返回本库全部宿主工具 id（含 ask-question），供 runs.start 的 toolIds */
export function registerHostCapabilities(service: MobileAiService, databaseName: string) {
  const scope = { databaseName };
  const readMessages: Parameters<typeof createMediaTools>[0] = context => {
    const run = service.runs.getSnapshot(context.runId);
    if (
      !run ||
      run.session.databaseName !== databaseName ||
      run.session.sessionId !== context.session.sessionId
    )
      return [];
    return run.messages;
  };
  const tools = hostToolsFor(
    databaseName,
    {
      readImages: async context => latestUserImages(readMessages(context)),
    },
    readMessages
  );
  const releases: Array<() => void> = [];
  for (const tool of tools)
    releases.push(
      service.tools.register(
        {
          id: hostToolId(tool.name),
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          risk: tool.risk,
          ...(tool.approvalPolicy ? { approvalPolicy: tool.approvalPolicy } : {}),
          sourceId: HOST_TOOL_SOURCE,
          executionIdentity: EXECUTION_IDENTITY,
        },
        (input, context) =>
          tool.execute(
            input && typeof input === "object" ? (input as Record<string, unknown>) : {},
            context
          ),
        scope
      )
    );
  releases.push(
    service.tools.register(
      {
        id: hostToolId(ASK_QUESTION_TOOL_NAME),
        name: ASK_QUESTION_TOOL_NAME,
        description: ASK_QUESTION_DESCRIPTION,
        inputSchema: ASK_QUESTION_PARAMETERS as unknown as Record<string, unknown>,
        risk: "read",
        sourceId: HOST_TOOL_SOURCE,
        executionIdentity: EXECUTION_IDENTITY,
      },
      (input, context) => service.interactions.requestQuestion(input, context),
      scope
    )
  );
  releases.push(service.skills.registerSource(internalSkillSource, scope));
  const toolIds = [...tools.map(tool => hostToolId(tool.name)), hostToolId(ASK_QUESTION_TOOL_NAME)];
  return {
    toolIds,
    dispose: () => {
      clearContentEditCachesForDatabase(databaseName);
      releaseTaskOperationCache(databaseName);
      clearReadImagePreviewCache();
      for (const release of releases.splice(0).reverse()) release();
    },
  };
}
