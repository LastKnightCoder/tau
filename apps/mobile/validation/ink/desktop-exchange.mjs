export default async function exchange(page, edit) {
  await page.setViewportSize({ width: 1360, height: 880 });
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "跨端互编" });
  await button("互编").click();
  await dialog.locator("input[type=file]").setInputFiles("input.tauink");
  await dialog.getByText("已读取文件，请检查导入内容").waitFor();
  await button("检查导入").click();
  await button("确认导入").click();
  await dialog.waitFor({ state: "detached" });
  if (edit) {
    const box = await page.getByLabel("书写与对照画布").boundingBox();
    const scale = Math.min(box.width / 960, box.height / 500);
    const move = (x, y) =>
      page.mouse.move(
        box.x + box.width / 2 + (x - 480) * scale,
        box.y + box.height / 2 + (y - 250) * scale
      );
    await button("橡皮").click();
    await move(420, 165);
    await page.mouse.down();
    await move(420, 215);
    await page.mouse.up();
    await button("压感笔").click();
    await move(240, 320);
    await page.mouse.down();
    await move(390, 380);
    await page.mouse.up();
  }
  const downloaded = page.waitForEvent("download");
  await button("互编").click();
  await button("保存交换稿").click();
  await (await downloaded).saveAs("return.tauink");
}
