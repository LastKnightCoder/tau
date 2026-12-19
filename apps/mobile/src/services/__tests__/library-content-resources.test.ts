// @vitest-environment node
import { expect, it } from "vitest";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { WEBVIEW_ELEMENT } from "@tau/db-schema/content-resources";
import {
  assertContentResourceUrl,
  createNodeDocument,
  NodeTree,
  prepareNodeResourceUpdate,
  readNodeDocument,
  storedContentResourceLookup,
} from "@tau/collaboration";
import * as Y from "yjs";
import { prepareLibraryContentResources } from "../library-content-resources";

it("已删除旧图和旧封面可由同一正文的检查点确认，不能借用其他正文或过期修订", async () => {
  const image = await prepareContentContract("tau.image", {
    type: "image",
    kind: "block",
    dataVersion: 1,
    isVoid: true,
    resources: [{ path: "url", kind: "image" }],
  });
  const contracts = { [image.id]: image.contract };
  const url = "https://cdn.example.org/photo.jpg?Signature=old";
  const bannerBg = "https://cdn.example.org/cover.png?Expires=123";
  const doc = await createNodeDocument(
    { documentId: "existing", baselineId: "baseline", epoch: 0 },
    {
      title: "",
      bannerBg,
      bannerPosition: "center",
      content: [
        {
          type: "image",
          collabId: "img",
          tauContract: image.id,
          url,
          children: [{ type: "formatted", text: "" }],
        },
      ],
    },
    contracts
  );
  const tree = new NodeTree(doc);
  try {
    tree.removeNode("img", "user");
    const content = readNodeDocument(doc).content;
    expect(content).toEqual([]);
    const state = Uint8Array.from(Y.encodeStateAsUpdate(doc));
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", state)), byte =>
      byte.toString(16).padStart(2, "0")
    ).join("");
    const lookup = (documentId: string, revision: string) =>
      storedContentResourceLookup(() => ({
        documentId,
        revision,
        content,
        contracts,
        checkpoint: () => ({ state, hash, projectionRevision: "before" }),
      }));
    const retained = lookup("existing", "before");
    const seen = new Set<string>();
    const result = await prepareNodeResourceUpdate(
      state,
      async (reference, field) => {
        assertContentResourceUrl(reference, field, retained);
        seen.add(reference);
        return reference;
      },
      () => undefined
    );
    expect(result).toBeNull();
    expect(seen).toEqual(new Set([url, bannerBg]));
    expect(lookup("other", "before")(url)).toBe(false);
    expect(lookup("existing", "after")(url)).toBe(false);
    expect(retained(url + "2")).toBe(false);
    doc.getMap("meta").set("documentId", "local:" + "a".repeat(64));
    const legacy = Uint8Array.from(Y.encodeStateAsUpdate(doc));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", legacy)), byte =>
      byte.toString(16).padStart(2, "0")
    ).join("");
    const withAlias = (stateHash: string, visible: readonly unknown[]) =>
      storedContentResourceLookup(() => ({
        documentId: "existing",
        revision: "before",
        librarySourceId: "library",
        stateHash,
        content: visible,
        contracts,
        checkpoint: () => ({ state: legacy, hash: digest, projectionRevision: "before" }),
      }));
    expect(withAlias(digest, content)(url)).toBe(true);
    expect(withAlias(hash, content)(url)).toBe(false);
    expect(withAlias(digest, [{ text: "other" }])(url)).toBe(false);
  } finally {
    tree.dispose();
    doc.destroy();
  }
});

it("旧签名图片可随原文保留，网页导航和普通文字不能替新增的临时附件作证", async () => {
  const image = await prepareContentContract("tau.image", {
    type: "image",
    kind: "block",
    dataVersion: 1,
    isVoid: true,
    resources: [{ path: "url", kind: "image" }],
  });
  const web = await prepareContentContract("tau.webview", WEBVIEW_ELEMENT);
  const contracts = { [image.id]: image.contract, [web.id]: web.contract };
  const old = "https://cdn.example.org/a.jpg?Expires=10&Signature=old";
  const other = "https://example.org/search?q=hello&lang=zh#section";
  const photo = {
    type: "image",
    url: old,
    alt: old + "2",
    tauContract: image.id,
    children: [{ text: "" }],
  };
  const page = { type: "webview", url: other, tauContract: web.id, children: [{ text: "" }] };
  const access = {
    previous: async () => ({ content: [photo, page], contracts }),
    check: () => undefined,
    prepare: async () => {
      throw new Error("不应请求网络");
    },
  };
  const result = await prepareLibraryContentResources(
    [{ ...photo, alt: "新说明" }, page],
    contracts,
    access
  );
  expect(result.content[0]?.url).toBe(old);
  expect(result.content[1]?.url).toBe(other);
  for (const url of [other, old + "2", "http://127.0.0.1:8200/preview.png"]) {
    await expect(
      prepareLibraryContentResources([{ ...photo, url }], contracts, access)
    ).rejects.toThrow("本地附件");
  }
});

it("冷写资源按契约改写嵌套属性，异步期间的后续输入不污染已捕获候选", async () => {
  const contract = await prepareContentContract("test.figure", {
      type: "figure",
      kind: "block",
      dataVersion: 1,
      resources: [
        { path: "url", kind: "image" },
        { path: "items[].src", kind: "file" },
      ],
    }),
    original = [
      {
        type: "figure",
        tauContract: contract.id,
        url: "~/.editor/resources/a.png",
        ordinary: "~/.editor/resources/private.db",
        items: [{ src: "~/.editor/resources/b.pdf" }],
        children: [{ text: "body" }],
      },
    ],
    contracts = { [contract.id]: contract.contract };
  const before = structuredClone(original),
    calls: string[] = [];
  const result = await prepareLibraryContentResources(original, contracts, {
    check: () => undefined,
    prepare: async reference => {
      calls.push(reference);
      original[0].url = "later-input";
      return `tau-resource:${(reference.endsWith("a.png") ? "a" : "b").repeat(64)}`;
    },
  });
  expect(result.content[0]?.url).toBe(`tau-resource:${"a".repeat(64)}`);
  expect(result.content[0]?.ordinary).toBe(before[0].ordinary);
  expect(result.content[0]?.items).toEqual([{ src: `tau-resource:${"b".repeat(64)}` }]);
  expect(calls).toEqual([before[0].url, before[0].items[0].src]);
  expect(contracts).toEqual({ [contract.id]: contract.contract });
});
it("任何附件失败或作用域失效时不交付半份候选，原节点原件保留", async () => {
  const contract = await prepareContentContract("test.image", {
      type: "image",
      kind: "block",
      dataVersion: 1,
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    }),
    content = [
      { type: "image", tauContract: contract.id, url: "local-file", children: [{ text: "" }] },
    ],
    before = structuredClone(content);
  await expect(
    prepareLibraryContentResources(
      content,
      { [contract.id]: contract.contract },
      {
        check: () => undefined,
        prepare: async () => {
          throw new Error("file unavailable");
        },
      }
    )
  ).rejects.toThrow("file unavailable");
  expect(content).toEqual(before);
  let active = true;
  await expect(
    prepareLibraryContentResources(
      content,
      { [contract.id]: contract.contract },
      {
        check: () => {
          if (!active) throw new Error("DATABASE_REPLACED");
        },
        prepare: async () => {
          active = false;
          return "prepared";
        },
      }
    )
  ).rejects.toThrow("DATABASE_REPLACED");
  expect(content).toEqual(before);
});
