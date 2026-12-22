import { test, expect, type ElectronApplication } from "@playwright/test";
import { createServer } from "node:http";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  availablePort,
  createSandbox,
  disposeSandbox,
  invoke,
  launch,
} from "./content-production/harness";

test("对话可编辑当前画布和未打开白板的指定页，截图不串页并保留当前视图", async () => {
  test.setTimeout(135000);
  const dir = await createSandbox("tau-agent-whiteboard-ui-"),
    port = await availablePort();
  let running: ElectronApplication | undefined,
    completed = false;
  let releaseFirstBatch!: () => void;
  const firstBatchVisible = new Promise<void>(resolve => {
    releaseFirstBatch = resolve;
  });
  const offered: string[][] = [];
  const captures: { summary: string; images: string[] }[] = [];
  const region = { x: -100, y: -50, width: 700, height: 300 };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const names = (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name);
    offered.push(names);
    const history = body.messages as { role: string; content: unknown; tool_call_id?: string }[];
    const result = (id: string) =>
      history.find(m => m.role === "tool" && m.tool_call_id === id)?.content;
    const context = result("board-context"),
      written = result("board-write");
    const geometry = { x: 32, y: 32, width: 180, height: 82, rotation: 0 };
    const target = String(context ?? "").match(/"target"\s*:\s*"([^"]+)"/)?.[1];
    const parsed = written && typeof written === "string" ? JSON.parse(written) : undefined;
    const read = result("board-read"),
      changed = result("board-label");
    const diagram = result("board-diagram");
    const shot = result("board-shot"),
      crop = result("board-crop");
    // 只从下一次出站模型请求中取图，覆盖渲染端、IPC 和原生会话上下文。
    const remoteShot = result("other-shot");
    if ((shot && !changed) || remoteShot) {
      const images = history.flatMap(message =>
        message.role === "user" && Array.isArray(message.content)
          ? message.content
              .filter(block => block.type === "image_url")
              .map(block => block.image_url.url)
          : []
      );
      captures.push({ summary: String(remoteShot ?? crop ?? shot), images });
    }
    let tool: { id: string; name: string; args: Record<string, unknown> } | undefined;
    if (!context) tool = { id: "board-context", name: "get_whiteboard_context", args: {} };
    else if (target && !written)
      tool = {
        id: "board-write",
        name: "apply_whiteboard_operations",
        args: {
          target,
          requestId: "ui-test",
          operations: [
            {
              kind: "shape",
              id: "step",
              text: "接单校验",
              geometry: { ...geometry, width: 66, height: 16 },
            },
            {
              kind: "text",
              id: "result",
              text: "通过",
              fontFamily: "serif",
              format: { italic: true, color: "green" },
              geometry: { ...geometry, x: 310 },
            },
            { kind: "connect", id: "line", from: "step", to: "result" },
          ],
        },
      };
    else if (parsed?.ids && !read)
      tool = {
        id: "board-read",
        name: "read_whiteboard_elements",
        args: { target, ids: [parsed.ids.result] },
      };
    else if (parsed?.ids && read && !shot)
      tool = {
        id: "board-shot",
        name: "capture_whiteboard",
        args: { target, ids: [parsed.ids.step, parsed.ids.result] },
      };
    else if (shot && !crop)
      tool = { id: "board-crop", name: "capture_whiteboard", args: { target, region } };
    else if (parsed?.ids && read && !changed)
      tool = {
        id: "board-label",
        name: "apply_whiteboard_operations",
        args: {
          target,
          requestId: "ui-label",
          beforeRevision: parsed.revision,
          operations: [
            { kind: "update", id: parsed.ids.result, text: "归档", geometry: { x: 350 } },
            {
              kind: "update",
              id: parsed.ids.line,
              text: "完成",
              labelPosition: 0.25,
              labelOffset: { x: 0, y: 64 },
            },
          ],
        },
      };
    else if (changed && !diagram)
      tool = {
        id: "board-diagram",
        name: "apply_whiteboard_operations",
        args: {
          target,
          requestId: "diagram",
          operations: [
            {
              kind: "text",
              id: "title",
              text: "验收流程",
              textLevel: "title",
              geometry: { x: 420, y: 0, width: 220, height: 30 },
            },
            {
              kind: "shape",
              id: "start",
              text: "发起",
              geometry: { x: 420, y: 640, width: 98, height: 36 },
            },
            {
              kind: "shape",
              id: "check",
              text: "检查并对比每一项业务数据",
              shape: "cylinder",
              textLevel: "heading",
              geometry: { x: 420, y: 210, width: 98, height: 36 },
            },
            {
              kind: "shape",
              id: "finish",
              text: "结束",
              geometry: { x: 420, y: 105, width: 98, height: 36 },
            },
            {
              kind: "connect",
              id: "skip",
              from: "start",
              to: "finish",
              fromSide: "top",
              toSide: "bottom",
              waypoints: [
                { x: 469, y: 605 },
                { x: 572, y: 605 },
                { x: 572, y: 185 },
                { x: 469, y: 185 },
              ],
            },
          ],
        },
      };
    else if (diagram && !result("other-create"))
      tool = {
        id: "other-create",
        name: "manage_whiteboard",
        args: { action: "create", title: "后台校对", pages: ["首页", "验收清单"] },
      };
    else if (diagram && !result("other-list"))
      tool = { id: "other-list", name: "list_whiteboards", args: { keyword: "验收清单" } };
    else if (diagram && !remoteShot) {
      const first = JSON.parse(String(result("other-list"))).whiteboards[0];
      if (!result("other-context"))
        tool = {
          id: "other-context",
          name: "get_whiteboard_context",
          args: { whiteboardId: first.whiteboardId, contentId: first.pages[1].id },
        };
      else {
        const { target } = JSON.parse(String(result("other-context")));
        if (!result("other-write"))
          tool = {
            id: "other-write",
            name: "apply_whiteboard_operations",
            args: {
              target,
              requestId: "background",
              operations: [{ kind: "shape", id: "item", text: "仅写入第二页", geometry }],
            },
          };
        else
          tool = {
            id: "other-shot",
            name: "capture_whiteboard",
            args: { target, ids: [JSON.parse(String(result("other-write"))).ids.item] },
          };
      }
    }
    if (tool?.id === "board-read") await firstBatchVisible;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (delta: object, finish_reason: string | null = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "ui",
            object: "chat.completion.chunk",
            created: 1,
            model: "board-test",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n"
      );
    send({ role: "assistant" });
    if (tool) {
      send({
        tool_calls: [
          {
            index: 0,
            id: tool.id,
            type: "function",
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      });
      send({}, "tool_calls");
    } else {
      completed = Boolean(remoteShot);
      send({ content: completed ? "已完成白板编辑" : "读取失败" });
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  try {
    await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + port;
    await writeFile(
      join(dir, "home/.editor/setting.json"),
      JSON.stringify({
        llmProviders: [
          {
            id: "board-test",
            name: "白板联调",
            baseUrl: url + "/v1",
            apiKey: "local-test",
            api: "openai-completions",
            models: [
              {
                id: "board-test",
                name: "白板联调",
                reasoning: false,
                input: ["text", "image"],
                contextWindow: 131072,
                maxTokens: 4096,
              },
            ],
          },
        ],
        llmUsageSettings: { chat: { providerId: "board-test", modelId: "board-test" } },
        agentPermission: { mode: "acceptEdits" },
      })
    );
    const { app } = await launch(
      dir,
      await availablePort(),
      app => {
        running = app;
      },
      url
    );
    const windows = await Promise.all(
      app
        .windows()
        .map(async page => ({ page, role: await page.evaluate(() => window.electron?.windowRole) }))
    );
    const page = windows.find(w => w.role === "main")?.page;
    if (!page)
      throw new Error(
        "未找到主窗口 " + JSON.stringify(windows.map(w => [w.role, w.page.url().split("/").pop()]))
      );
    await invoke(page, "create-or-connect-database", "default.db");
    const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    });
    await invoke(page, "create-card", {
      tags: [],
      isTop: false,
      count: 0,
      contracts: { [paragraph.id]: paragraph.contract },
      content: [
        { type: "paragraph", tauContract: paragraph.id, children: [{ text: "测试资料库" }] },
      ],
    });
    await page.getByText("白板", { exact: true }).first().click();
    await page.getByRole("button", { name: "新建白板" }).first().click();
    await page.getByPlaceholder("未命名白板").fill("协作验证");
    await page.getByRole("button", { name: "创建并打开" }).click();
    const canvas = page.locator("svg[data-whiteboard-canvas]:visible");
    await expect(canvas).toBeVisible();
    const dock = page.locator('aside[aria-label="AI 对话"]:visible');
    const toggle = page.getByTitle("AI 对话 (Ctrl+J)", { exact: true });
    if (await toggle.count()) await toggle.click();
    const input = dock.locator('[contenteditable="true"]:visible').last();
    await input
      .fill("画接单校验和通过两个步骤，连起来，再把通过改为归档", { timeout: 6000 })
      .catch(async error => {
        console.info("界面状态", await page.locator("body").innerText());
        throw error;
      });
    await dock.getByRole("button", { name: "发送", exact: true }).click({ timeout: 8000 });
    await expect(
      canvas.locator('[data-layer="main-elements"]').getByText("接单校验", { exact: true }).first()
    ).toBeVisible();
    await expect(canvas.locator("[data-whiteboard-presence]").getByText("助手")).toBeVisible();
    releaseFirstBatch();
    await expect
      .poll(() => completed, { timeout: 45000 })
      .toBe(true)
      .catch(async error => {
        console.info(
          "对话结果",
          offered.map(tools => tools.filter(n => n.includes("whiteboard"))),
          await dock.innerText()
        );
        throw error;
      });
    expect(captures).toHaveLength(3);
    for (const { summary, images } of captures) {
      expect(images, summary).toHaveLength(1);
      expect(images[0].startsWith("data:image/png;base64,")).toBe(true);
      const png = Buffer.from(images[0].split(",")[1], "base64");
      const { pixelWidth, pixelHeight } = JSON.parse(summary);
      expect(png.readUInt32BE(16)).toBe(pixelWidth);
      expect(png.readUInt32BE(20)).toBe(pixelHeight);
    }
    const frame = JSON.parse(captures[0].summary).region;
    expect(frame.x).toBeLessThanOrEqual(32);
    expect(frame.x + frame.width).toBeGreaterThanOrEqual(490);
    expect(JSON.parse(captures[1].summary).region).toEqual(region);
    const home = join(dir, "home/.editor");
    const logs = (await readdir(home, { recursive: true })).filter(path => path.endsWith(".jsonl"));
    const history = (await Promise.all(logs.map(path => readFile(join(home, path), "utf8")))).join(
      "\n"
    );
    expect(history.includes("board-crop")).toBe(true);
    for (const { images } of captures)
      expect(history.includes(images[0].split(",")[1])).toBe(false);
    expect(offered[0]).toEqual(
      expect.arrayContaining([
        "get_whiteboard_context",
        "read_whiteboard_elements",
        "apply_whiteboard_operations",
      ])
    );
    await expect(
      canvas.locator('[data-layer="main-elements"]').getByText("接单校验", { exact: true }).first()
    ).toBeVisible();
    await expect(
      canvas.locator('[data-layer="main-elements"]').getByText("归档", { exact: true }).first()
    ).toBeVisible();
    await expect(canvas.locator("[data-whiteboard-presence]").getByText("助手")).toHaveCount(0);
    const db = new DatabaseSync(join(dir, "home/.editor/libraries/default/default.db"), {
      readOnly: true,
    });
    try {
      const boards = db
        .prepare("SELECT snapshot FROM whiteboard_documents")
        .all()
        .map(row => JSON.parse(String(row.snapshot)));
      const other = boards.find(board => board.title === "后台校对");
      expect(other.pages[0].children).toEqual([]);
      expect(other.pages[1].children).toMatchObject([
        { body: [{ children: [{ text: "仅写入第二页" }] }] },
      ]);
      expect(JSON.parse(captures[2].summary).pageId).toBe(other.pages[1].id);
      const nodes = boards.find(board => board.title === "协作验证").pages[0].children;
      // 大字号实测会撑高圆柱，指定折点的连线仍应绕开它。
      const find = (text: string) =>
        nodes.find(
          (n: { body?: { children: { text: string }[] }[] }) =>
            n.body?.[0]?.children[0]?.text === text
        );
      const start = find("发起"),
        check = find("检查并对比每一项业务数据"),
        finish = find("结束");
      expect(check.geometry.height).toBeGreaterThan(start.geometry.height);
      expect(check.geometry.y + check.geometry.height).toBeLessThan(start.geometry.y);
      expect(finish.geometry.y + finish.geometry.height).toBeLessThan(check.geometry.y);
      const skip = nodes.find(
        (n: { data: { source?: { bindId: string }; target?: { bindId: string } } }) =>
          n.data.source?.bindId === start.id && n.data.target?.bindId === finish.id
      );
      expect(skip.data.points[0].y).toBe(start.geometry.y);
      expect(
        skip.data.waypoints.some(
          (p: { x: number }) =>
            p.x < check.geometry.x || p.x > check.geometry.x + check.geometry.width
        )
      ).toBe(true);
      expect(find("验收流程").data.fontScale).toBeGreaterThan(check.data.fontScale);
      // 离屏测量曾把行高固定为正文字号的像素值，放大后的标题会被滚动渐隐遮住。
      const title = canvas
        .locator('[data-layer="main-elements"] [data-slate-editor]')
        .filter({ hasText: "验收流程" })
        .first();
      expect(await title.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
      expect(nodes[2].data.source.bindId).toBe(nodes[0].id);
      expect(nodes[2].data.target.bindId).toBe(nodes[1].id);
      expect(nodes[1].geometry.x).toBe(350);
      expect(nodes[2].data.points.at(-1).x).toBe(nodes[1].geometry.x);
      const annotation = canvas
        .locator('[data-layer="main-elements"]')
        .getByText("完成", { exact: true })
        .first();
      await expect(annotation).toBeVisible();
      const anchor = await annotation.evaluate(el => {
        const box = el.closest("foreignObject");
        if (!box) throw new Error("线标缺少定位信息");
        return {
          x: Number(box.getAttribute("x")) + Number(box.getAttribute("width")) / 2,
          y: Number(box.getAttribute("y")) + Number(box.getAttribute("height")) / 2,
        };
      });
      const [source, target] = nodes[2].data.points;
      // 两个文字框实测高度不同，斜线上线标的落点应沿路径投影检查。
      const dx = target.x - source.x,
        dy = target.y - source.y;
      const distanceRatio =
        ((anchor.x - source.x) * dx + (anchor.y - 64 - source.y) * dy) / (dx * dx + dy * dy);
      expect(distanceRatio).toBeCloseTo(0.25, 3);
      expect(anchor.y).toBeGreaterThan(Math.max(source.y, target.y));
      // 助手改字时应保留正文格式和配对墨色。
      expect(nodes[1].body[0].children[0]).toMatchObject({
        text: "归档",
        italic: true,
        color: expect.any(String),
        darkColor: expect.any(String),
      });
      expect(nodes[1].data.fontFamily).toBe("serif");
      expect(nodes[0].id).toMatch(/^agent-/);
      expect(nodes[0].geometry.x).toBe(32);
      const fits = await canvas
        .getByText("接单校验", { exact: true })
        .first()
        .evaluate(label => {
          const box = label.closest("foreignObject")?.getBoundingClientRect();
          if (!box) throw new Error("未找到文字所属图形");
          const range = document.createRange();
          range.selectNodeContents(label);
          const text = range.getBoundingClientRect();
          return text.height > 0 && text.top >= box.top && text.bottom <= box.bottom;
        });
      expect(fits).toBe(true);
      expect(nodes[2].data.points[0].y).toBe(nodes[0].geometry.y + nodes[0].geometry.height / 2);
    } finally {
      db.close();
    }
  } finally {
    releaseFirstBatch();
    await disposeSandbox(dir, running);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
