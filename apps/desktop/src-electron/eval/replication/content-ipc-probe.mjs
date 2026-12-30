// 独立进程按固定频率发包，主线程阻塞期间发出的探测也要计入往返时间。
let timer;
let pending = 0;
let stopped = false;
const samples = [];
function ping() {
  pending++;
  process.send(performance.now());
}
process.on("message", message => {
  if (message === "start") {
    ping();
    timer = setInterval(ping, 5);
  } else if (message === "stop") {
    clearInterval(timer);
    stopped = true;
  } else {
    samples.push(performance.now() - message);
    pending--;
  }
  if (stopped && !pending) process.send(samples);
});
process.send("ready");
