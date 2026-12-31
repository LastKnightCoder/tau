//! 系统撤销不依赖 WebView 消费事件。开请求和撤销共用网络锁，避免漏掉并发注册。
use super::network;
use serde::Deserialize;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Task {
    Foreground,
    Replica,
    Upload,
    System { id: String },
}

#[derive(Default)]
pub(crate) struct Gate {
    drain_until: Option<Instant>,
    replica_expired: bool,
    replica_extension: Option<String>,
    system: Option<(String, Instant)>,
}

impl Gate {
    pub(crate) fn allows(&self, task: Option<&Task>) -> bool {
        let now = Instant::now();
        match task {
            None => true,
            Some(Task::System { id }) => self.system.as_ref().is_some_and(|(key, until)| {
                key == id && (self.drain_until.is_none() || now < *until)
            }),
            Some(Task::Foreground) => self.drain_until.is_none(),
            Some(Task::Replica) if self.replica_expired => false,
            Some(Task::Replica) if self.replica_extension.is_some() => true,
            Some(Task::Replica | Task::Upload) => self.drain_until.is_none_or(|until| now < until),
        }
    }

    // 只有首次收尾尚未过期时才能延长同步，不改变协作上传的期限。
    #[cfg(any(target_os = "android", target_os = "ios", test))]
    fn extend_replica(&mut self, id: &str) {
        if !id.is_empty()
            && !self.replica_expired
            && self.replica_extension.is_none()
            && self.drain_until.is_some_and(|until| Instant::now() < until)
        {
            self.replica_extension = Some(id.into());
        }
    }
}

// 原生注册顺序固定为网络锁再取各传输表锁，避免登记与撤销之间出现空窗。
pub(crate) fn register<T>(
    task: Option<&Task>,
    start: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let state = network().lock().map_err(|_| "网络状态不可用")?;
    if !state.work.allows(task) {
        return Err("FETCH_CANCELLED:后台任务已结束".into());
    }
    start()
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
impl super::Network {
    fn revoke_expired(&mut self) {
        crate::plugin_socket::revoke_expired(&self.work);
        if !self.work.allows(Some(&Task::Upload)) {
            crate::collaboration_assets::transfer::close_all();
        }
        self.transfers.retain(|_, transfer| {
            if self.work.allows(transfer.task.as_ref()) {
                return true;
            }
            transfer.stop();
            false
        });
    }
}

#[cfg(any(target_os = "android", target_os = "ios", test))]
pub(crate) fn update(event: &str, id: &str, millis: i64) {
    use std::time::Duration;
    let Ok(mut state) = network().lock() else {
        return;
    };
    state.revoke_expired();
    let gate = &mut state.work;
    let mut deadline = None;
    match event {
        "background" if gate.drain_until.is_none() => {
            gate.system = None;
            deadline = Some(Instant::now() + Duration::from_secs(60));
            gate.drain_until = deadline;
        }
        "foreground" if gate.drain_until.is_some() => {
            // iOS 移交时保留已领取且仍有效的刷新身份，直到下一次进入后台。
            let system = gate.system.take().filter(|(key, until)| {
                cfg!(any(target_os = "ios", test)) && key == id && Instant::now() < *until
            });
            *gate = Gate {
                system,
                ..Gate::default()
            };
        }
        #[cfg(any(target_os = "ios", test))]
        "grace" => gate.extend_replica(id),
        #[cfg(any(target_os = "ios", test))]
        "ungrace" if gate.replica_extension.as_deref() == Some(id) => gate.replica_extension = None,
        #[cfg(any(target_os = "android", test))]
        "realtime" => gate.extend_replica(id),
        #[cfg(any(target_os = "android", test))]
        "release" if gate.replica_extension.as_deref() == Some(id) => {
            gate.replica_extension = None;
            gate.replica_expired = true;
        }
        "expire" if gate.drain_until.is_some() => gate.replica_expired = true,
        "claim" if !id.is_empty() && millis > 0 && gate.drain_until.is_some() => {
            let until = Instant::now() + Duration::from_millis(millis.min(120_000) as u64);
            gate.system = Some((id.into(), until));
            deadline = Some(until);
        }
        "finish"
            if gate.drain_until.is_some()
                && gate.system.as_ref().is_some_and(|(key, _)| key == id) =>
        {
            gate.system = None
        }
        _ => return,
    }
    state.revoke_expired();
    if let Some(until) = deadline {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep_until(until.into()).await;
            if let Ok(mut state) = network().lock() {
                state.revoke_expired();
            }
        });
    }
}

