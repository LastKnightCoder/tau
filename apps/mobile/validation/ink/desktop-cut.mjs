export default async function cut(page) {
  await page.setViewportSize({ width: 1360, height: 880 });
  const canvas = page.getByLabel("书写与对照画布");
  const button = name => page.getByRole("button", { name, exact: true });
  await page.locator("input[type=file]").setInputFiles("original.json");
  await page.waitForFunction(() => document.querySelector("select").value === "imported");
  async function verify(cut) {
    const alpha = await canvas.evaluate(c => {
      const scale = Math.min(c.width / 960, c.height / 500);
      const ctx = c.getContext("2d");
      return [180, 420, 660].map(
        x =>
          ctx.getImageData(
            Math.round(c.width / 2 + (x - 480) * scale),
            Math.round(c.height / 2 - 60 * scale),
            1,
            1
          ).data[3]
      );
    });
    if (alpha[0] < 200 || alpha[2] < 200 || (cut ? alpha[1] !== 0 : alpha[1] < 200))
      throw Error("桌面切口核对失败 " + alpha.join(","));
    return alpha;
  }
  const original = await verify(false);
  await button("橡皮").click();
  const rect = await canvas.boundingBox();
  const scale = Math.min(rect.width / 960, rect.height / 500);
  const x = value => rect.x + rect.width / 2 + (value - 480) * scale;
  const y = rect.y + rect.height / 2 - 60 * scale;
  // 桌面橡皮半径为 15 CSS px，首尾端点各内收一个半径。
  await page.mouse.move(x(360) + 15, y);
  await page.mouse.down();
  await page.mouse.move(x(480) - 15, y, { steps: 4 });
  await page.mouse.up();
  const erased = await verify(true);
  await button("撤销").click();
  const undo = await verify(false);
  await button("重做").click();
  const redo = await verify(true);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /导出/ }).click();
  await (await download).saveAs("cut.json");
  await page.screenshot({ path: "desktop.png" });
  return {
    original,
    erased,
    undo,
    redo,
    scale,
    userAgent: await page.evaluate(() => navigator.userAgent),
  };
}
