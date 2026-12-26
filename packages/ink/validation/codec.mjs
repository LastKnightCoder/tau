// 交换格式只随 Lab 构建。单笔复用独立实例，整页的临时内存随本次转换释放。
export function createExchangeCodec(source) {
  const module = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(source);
  let board;
  function convert(text, packing, instance, method) {
    const { memory, packet_input, packet_output } = instance;
    const data = new TextEncoder().encode(text);
    const address = packet_input(data.length);
    if (!address) throw Error("互编稿超出容量");
    new Uint8Array(memory.buffer, address, data.length).set(data);
    const size = instance[method](packing);
    if (!size) throw Error("互编稿损坏或版本不支持");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(memory.buffer, packet_output(), size)
    );
  }

  return {
    board(text, packing) {
      board ??= new WebAssembly.Instance(module).exports;
      return convert(text, packing, board, "board_convert");
    },
    transfer(text, packing) {
      return convert(text, packing, new WebAssembly.Instance(module).exports, "packet_convert");
    },
  };
}
