import Foundation

@main
struct ReplicaRefreshContracts {
  static func main() {
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    let deadline = start.addingTimeInterval(20)
    var results: [Bool] = []
    func refresh() -> ReplicaRefresh {
      ReplicaRefresh(owner: "active", deadline: deadline) { results.append($0) }
    }

    let interrupted = refresh()
    precondition(interrupted.dispatchIfNeeded())
    precondition(!interrupted.dispatchIfNeeded())
    precondition(interrupted.claim(interrupted.id, now: start) > 0)
    precondition(interrupted.claim(interrupted.id, now: start) == 0)
    interrupted.cancel()
    precondition(!interrupted.handoff(owner: "active", now: start))
    interrupted.finish(interrupted.id, outcome: "done", now: start)
    precondition(results == [false], "系统撤销后不接受迟到的成功回执")

    let next = refresh()
    precondition(next.dispatchIfNeeded())
    precondition(next.claim(interrupted.id, now: start) == 0)
    next.finish(next.id, outcome: "done", now: start)
    precondition(next.claim(next.id, now: start) > 0)
    next.finish(interrupted.id, outcome: "done", now: start)
    precondition(results == [false], "旧任务和未领取的任务不得确认")
    next.finish(next.id, outcome: "done", now: start)
    next.cancel()
    precondition(results == [false, true], "正常结束后系统取消不可二次确认")

    let expired = refresh()
    precondition(expired.dispatchIfNeeded())
    precondition(expired.claim(expired.id, now: deadline) == 0)
    expired.cancel()
    let late = refresh()
    precondition(late.dispatchIfNeeded())
    precondition(late.claim(late.id, now: start) > 0)
    precondition(!late.handoff(owner: "active", now: deadline))
    late.finish(late.id, outcome: "done", now: deadline)
    precondition(results == [false, true, false, false], "冻结后到期的任务不能误报成功")

    results.removeAll()
    let pending = refresh()
    precondition(pending.dispatchIfNeeded())
    precondition(!pending.handoff(owner: "active", now: start), "尚未领取的刷新不能接管")
    precondition(pending.claim(pending.id, now: start) > 0)
    precondition(!pending.handoff(owner: "retired", now: start))
    precondition(!pending.handedOff && results.isEmpty)
    precondition(pending.handoff(owner: "active", now: start))
    precondition(pending.handedOff && results == [false], "交给前台不表示收发已经完成")
    precondition(!pending.handoff(owner: "active", now: start))
    pending.cancel()
    pending.finish(pending.id, outcome: "done", now: start)
    precondition(results == [false], "接管后的系统到期和迟到完成不能重复回调")
  }
}
