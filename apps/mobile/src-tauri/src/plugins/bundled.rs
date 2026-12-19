// 安装目录与随包资源可能有相同 ID，内置版只从签名内的清单取定义。
use super::{fail, write_json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    enabled_by_default: bool,
    manifest: Value,
    #[cfg(all(target_os = "ios", not(tau_mobile_ai)))]
    share: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    app_version: String,
    plugins: Vec<Entry>,
}

type Choices = BTreeMap<String, bool>;
fn choices(path: &Path) -> Result<Choices, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(fail),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Choices::new()),
        Err(e) => Err(fail(e)),
    }
}

impl Catalog {
    fn entry(&self, id: &str) -> Result<&Entry, String> {
        self.plugins
            .iter()
            .find(|p| p.id == id)
            .ok_or_else(|| fail("当前版本未包含此插件"))
    }

    fn list(&self, path: &Path, status_only: bool) -> Value {
        let saved = choices(path);
        let packages: Vec<_> = self
            .plugins
            .iter()
            .map(|p| {
                if status_only {
                    return json!({"id":p.id,"blocked":false});
                }
                let enabled = saved
                    .as_ref()
                    .is_ok_and(|prefs| *prefs.get(&p.id).unwrap_or(&p.enabled_by_default));
                json!({
                    "id":p.id, "name":p.manifest["name"], "enabled":enabled,
                    "currentVersion":p.manifest["version"],
                    "artifact":{"kind":"plugin", "manifest":p.manifest}
                })
            })
            .collect();
        json!({"platform":"ios", "appVersion":self.app_version, "managementEnabled":saved.is_ok(),
            "development":false, "packages":packages, "preferencesFailed":saved.is_err()})
    }

    fn set_enabled(&self, path: &Path, id: &str, enabled: bool) -> Result<(), String> {
        self.entry(id)?;
        let mut prefs = choices(path)?;
        prefs.insert(id.to_owned(), enabled);
        write_json(path, &json!(prefs))
    }

    fn reset(&self, path: &Path) -> Result<(), String> {
        if choices(path).is_ok() {
            return Err(fail("启停偏好无需重置"));
        }
        let disabled: Choices = self.plugins.iter().map(|p| (p.id.clone(), false)).collect();
        fs::copy(
            path,
            path.with_extension(format!("{}.bak", uuid::Uuid::new_v4())),
        )
        .map_err(fail)?;
        write_json(path, &json!(disabled))
    }
}

#[cfg(all(target_os = "ios", not(tau_mobile_ai)))]
mod embedded {
    use super::*;
    use crate::plugins::SharePluginArtifact;
    use std::path::PathBuf;
    use tauri::AppHandle;

    const CATALOG: &str = include_str!(concat!(env!("TAU_BUNDLE_DIR"), "/catalog.json"));
    const SHARE: &str = include_str!(concat!(env!("TAU_BUNDLE_DIR"), "/share.json"));

    fn load(app: &AppHandle) -> Result<(Catalog, PathBuf), String> {
        let catalog: Catalog = serde_json::from_str(CATALOG).map_err(fail)?;
        if catalog.app_version != app.package_info().version.to_string() {
            return Err(fail("内置插件与应用版本不一致"));
        }
        let path = crate::setting::resolve_app_dir(app)?.join("bundled-plugins");
        fs::create_dir_all(&path).map_err(fail)?;
        Ok((catalog, path.join("enabled.json")))
    }

    pub(crate) fn inventory(app: &AppHandle, status_only: bool) -> Result<Value, String> {
        let (catalog, path) = load(app)?;
        let mut result = catalog.list(&path, status_only);
        result["bundleDigest"] = json!(env!("TAU_BUNDLE_HASH"));
        Ok(result)
    }

    pub(crate) fn save(app: &AppHandle, id: &str, enabled: bool) -> Result<(), String> {
        let (catalog, path) = load(app)?;
        catalog.set_enabled(&path, id, enabled)
    }

    pub(crate) fn reset(app: &AppHandle) -> Result<(), String> {
        let (catalog, path) = load(app)?;
        catalog.reset(&path)
    }

    pub(crate) fn share(app: &AppHandle, id: &str) -> Result<Option<SharePluginArtifact>, String> {
        let (catalog, path) = load(app)?;
        let item = catalog.entry(id)?;
        if !item.share || !*choices(&path)?.get(id).unwrap_or(&item.enabled_by_default) {
            return Ok(None);
        }
        let files: Value = serde_json::from_str(SHARE).map_err(fail)?;
        let code = files[id]["code"]
            .as_str()
            .ok_or_else(|| fail("缺少分享副本"))?;
        Ok(Some(SharePluginArtifact {
            manifest: item.manifest.clone(),
            code: code.into(),
            css: files[id]["css"].as_str().map(str::to_owned),
            is_center: false,
        }))
    }
}
#[cfg(all(target_os = "ios", not(tau_mobile_ai)))]
pub(crate) use embedded::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removal_preserves_choices_and_damaged_preferences_never_auto_enable() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("enabled.json");
        let catalog = Catalog {
            app_version: "1.0.0".into(),
            plugins: vec![Entry {
                id: "sample".into(),
                manifest: json!({"id":"sample","version":"1.0.0"}),
                enabled_by_default: true,
                #[cfg(all(target_os = "ios", not(tau_mobile_ai)))]
                share: false,
            }],
        };
        assert_eq!(catalog.list(&path, false)["packages"][0]["enabled"], true);
        catalog.set_enabled(&path, "sample", false).unwrap();
        let empty = Catalog {
            app_version: "1.1.0".into(),
            plugins: vec![],
        };
        assert!(empty.set_enabled(&path, "sample", true).is_err());
        assert_eq!(catalog.list(&path, false)["packages"][0]["enabled"], false);
        fs::write(&path, b"{").unwrap();
        let snapshot = catalog.list(&path, false);
        assert_eq!(snapshot["packages"][0]["enabled"], false);
        assert_eq!(snapshot["managementEnabled"], false);
        assert!(catalog.set_enabled(&path, "sample", true).is_err());
        catalog.reset(&path).unwrap();
        assert_eq!(catalog.list(&path, false)["packages"][0]["enabled"], false);
        catalog.set_enabled(&path, "sample", true).unwrap();
        assert_eq!(catalog.list(&path, false)["packages"][0]["enabled"], true);
        fs::remove_dir_all(dir).unwrap();
    }
}
