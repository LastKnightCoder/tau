/** 图片解码与框选渲染在平台层可能无法取消，提交结果之前仍需核对请求。 */
export class ReaderRequest {
  private active?: AbortController;
  start() {
    this.cancel();
    this.active = new AbortController();
    return this.active;
  }
  cancel() {
    this.active?.abort();
    this.active = undefined;
  }
  current(task: AbortController) {
    return task === this.active && !task.signal.aborted;
  }
}
