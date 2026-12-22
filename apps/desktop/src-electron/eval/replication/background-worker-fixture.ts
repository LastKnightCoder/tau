// 原连接的本机触发器登记和核验必须使用同一个模块实例。
export {
  desktopImageCheckpoints,
  desktopBackgroundPlan,
  desktopBackgroundVerification,
} from "../../main/modules/database-replication/background-plan";
export { installEventSchema } from "../../main/modules/database-replication/verified-image";
export {
  desktopLocalCapture,
  drainBeforeUpgrade,
} from "../../main/modules/database-replication/local-capture";