#[cfg(test)]
#[tokio::test]
async fn realtime_service_extends_only_replication_and_cannot_outlive_its_period() {
    let _guard = crate::plugin_transport::test_host("realtime");
    let allowed = |task| register(Some(&task), || Ok(())).is_ok();
    let system = || Task::System { id: "job".into() };
    update("background", "", 0);
    update("realtime", "current", 0);
    update("claim", "job", 90_000);
    network().lock().unwrap().work.drain_until = Some(Instant::now());
    update("release", "previous", 0);
    assert!(allowed(Task::Replica));
    assert!(allowed(system()));
    assert!(!allowed(Task::Foreground));
    assert!(!allowed(Task::Upload));
    update("finish", "job", 0);
    assert!(!allowed(system()));
    assert!(allowed(Task::Replica));
    update("release", "current", 0);
    update("realtime", "current", 0);
    assert!(!allowed(Task::Replica));
    update("foreground", "", 0);
    assert!(allowed(Task::Replica));
    assert!(allowed(Task::Upload));
}

#[cfg(test)]
#[tokio::test]
async fn ios_grace_only_covers_active_replication_and_preserves_the_original_deadline() {
    let _guard = crate::plugin_transport::test_host("ios-grace");
    let allowed = |task| register(Some(&task), || Ok(())).is_ok();
    update("background", "", 0);
    update("grace", "first", 0);
    update("ungrace", "first", 0);
    assert!(allowed(Task::Replica));
    update("grace", "next", 0);
    network().lock().unwrap().work.drain_until = Some(Instant::now());
    update("ungrace", "first", 0);
    assert!(allowed(Task::Replica));
    assert!(!allowed(Task::Upload));
    assert!(!allowed(Task::Foreground));
    update("ungrace", "next", 0);
    assert!(!allowed(Task::Replica));
    update("foreground", "", 0);
    update("background", "", 0);
    update("grace", "final", 0);
    update("expire", "", 0);
    update("grace", "final", 0);
    assert!(!allowed(Task::Replica));
    assert!(allowed(Task::Upload));
    update("foreground", "", 0);
}

#[cfg(test)]
#[tokio::test]
async fn foreground_handoff_preserves_only_the_live_refresh_until_background() {
    let _guard = crate::plugin_transport::test_host("ios-handoff");
    let allowed = |id: &str| register(Some(&Task::System { id: id.into() }), || Ok(())).is_ok();
    update("background", "", 0);
    update("claim", "active", 25_000);
    update("foreground", "active", 0);
    update("finish", "active", 0);
    assert!(allowed("active"));
    assert!(!allowed("other"));
    update("background", "", 0);
    assert!(!allowed("active"));
    update("claim", "next", 25_000);
    update("foreground", "active", 0);
    assert!(!allowed("active"));
    assert!(!allowed("next"));
    update("background", "", 0);
    update("claim", "cancelled", 25_000);
    update("finish", "cancelled", 0);
    update("foreground", "cancelled", 0);
    assert!(!allowed("cancelled"));
    update("background", "", 0);
    update("claim", "expired", 25_000);
    network().lock().unwrap().work.system.as_mut().unwrap().1 = Instant::now();
    update("foreground", "expired", 0);
    assert!(!allowed("expired"));
    update("foreground", "", 0);
}

#[cfg(test)]
#[tokio::test]
async fn native_deadline_stops_collaboration_without_a_visibility_callback() {
    use crate::collaboration_assets::transfer::{start_batch, Transfer};
    let _guard = crate::plugin_transport::test_host("collaboration");
    let batch = Transfer::open(&start_batch(0, None).unwrap()).unwrap();
    update("background", "", 0);
    assert!(batch.check().is_ok());
    {
        let mut state = network().lock().unwrap();
        state.work.drain_until = Some(Instant::now());
        state.revoke_expired();
    }
    assert!(batch.check().is_err());
    assert!(start_batch(1, None).is_err());
    update("foreground", "", 0);
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_app_tauri_replica_1work_ReplicaNetwork_update<'a>(
    mut env: jni::JNIEnv<'a>,
    _this: jni::objects::JObject<'a>,
    event: jni::objects::JString<'a>,
    id: jni::objects::JString<'a>,
    millis: jni::sys::jlong,
) {
    if let (Ok(event), Ok(id)) = (env.get_string(&event), env.get_string(&id)) {
        update(&event.to_string_lossy(), &id.to_string_lossy(), millis);
    }
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub unsafe extern "C" fn tau_replica_network(
    event: *const std::ffi::c_char,
    id: *const std::ffi::c_char,
    millis: i64,
) {
    // Swift 在 withCString 闭包内同步调用，两串均非空指针。
    let event = unsafe { std::ffi::CStr::from_ptr(event) };
    let id = unsafe { std::ffi::CStr::from_ptr(id) };
    if let (Ok(event), Ok(id)) = (event.to_str(), id.to_str()) {
        update(event, id, millis);
    }
}
