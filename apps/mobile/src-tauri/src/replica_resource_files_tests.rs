use super::*;
use crate::library_resources::{self, ResourceScope};
use rusqlite::Connection;
use serde_json::json;
use std::cell::Cell;

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("tau-native-resource-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(path.join("resources")).unwrap();
        Self(path)
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        assert!(self.0.starts_with(std::env::temp_dir()));
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn check() -> Result<(), String> {
    Ok(())
}

#[test]
fn cache_eviction_preserves_pins_and_commit_failure_then_keeps_manifest_for_refetch() {
    use crate::replica_resource_cache as cache;
    use std::collections::HashSet;
    let directory = Directory::new();
    let root = directory.0.join("cache");
    let input = directory.0.join("resources/original.bin");
    let bytes = [0, 255, 128, 9, 7];
    fs::write(&input, bytes).unwrap();
    let manifest = import(&root, &input, &check).unwrap();
    let (mut db, scope) = db();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    let pinned = HashSet::from([manifest.root_hash.clone()]);
    let before = crate::database::replica_commit::token(&db).unwrap();
    let roots = cache::retention_pins(&db, &pinned).unwrap();
    let reference = format!("tau-resource:{}", manifest.root_hash);
    assert_eq!(
        library_resources::read_sync_state(&db, &scope, &reference).unwrap(),
        json!({"held":false,"evicted":false})
    );
    assert_eq!(roots["ids"], json!([manifest.root_hash]));
    assert_eq!(roots["stamp"], before);
    assert_eq!(crate::database::replica_commit::token(&db).unwrap(), before);
    assert_eq!(
        cache::inventory(&db, &root, &pinned, &directory.0).unwrap()["candidates"],
        json!([])
    );
    assert_eq!(
        cache::evict(&mut db, &directory.0, &root, &manifest, &pinned, &check).unwrap(),
        0
    );
    assert!(verify(&root, &manifest, &check).unwrap());
    let fence = [7u8; 32];
    db.execute(
        "INSERT INTO replica_resource_gc_fences VALUES(?1,x'FF')",
        [fence.as_slice()],
    )
    .unwrap();
    assert_eq!(
        library_resources::read_sync_state(&db, &scope, "").unwrap()["held"],
        true
    );
    assert_eq!(
        cache::evict(
            &mut db,
            &directory.0,
            &root,
            &manifest,
            &HashSet::new(),
            &check
        )
        .unwrap(),
        0
    );
    assert!(verify(&root, &manifest, &check).unwrap());
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_local_files", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        1
    );
    db.execute(
        "DELETE FROM replica_resource_gc_fences WHERE plan_hash=?1",
        [fence.as_slice()],
    )
    .unwrap();
    db.execute_batch("CREATE TABLE cache_parent(id INTEGER PRIMARY KEY);CREATE TABLE cache_child(id INTEGER REFERENCES cache_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER cache_commit_failure AFTER INSERT ON replica_resource_cache BEGIN INSERT INTO cache_child VALUES(404);END").unwrap();
    assert!(cache::evict(
        &mut db,
        &directory.0,
        &root,
        &manifest,
        &HashSet::new(),
        &check
    )
    .unwrap_err()
    .contains("FOREIGN KEY"));
    assert!(verify(&root, &manifest, &check).unwrap());
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_local_files", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_resource_cache", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER cache_commit_failure")
        .unwrap();
    library_resources::forget_missing(&db, &manifest.root_hash).unwrap();
    assert_eq!(
        cache::evict(
            &mut db,
            &directory.0,
            &root,
            &manifest,
            &HashSet::new(),
            &check
        )
        .unwrap(),
        0
    );
    assert!(verify(&root, &manifest, &check).unwrap());
    assert!(!db
        .prepare("SELECT 1 FROM replica_resource_cache WHERE evicted=1")
        .unwrap()
        .exists([])
        .unwrap());
    library_resources::remember(&mut db, &scope, "library", &manifest, &input, false).unwrap();
    assert_eq!(
        cache::evict(
            &mut db,
            &directory.0,
            &root,
            &manifest,
            &HashSet::new(),
            &check
        )
        .unwrap(),
        bytes.len() as u64 * 2
    );
    assert_eq!(
        library_resources::read_sync_state(&db, &scope, &reference).unwrap(),
        json!({"held":false,"evicted":true})
    );
    let mut stale = scope.clone();
    stale.expected_generation = "stale".into();
    assert!(library_resources::read_sync_state(&db, &stale, &reference)
        .unwrap_err()
        .starts_with("DATABASE_REPLACED:"));
    assert_eq!(
        library_resources::read_manifest(&db, &format!("tau-resource:{}", manifest.root_hash))
            .unwrap()
            .unwrap()
            .root_hash,
        manifest.root_hash
    );
    assert_eq!(
        db.query_row("SELECT evicted FROM replica_resource_cache", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_local_files", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
    assert_eq!(fs::read(input).unwrap(), bytes);
    assert!(!file_path(&root, &manifest).exists());
    for part in &manifest.chunks {
        install_chunk(&root, part, &bytes, &check).unwrap();
    }
    assert!(assemble(&root, &manifest, &check).unwrap());
    assert_eq!(fs::read(file_path(&root, &manifest)).unwrap(), bytes);
}

// 旧库后台核对原件曾补写可省略的LRU行，令每份路径回执丢失尾段证明。
#[test]
fn background_resource_receipt_keeps_capture_tail_and_preserves_access_and_eviction_semantics() {
    let (mut db, scope) = db();
    let directory = Directory::new();
    let root = directory.0.join("cache");
    let input = directory.0.join("resources/input");
    let bytes = b"existing immutable resource";
    fs::write(&input, bytes).unwrap();
    let manifest = import(&root, &input, &check).unwrap();
    let configuration = crate::database::capture::CaptureConfiguration {
        source_id: "library".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec!["resource_blobs".into(), "resource_local_files".into()],
    };
    crate::database::capture::configure(&mut db, &configuration).unwrap();
    db.execute("INSERT INTO replica_state VALUES('main','library','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[configuration.profile_hash.clone()]).unwrap();
    library_resources::remember(&mut db, &scope, "library", &manifest, &input, true).unwrap();
    db.execute("DELETE FROM replica_resource_cache", [])
        .unwrap();
    let before = crate::database::replica_commit::token(&db).unwrap();
    let actual = file_path(&root, &manifest);
    // iPhone 自动恢复对话图片时，额外的访问时间写入曾导致整库重放。
    let mut request = library_resources::ResourceRequest {
        scope: scope.clone(),
        action: library_resources::ResourceAction::ResolveSession,
        reference: format!("tau-resource:{}", manifest.root_hash),
        chunk: None,
        bytes: None,
        background: false,
    };
    let mut pinned = std::collections::HashSet::new();
    library_resources::remember_resolution(
        &mut db,
        &request,
        "library",
        &manifest,
        &root,
        &mut pinned,
    )
    .unwrap();
    assert!(pinned.contains(&manifest.root_hash));
    let after = crate::database::replica_commit::token(&db).unwrap();
    let batch: i64 = db
        .query_row("SELECT max(id) FROM replica_capture_batches", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        crate::database::capture::continuation_batches(&before, &after),
        Some(vec![batch])
    );
    assert!(!db
        .prepare("SELECT 1 FROM replica_resource_cache")
        .unwrap()
        .exists([])
        .unwrap());
    let inventory =
        crate::replica_resource_cache::inventory(&db, &root, &Default::default(), &directory.0)
            .unwrap();
    assert_eq!(inventory["candidates"][0]["id"], manifest.root_hash);
    let other = directory.0.join("resources/other");
    fs::write(&other, b"recent in legacy database").unwrap();
    let second = import(&root, &other, &check).unwrap();
    library_resources::remember(&mut db, &scope, "library", &second, &other, true).unwrap();
    db.execute(
        "INSERT INTO replica_resource_cache VALUES(?1,123,0)",
        [&second.root_hash],
    )
    .unwrap();
    let coldest = |db: &Connection| {
        crate::replica_resource_cache::inventory(db, &root, &Default::default(), &directory.0)
            .unwrap()["candidates"][0]["id"]
            .clone()
    };
    assert_eq!(coldest(&db), manifest.root_hash);
    let before_open = crate::database::replica_commit::token(&db).unwrap();
    request.action = library_resources::ResourceAction::Resolve;
    library_resources::remember_resolution(
        &mut db,
        &request,
        "library",
        &manifest,
        &root,
        &mut pinned,
    )
    .unwrap();
    assert_eq!(
        crate::database::replica_commit::token(&db).unwrap(),
        before_open
    );
    assert_eq!(coldest(&db), second.root_hash);
    let access = fs::read_dir(&root)
        .unwrap()
        .flatten()
        .find(|entry| entry.file_name().to_string_lossy().starts_with("access-"))
        .unwrap()
        .path();
    fs::write(&access, b"{").unwrap();
    assert_eq!(coldest(&db), manifest.root_hash);
    fs::remove_file(access).unwrap();
    assert_eq!(coldest(&db), manifest.root_hash);
    // 实际淘汰和重新下载各有一笔路径变化，都必须续接此前的核验。
    db.execute(
        "INSERT INTO replica_resource_cache VALUES(?1,123,0)",
        [&manifest.root_hash],
    )
    .unwrap();
    let before_eviction = crate::database::replica_commit::token(&db).unwrap();
    crate::replica_resource_cache::evict(
        &mut db,
        &directory.0,
        &root,
        &manifest,
        &Default::default(),
        &check,
    )
    .unwrap();
    let after_eviction = crate::database::replica_commit::token(&db).unwrap();
    assert_eq!(
        crate::database::capture::continuation_batches(&before_eviction, &after_eviction)
            .unwrap()
            .len(),
        1
    );
    import(&root, &input, &check).unwrap();
    library_resources::remember(&mut db, &scope, "library", &manifest, &actual, false).unwrap();
    let after_restore = crate::database::replica_commit::token(&db).unwrap();
    assert_eq!(
        crate::database::capture::continuation_batches(&before_eviction, &after_restore)
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        db.query_row(
            "SELECT last_access,evicted FROM replica_resource_cache WHERE blob_id=?1",
            [&manifest.root_hash],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        )
        .unwrap(),
        (123, 0)
    );
    db.execute_batch("CREATE TEMP TRIGGER reject_receipt_write BEFORE INSERT ON resource_local_files BEGIN SELECT RAISE(ABORT,'unexpected resource receipt write');END").unwrap();
    let before = crate::database::replica_commit::token(&db).unwrap();
    library_resources::remember(&mut db, &scope, "library", &manifest, &actual, false).unwrap();
    assert_eq!(crate::database::replica_commit::token(&db).unwrap(), before);
    let mut stale = scope.clone();
    stale.expected_generation = "replaced".into();
    assert!(
        library_resources::remember(&mut db, &stale, "library", &manifest, &actual, false).is_err()
    );
    assert!(
        library_resources::remember(&mut db, &scope, "library", &manifest, &input, false)
            .unwrap_err()
            .contains("unexpected resource receipt write")
    );
    assert_eq!(
        db.query_row(
            "SELECT file_path FROM resource_local_files WHERE blob_id=?1",
            [&manifest.root_hash],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        actual.to_string_lossy()
    );
    db.execute_batch("DROP TRIGGER reject_receipt_write")
        .unwrap();
    assert_eq!(fs::read(actual).unwrap(), bytes);
}

#[tokio::test]
async fn remote_source_preserves_complete_bytes_and_discards_truncated_or_cancelled_inputs() {
    use std::io::{Read, Write};
    let dir = Directory::new();
    let bytes = [137, 80, 78, 71, 0, 255, 128];
    for mode in 0..7 {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("HTTP://{}/source", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 2048]);
            let status = match mode {
                4 => "206 Partial Content",
                5 => "204 No Content",
                _ => "200 OK",
            };
            let extra = match mode {
                3 => "Content-Encoding: unknown-transfer\r\n",
                4 | 6 => "Content-Range: bytes 0-6/100\r\n",
                _ => "",
            };
            let body = if mode == 5 { &[][..] } else { &bytes[..] };
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n",
                if mode == 1 { 100 } else { body.len() }
            )
            .unwrap();
            stream.write_all(body).unwrap();
        });
        let calls = Cell::new(0);
        let check = || {
            calls.set(calls.get() + 1);
            if mode == 2 && calls.get() >= 2 {
                return Err("fixture scope replaced".to_string());
            }
            Ok(())
        };
        let result =
            library_resources::archive_remote(&url, &dir.0.join("resources"), &check).await;
        server.join().unwrap();
        if mode == 0 {
            let input = result.unwrap();
            assert_eq!(fs::read(&input.path).unwrap(), bytes);
            let manifest = import(&dir.0.join("cache"), &input.path, &|| Ok(())).unwrap();
            assert_eq!(
                fs::read(file_path(&dir.0.join("cache"), &manifest)).unwrap(),
                bytes
            );
            drop(input);
        } else {
            assert!(result.is_err());
        }
        assert_eq!(fs::read_dir(dir.0.join("resources")).unwrap().count(), 0);
    }
}

fn db() -> (Connection, ResourceScope) {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)").unwrap();
    (
        db,
        ResourceScope {
            expected_database_name: "library".into(),
            expected_generation: "generation".into(),
            expected_source_id: Some("library".into()),
        },
    )
}

#[test]
fn background_verification_uses_the_current_container_without_rewriting_or_trusting_old_paths() {
    let directory = Directory::new();
    let root = directory.0.join("cache");
    let input = directory.0.join("original");
    let bytes = b"local stroke";
    fs::write(&input, bytes).unwrap();
    let manifest = import(&root, &input, &check).unwrap();
    let (mut db, scope) = db();
    // 覆盖安装改变绝对路径，旧回执不应逐件制造新的提交。
    let old = file_path(&directory.0.join("old"), &manifest);
    library_resources::remember(&mut db, &scope, "library", &manifest, &old, true).unwrap();
    let request = library_resources::ResourceRequest {
        scope,
        action: library_resources::ResourceAction::ReadSyncInput,
        reference: format!("tau-resource:{}", manifest.root_hash),
        chunk: Some(0),
        bytes: None,
        background: true,
    };
    let inspect = || {
        library_resources::SyncInput::inspect(&db, &request)
            .unwrap()
            .ready(&request, &root, &manifest)
            .unwrap()
    };
    let before = db.total_changes();
    let proof = inspect().unwrap();
    assert_eq!(proof["path"], json!(file_path(&root, &manifest)));
    assert_eq!(
        proof["chunk"],
        json!(base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            bytes
        ))
    );
    assert_eq!(db.total_changes(), before);
    fs::write(file_path(&root, &manifest), vec![0; bytes.len()]).unwrap();
    assert!(inspect().is_none());
    fs::write(file_path(&root, &manifest), bytes).unwrap();
    fs::remove_file(chunk_path(&root, &manifest.chunks[0].sha256)).unwrap();
    assert!(inspect().is_none());
    db.execute(
        "INSERT OR REPLACE INTO replica_resource_cache(blob_id,last_access,evicted) VALUES(?1,0,1)",
        [&manifest.root_hash],
    )
    .unwrap();
    assert_eq!(
        inspect().unwrap(),
        json!({"evicted":true,"path":null,"chunk":null})
    );
}

#[test]
fn recovery_copy_keeps_downloaded_files_even_if_created_after_eviction_inventory() {
    use crate::replica_resource_cache as cache;
    let directory = Directory::new();
    let app_root = &directory.0;
    let root = library_resources::directory(app_root, "library");
    let input = app_root.join("download");
    let bytes = b"only local bytes";
    fs::write(&input, bytes).unwrap();
    let manifest = import(&root, &input, &check).unwrap();
    fs::remove_file(input).unwrap();
    let (mut db, scope) = db();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    let pinned = Default::default();
    assert_eq!(
        cache::inventory(&db, &root, &pinned, app_root).unwrap()["candidates"][0]["id"],
        manifest.root_hash
    );
    crate::library_files::create(
        app_root,
        "saved.db",
        |path| {
            db.execute("VACUUM INTO ?1", [path.to_str().unwrap()])
                .map(|_| ())
                .map_err(|error| error.to_string())
        },
        || Ok(()),
    )
    .unwrap();
    assert_eq!(
        cache::evict(&mut db, app_root, &root, &manifest, &pinned, &check).unwrap(),
        0
    );
    assert_eq!(
        cache::inventory(&db, &root, &pinned, app_root).unwrap()["candidates"],
        json!([])
    );
    assert_eq!(fs::read(file_path(&root, &manifest)).unwrap(), bytes);
    fs::remove_file(file_path(&root, &manifest)).unwrap();
    assert!(library_resources::restore_local(app_root, &root, &manifest, &check).unwrap());
    assert_eq!(fs::read(file_path(&root, &manifest)).unwrap(), bytes);
    // 副本重新启用同步并切为活动库时，原库的清单同样不能被越过。
    let mut copy = Connection::open(crate::library_files::main_path(app_root, "saved.db")).unwrap();
    let original = app_root.join("legacy.db");
    db.execute("VACUUM INTO ?1", [original.to_str().unwrap()])
        .unwrap();
    let mut setting = crate::setting::normalize_setting(json!({}));
    crate::setting::ensure_database_entry(&mut setting, "legacy.db");
    crate::setting::save_setting_value_at(app_root, &setting).unwrap();
    assert_eq!(
        cache::evict(&mut copy, app_root, &root, &manifest, &pinned, &check).unwrap(),
        0
    );
    assert_eq!(fs::read(file_path(&root, &manifest)).unwrap(), bytes);
    Connection::open(original)
        .unwrap()
        .execute(
            "UPDATE library_identity SET source_id='independent' WHERE id=1",
            [],
        )
        .unwrap();
    assert!(cache::evict(&mut copy, app_root, &root, &manifest, &pinned, &check).unwrap() > 0);
}

#[test]
fn overwrite_copy_is_available_before_first_open_only_for_its_manifest() {
    let (db, _) = db();
    let directory = Directory::new();
    let root = library_resources::directory(&directory.0, "library");
    let input = directory.0.join("source");
    let bytes = b"%PDF-1.7\nreceived";
    fs::write(&input, bytes).unwrap();
    let manifest = import(&directory.0.join("sender"), &input, &check).unwrap();
    let id = &manifest.root_hash;
    db.execute(
        "INSERT INTO resource_blobs VALUES(?1,?2)",
        rusqlite::params![id, serde_json::to_string(&manifest).unwrap()],
    )
    .unwrap();
    let flat = directory
        .0
        .join("resources")
        .join(format!("tau-blob-{id}.bin"));
    fs::write(&flat, bytes).unwrap();
    fs::write(
        directory
            .0
            .join("resources")
            .join(format!("tau-blob-{}.bin", "e".repeat(64))),
        bytes,
    )
    .unwrap();
    let inventory =
        crate::replica_resource_cache::inventory(&db, &root, &Default::default(), &directory.0)
            .unwrap();
    assert_eq!(inventory["blobs"], json!([id]));
    assert!(library_resources::restore_local(&directory.0, &root, &manifest, &check).unwrap());
    fs::remove_file(flat).unwrap();
    fs::remove_file(file_path(&root, &manifest)).unwrap();
    assert!(library_resources::restore_local(&directory.0, &root, &manifest, &check).unwrap());
    assert_eq!(fs::read(file_path(&root, &manifest)).unwrap(), bytes);
}

#[test]
fn unavailable_legacy_material_keeps_identity_without_claiming_original_bytes_or_receipts() {
    let (db, scope) = db();
    let reference = "~/.editor/resources/历史缺失.png";
    db.execute_batch("CREATE TEMP TRIGGER reject_unavailable BEFORE INSERT ON resource_blobs BEGIN SELECT RAISE(ABORT,'material fault');END").unwrap();
    assert!(
        library_resources::remember_unavailable(&db, &scope, reference)
            .unwrap_err()
            .contains("material fault")
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_blobs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER reject_unavailable").unwrap();
    let managed = library_resources::remember_unavailable(&db, &scope, reference).unwrap();
    // UTF-8原引用与规范JSON的独立协议向量，同时供JS端核对。
    assert_eq!(
        managed,
        "tau-resource:562034720a29f42e7bc995109c0fe7be4a9b90b1edea81046d5a8036f5e2e126"
    );
    assert_eq!(
        library_resources::remember_unavailable(&db, &scope, reference).unwrap(),
        managed
    );
    assert!(library_resources::has_material(&db, &managed).unwrap());
    assert!(library_resources::read_manifest(&db, &managed)
        .unwrap_err()
        .contains("RESOURCE_ORIGINAL_UNAVAILABLE"));
    library_resources::check_managed_reference(&db, &managed).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_local_files", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let content = json!([{"tauContract":"image","url":managed,"children":[]}]);
    let contracts = json!({"image":{"resources":[{"path":"url"}]}});
    assert!(library_resources::check_content_references(&db, &content, &contracts).unwrap());
    let raw: String = db
        .query_row("SELECT manifest FROM resource_blobs", [], |r| r.get(0))
        .unwrap();
    let mut forged: serde_json::Value = serde_json::from_str(&raw).unwrap();
    forged["size"] = json!(0);
    forged["chunks"] = json!([]);
    assert!(unavailable(&forged.to_string(), id(&managed).unwrap()).is_err());
    forged = serde_json::from_str(&raw).unwrap();
    forged["sourceId"] = json!("other");
    assert!(unavailable(&forged.to_string(), id(&managed).unwrap()).is_err());
    db.execute_batch("CREATE TABLE replica_old_queue(payload BLOB);INSERT INTO replica_old_queue VALUES(x'00FF80')").unwrap();
    assert!(
        library_resources::remember_unavailable(&db, &scope, "~/.editor/resources/other.png")
            .unwrap_err()
            .contains("RESOURCE_MIGRATION_REQUIRED")
    );
    assert_eq!(
        db.query_row("SELECT hex(payload) FROM replica_old_queue", [], |r| r
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "00FF80"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_blobs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn missing_legacy_source_does_not_downgrade_existing_private_or_escaping_files() {
    let dir = Directory::new();
    let missing = "~/.editor/resources/deep/missing.png";
    assert!(library_resources::legacy_missing_source(&dir.0, missing, "library").unwrap());
    for reference in [
        "~/.editor/resources/../setting.json",
        "~/.editor/setting.json",
        "/unrelated/missing.png",
    ] {
        assert!(!library_resources::legacy_missing_source(&dir.0, reference, "library").unwrap());
    }
    fs::create_dir_all(dir.0.join("resources/deep")).unwrap();
    fs::write(
        dir.0.join("resources/deep/missing.png"),
        b"existing original",
    )
    .unwrap();
    assert!(!library_resources::legacy_missing_source(&dir.0, missing, "library").unwrap());
    #[cfg(unix)]
    {
        let outside = Directory::new();
        std::os::unix::fs::symlink(&outside.0, dir.0.join("resources/escape")).unwrap();
        assert!(!library_resources::legacy_missing_source(
            &dir.0,
            "~/.editor/resources/escape/missing.png",
            "library"
        )
        .unwrap());
    }
}

#[test]
fn range_import_preserves_exact_bytes_and_refuses_invalid_or_changed_sources() {
    let dir = Directory::new();
    let root = dir.0.join("cache");
    let source = dir.0.join("resources/session");
    let bytes = b"\r\n{\"value\":\"original\"}\r\n\xFFtail";
    fs::write(&source, bytes).unwrap();
    let record = import_range(&root, &source, 2, 21, &check).unwrap();
    assert_eq!(fs::read(file_path(&root, &record)).unwrap(), bytes[2..23]);
    assert_eq!(fs::read(&source).unwrap(), bytes);
    let whole = import_range(&root, &source, 0, bytes.len() as u64, &check).unwrap();
    assert_eq!(
        whole.root_hash,
        import(&root, &source, &check).unwrap().root_hash
    );
    assert!(import_range(&root, &source, bytes.len() as u64, 1, &check).is_err());
    assert!(import_range(&root, &source, u64::MAX, 1, &check).is_err());
    assert_eq!(
        import_range(&root, &source, bytes.len() as u64, 0, &check)
            .unwrap()
            .size,
        0
    );
    let calls = Cell::new(0);
    assert!(import_range(&root, &source, 2, 21, &|| {
        calls.set(calls.get() + 1);
        if calls.get() == 4 {
            fs::write(&source, b"replaced").unwrap();
        }
        Ok(())
    })
    .is_err());
    assert_eq!(fs::read(file_path(&root, &record)).unwrap(), bytes[2..23]);
}

#[test]
fn immutable_import_survives_same_path_overwrite_and_corrupt_files_recover_from_chunks() {
    let dir = Directory::new();
    let root = dir.0.join("cache");
    let source = dir.0.join("resources/photo");
    let mut bytes = vec![5; protocol().chunk_bytes + 29];
    bytes[protocol().chunk_bytes] = 9;
    fs::write(&source, &bytes).unwrap();
    let first = import(&root, &source, &check).unwrap();
    assert!(verify(&root, &first, &check).unwrap());
    assert_eq!(fs::read(file_path(&root, &first)).unwrap(), bytes);
    bytes[0] = 7;
    fs::write(&source, &bytes).unwrap();
    let second = import(&root, &source, &check).unwrap();
    assert_ne!(first.root_hash, second.root_hash);
    assert_eq!(fs::read(file_path(&root, &first)).unwrap()[0], 5);
    fs::write(file_path(&root, &second), vec![0; bytes.len()]).unwrap();
    assert!(!verify(&root, &second, &check).unwrap());
    assert!(assemble(&root, &second, &check).unwrap());
    assert_eq!(fs::read(file_path(&root, &second)).unwrap(), bytes);
    fs::remove_file(chunk_path(&root, &second.chunks[0].sha256)).unwrap();
    assert!(recover_chunk(&root, &second, 0, &check).unwrap().is_some());
    assert!(read_chunk(&root, &second.chunks[0], &check)
        .unwrap()
        .is_some());
}

#[test]
fn cancellation_missing_parts_and_bad_bytes_keep_verified_parts_for_retry() {
    let dir = Directory::new();
    let root = dir.0.join("cache");
    let source = dir.0.join("resources/media");
    fs::write(&source, vec![3; protocol().chunk_bytes + 3]).unwrap();
    let calls = Cell::new(0);
    assert!(import(&root, &source, &|| {
        let n = calls.get() + 1;
        calls.set(n);
        if n > 15 {
            Err("cancelled".into())
        } else {
            Ok(())
        }
    })
    .unwrap_err()
    .contains("cancelled"));
    assert_eq!(fs::read_dir(root.join("blobs")).unwrap().count(), 0);
    let manifest = import(&root, &source, &check).unwrap();
    let raw = serde_json::to_value(&manifest).unwrap().to_string();
    assert_eq!(
        super::manifest(&raw, &manifest.root_hash)
            .unwrap()
            .root_hash,
        manifest.root_hash
    );
    fs::remove_file(file_path(&root, &manifest)).unwrap();
    let chunk = &manifest.chunks[1];
    let part = read_chunk(&root, chunk, &check).unwrap().unwrap();
    fs::remove_file(chunk_path(&root, &chunk.sha256)).unwrap();
    assert!(!assemble(&root, &manifest, &check).unwrap());
    assert!(install_chunk(&root, chunk, b"bad", &check)
        .unwrap_err()
        .contains("校验失败"));
    assert!(read_chunk(&root, &manifest.chunks[0], &check)
        .unwrap()
        .is_some());
    install_chunk(&root, chunk, &part, &check).unwrap();
    assert!(assemble(&root, &manifest, &check).unwrap());
    assert_eq!(
        fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|p| p.path().extension().is_some_and(|v| v == "transfer"))
            .count(),
        0
    );
    fs::write(&source, []).unwrap();
    let empty = import(&root, &source, &check).unwrap();
    assert!(empty.chunks.is_empty());
    assert_eq!(empty.size, 0);
    assert!(verify(&root, &empty, &check).unwrap());
}

#[test]
fn manifest_and_receipt_commit_together_and_stale_context_cannot_claim_cached_bytes() {
    let dir = Directory::new();
    let root = dir.0.join("cache");
    let source = dir.0.join("resources/file");
    fs::write(&source, b"real resource bytes").unwrap();
    let manifest = import(&root, &source, &check).unwrap();
    let (mut db, scope) = db();
    db.execute_batch("CREATE TRIGGER failure BEFORE INSERT ON resource_local_files BEGIN SELECT RAISE(ABORT,'receipt fault');END").unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("receipt fault"));
    assert!(!db
        .prepare("SELECT 1 FROM resource_blobs")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(verify(&root, &manifest, &check).unwrap());
    db.execute_batch("DROP TRIGGER failure").unwrap();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    let changes = db.total_changes();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    assert_eq!(changes, db.total_changes());
    db.execute(
        "UPDATE schema_meta SET value='new-generation' WHERE key='local_generation'",
        [],
    )
    .unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("DATABASE_REPLACED"));
    assert!(library_resources::managed_source(&dir.0, "~/.editor/resources/file").is_ok());
    let learning = dir.0.join("vibe-learning/library/1");
    fs::create_dir_all(&learning).unwrap();
    fs::write(learning.join("notes.md"), b"original conversion").unwrap();
    assert!(library_resources::managed_source_for_library(
        &dir.0,
        "~/.editor/vibe-learning/library/1/notes.md",
        "library.db"
    )
    .is_ok());
    assert!(library_resources::managed_source_for_library(
        &dir.0,
        "~/.editor/vibe-learning/library/1/notes.md",
        "other.db"
    )
    .is_err());
    assert!(library_resources::managed_source_for_library(
        &dir.0,
        "~/.editor/vibe-learning/library/1/notes.md",
        ".db"
    )
    .is_err());

    fs::write(dir.0.join("private.db"), b"private bytes").unwrap();
    assert!(
        library_resources::managed_source(&dir.0, &dir.0.join("private.db").to_string_lossy())
            .is_err()
    );
    db.execute_batch("UPDATE schema_meta SET value='generation' WHERE key='local_generation';INSERT INTO replica_state VALUES('main','source','epoch','old-profile','actor',1,1,1,x'CAFE',x'BEEF')").unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("MIGRATION_REQUIRED"));
}

#[test]
fn scoped_content_creation_checks_native_generation_and_declared_nested_resource_manifests() {
    let (mut db, scope) = db();
    assert!(
        library_resources::check_write_scope(&db, "other", Some(&scope))
            .unwrap_err()
            .contains("DATABASE_REPLACED")
    );
    let content = json!([{"tauContract":"image","children":[],"items":[{"src":format!("tau-resource:{}","a".repeat(64)),"preview":format!("tau-resource:{}","b".repeat(64))}],"ordinary":"tau-resource:ignored"}]);
    let contracts = json!({"image":{"resources":[{"path":"items[].src","preview":"preview"}]}});
    assert!(
        library_resources::check_content_references(&db, &content, &contracts)
            .unwrap_err()
            .contains("RESOURCE_PENDING")
    );
    let dir = Directory::new();
    let source = dir.0.join("resources/input");
    fs::write(&source, b"resource bytes").unwrap();
    let manifest = import(&dir.0.join("cache"), &source, &check).unwrap();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&dir.0.join("cache"), &manifest),
        true,
    )
    .unwrap();
    let reference = format!("tau-resource:{}", manifest.root_hash);
    let mut valid = content;
    valid[0]["items"][0]["src"] = json!(reference);
    valid[0]["items"][0]["preview"] = json!(reference);
    library_resources::check_content_references(&db, &valid, &contracts).unwrap();
    db.execute("DELETE FROM resource_local_files", []).unwrap();
    library_resources::check_content_references(&db, &valid, &contracts).unwrap();
    db.execute("DELETE FROM library_identity", []).unwrap();
    let mut first = scope.clone();
    first.expected_source_id = None;
    library_resources::check_write_scope(&db, "library", Some(&first)).unwrap();
    crate::database::ensure_resource_source(&mut db).unwrap();
    let created = library_resources::scope(&db, &first).unwrap();
    crate::database::ensure_resource_source(&mut db).unwrap();
    assert_eq!(library_resources::scope(&db, &first).unwrap(), created);
}

#[test]
fn configured_replica_resource_import_captures_manifest_atomically_and_retains_old_log_gate() {
    let (mut db, scope) = db();
    let directory = Directory::new();
    let root = directory.0.join("cache");
    let input = directory.0.join("resources/input");
    fs::write(&input, b"native resource captured fact").unwrap();
    let manifest = import(&root, &input, &check).unwrap();
    let configuration = crate::database::capture::CaptureConfiguration {
        source_id: "library".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec!["resource_blobs".into(), "resource_local_files".into()],
    };
    crate::database::capture::configure(&mut db, &configuration).unwrap();
    db.execute("INSERT INTO replica_state VALUES('main','library','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[configuration.profile_hash.clone()]).unwrap();
    db.execute_batch("CREATE TEMP TRIGGER fail_resource_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'resource capture fault');END").unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("resource capture fault"));
    for table in [
        "resource_blobs",
        "resource_local_files",
        "replica_capture_batches",
        "replica_capture_parts",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    assert!(verify(&root, &manifest, &check).unwrap());
    db.execute_batch("DROP TRIGGER fail_resource_capture")
        .unwrap();
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
    let before_read = crate::database::replica_commit::token(&db).unwrap();
    assert_eq!(
        library_resources::read_sync_state(
            &db,
            &scope,
            &format!("tau-resource:{}", manifest.root_hash)
        )
        .unwrap()["held"],
        false
    );
    assert_eq!(
        crate::database::replica_commit::token(&db).unwrap(),
        before_read
    );
    library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true,
    )
    .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
    db.execute("UPDATE replica_state SET profile_hash=?1", ["b".repeat(64)])
        .unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("MIGRATION_REQUIRED"));
    db.execute(
        "UPDATE replica_state SET profile_hash=?1",
        [configuration.profile_hash],
    )
    .unwrap();
    db.execute("UPDATE replica_capture_state SET configuration=json_set(configuration,'$.tables',json('[\"contents\"]'))",[]).unwrap();
    assert!(library_resources::remember(
        &mut db,
        &scope,
        "library",
        &manifest,
        &file_path(&root, &manifest),
        true
    )
    .unwrap_err()
    .contains("MIGRATION_REQUIRED"));
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
}

#[test]
#[ignore = "requires isolated resource/database fixtures and serialized native requests"]
fn native_resource_ports() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::BufRead;
    let app_root = PathBuf::from(std::env::var("TAU_NATIVE_RESOURCE_DIRECTORY").unwrap());
    let db_path = app_root.join("main.db");
    let mut db = Connection::open(&db_path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    let scope = ResourceScope {
        expected_database_name: "library".into(),
        expected_generation: "generation".into(),
        expected_source_id: Some("library".into()),
    };
    let root = library_resources::directory(&app_root, "library");
    let mut plugin_guard = std::env::var("TAU_NATIVE_PLUGIN_TOKEN")
        .ok()
        .map(|token| crate::plugin_transport::test_host(&token));
    for line in std::io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        if input["action"] == "stop" {
            break;
        }
        let result: Result<serde_json::Value, String> = (|| {
            if input["action"] == "revokePlugin" {
                crate::plugin_transport::invalidate();
                return Ok(json!(true));
            }
            if input["action"] == "renewPlugin" {
                drop(plugin_guard.take());
                plugin_guard = Some(crate::plugin_transport::test_host(
                    input["token"].as_str().ok_or("token missing")?,
                ));
                return Ok(json!(true));
            }
            if input["action"] == "pluginImport" {
                let token = input["token"].as_str().ok_or("token missing")?;
                let database = input["database"].as_str().ok_or("database missing")?;
                let check = || {
                    library_resources::guard_plugin(Some(token), database, || {
                        library_resources::scope(&db, &scope)?;
                        Ok(())
                    })
                };
                check()?;
                let reference = input["reference"].as_str().ok_or("resource missing")?;
                if reference.starts_with("tau-resource:") {
                    if library_resources::read_manifest(&db, reference)?.is_none() {
                        return Err("RESOURCE_PENDING: 资源清单尚未接收".into());
                    }
                    return Ok(json!(reference));
                }
                let path = library_resources::managed_source(
                    &app_root,
                    input["reference"].as_str().ok_or("resource missing")?,
                )?;
                let manifest = import(&root, &path, &check)?;
                library_resources::guard_plugin(Some(token), database, || {
                    library_resources::remember(
                        &mut db,
                        &scope,
                        "library",
                        &manifest,
                        &file_path(&root, &manifest),
                        true,
                    )
                })?;
                return Ok(json!(format!("tau-resource:{}", manifest.root_hash)));
            }
            if input["action"] == "pluginWrite" {
                return library_resources::guard_plugin(
                    Some(input["token"].as_str().ok_or("token missing")?),
                    input["database"].as_str().ok_or("database missing")?,
                    || {
                        crate::database::write_plugin_data_in(
                            &mut db,
                            input["token"].as_str().ok_or("token missing")?,
                            input["pluginId"].as_str().ok_or("plugin missing")?,
                            &input["request"],
                        )
                    },
                );
            }
            if input["action"] == "pluginRead" {
                return library_resources::guard_plugin(
                    Some(input["token"].as_str().ok_or("token missing")?),
                    input["database"].as_str().ok_or("database missing")?,
                    || {
                        crate::database::resource_plugin_read(
                            &db,
                            input["ref"].as_str().ok_or("ref missing")?,
                            input["pluginId"].as_str().ok_or("plugin missing")?,
                        )
                    },
                );
            }
            if input["action"] == "createContent" {
                return crate::database::create_content_in(
                    &mut db,
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                    "library",
                )
                .map(|id| json!(id));
            }
            if input["action"] == "readContent" {
                return crate::database::resource_input_read(
                    &db,
                    input["id"].as_i64().ok_or("content id missing")?,
                );
            }
            if input["action"] == "updateContent" {
                crate::database::update_content_snapshot(
                    &mut db,
                    &serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                    "library",
                )?;
                return Ok(json!(true));
            }
            if input["action"] == "failContent" {
                db.execute_batch("CREATE TEMP TRIGGER input_failure BEFORE INSERT ON content_document_intents BEGIN SELECT RAISE(ABORT,'native content fault');END").map_err(|e|e.to_string())?;
                return Ok(json!(true));
            }
            if input["action"] == "resumeContent" {
                db.execute_batch("DROP TRIGGER input_failure")
                    .map_err(|e| e.to_string())?;
                return Ok(json!(true));
            }
            if input["action"] == "reopen" {
                db = Connection::open(&db_path).map_err(|e| e.to_string())?;
                db.execute_batch("PRAGMA foreign_keys=ON")
                    .map_err(|e| e.to_string())?;
                return Ok(json!(true));
            }
            if input["action"] == "fail" {
                db.execute_batch("CREATE TEMP TRIGGER resource_failure BEFORE INSERT ON resource_local_files BEGIN SELECT RAISE(ABORT,'native resource receipt fault');END").map_err(|e|e.to_string())?;
                return Ok(json!(true));
            }
            if input["action"] == "resume" {
                db.execute_batch("DROP TRIGGER resource_failure")
                    .map_err(|e| e.to_string())?;
                return Ok(json!(true));
            }
            library_resources::scope(&db, &scope)?;
            let cache = crate::replica_resource_cache::pins(&root)?;
            let mut pinned = cache.lock().map_err(|_| "cache fixture poisoned")?;
            if input["action"] == "cacheInventory" {
                return crate::replica_resource_cache::inventory(&db, &root, &pinned, &app_root);
            }
            let reference = input["reference"]
                .as_str()
                .ok_or("fixture reference missing")?;
            if input["action"] == "readSyncState" {
                return library_resources::read_sync_state(&db, &scope, reference);
            }
            if input["action"] == "import" {
                let path = library_resources::managed_source(&app_root, reference)?;
                let manifest = import(&root, &path, &check)?;
                library_resources::remember(
                    &mut db,
                    &scope,
                    "library",
                    &manifest,
                    &file_path(&root, &manifest),
                    true,
                )?;
                return Ok(
                    json!({"reference":format!("tau-resource:{}",manifest.root_hash),"manifest":manifest}),
                );
            }
            let Some(manifest) = library_resources::read_manifest(&db, reference)? else {
                return Ok(serde_json::Value::Null);
            };
            use crate::library_resources::{ResourceAction, ResourceRequest};
            let action = match input["action"].as_str().unwrap() {
                "resolve" => ResourceAction::Resolve,
                "resolveSession" => ResourceAction::ResolveSession,
                "read" => ResourceAction::ReadChunk,
                "install" => ResourceAction::InstallChunk,
                "quarantineChunk" => ResourceAction::QuarantineChunk,
                "evictCache" => ResourceAction::EvictCache,
                "readSyncInput" => ResourceAction::ReadSyncInput,
                _ => return Err("unknown resource fixture action".into()),
            };
            let request = ResourceRequest {
                scope: scope.clone(),
                action,
                reference: reference.into(),
                chunk: input["index"].as_u64().map(|index| index as usize),
                bytes: input["bytes"].as_str().map(str::to_owned),
                background: input["background"] == true,
            };
            if let Some(value) = library_resources::SyncInput::inspect(&db, &request)?
                .ready(&request, &root, &manifest)?
            {
                return Ok(value);
            }
            let mut execute = |request: &ResourceRequest| -> Result<serde_json::Value, String> {
                library_resources::scope(&db, &request.scope)?;
                match request.action {
                    ResourceAction::Resolve | ResourceAction::ResolveSession => {
                        if !assemble(&root, &manifest, &check)? {
                            library_resources::forget_missing(&db, &manifest.root_hash)?;
                            return Ok(serde_json::Value::Null);
                        }
                        let path = library_resources::remember_resolution(
                            &mut db,
                            request,
                            "library",
                            &manifest,
                            &root,
                            &mut pinned,
                        )?;
                        Ok(json!(path.to_string_lossy()))
                    }
                    ResourceAction::EvictCache => crate::replica_resource_cache::evict(
                        &mut db, &app_root, &root, &manifest, &pinned, &check,
                    )
                    .map(|freed| json!(freed)),
                    ResourceAction::ReadChunk => Ok(recover_chunk(
                        &root,
                        &manifest,
                        request.chunk.ok_or("fixture chunk missing")?,
                        &check,
                    )?
                    .map(|b| json!(STANDARD.encode(b)))
                    .unwrap_or(serde_json::Value::Null)),
                    ResourceAction::InstallChunk | ResourceAction::QuarantineChunk => {
                        let bytes = STANDARD
                            .decode(
                                request
                                    .bytes
                                    .as_deref()
                                    .ok_or("fixture chunk bytes missing")?,
                            )
                            .map_err(|e| e.to_string())?;
                        let chunk = manifest
                            .chunks
                            .get(request.chunk.ok_or("fixture chunk missing")?)
                            .ok_or("chunk missing")?;
                        persist_chunk(
                            &root,
                            chunk,
                            &bytes,
                            matches!(request.action, ResourceAction::QuarantineChunk),
                            &check,
                        )?;
                        Ok(json!(true))
                    }
                    _ => Err("unknown resource fixture action".into()),
                }
            };
            if matches!(request.action, ResourceAction::ReadSyncInput) {
                library_resources::read_sync_input(&request, &mut execute)
            } else {
                execute(&request)
            }
        })();
        println!(
            "TAU_NATIVE_RESOURCE_REPLY:{}",
            match result {
                Ok(value) => json!({"ok":value}),
                Err(error) => json!({"error":error}),
            }
        );
        std::io::stdout().flush().unwrap();
    }
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert!(!db
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap());
}

#[test]
fn plugin_resource_import_rechecks_workspace_during_io_and_final_fact_commit() {
    let owner = crate::plugin_transport::test_host("resource-plugin");
    let dir = Directory::new();
    let root = dir.0.join("cache");
    let path = dir.0.join("resources/resource");
    fs::write(
        &path,
        vec![4; crate::chunked_sync::protocol().chunk_bytes + 17],
    )
    .unwrap();
    let (mut db, scope) = db();
    assert!(
        library_resources::guard_plugin(Some("resource-plugin"), "other.db", || import(
            &root, &path, &check
        ))
        .is_err()
    );
    let revoked = Cell::new(false);
    let prepare = || {
        if root
            .join("chunks")
            .read_dir()
            .is_ok_and(|mut values| values.next().is_some())
            && !revoked.get()
        {
            revoked.set(true);
            crate::plugin_transport::invalidate();
        }
        library_resources::guard_plugin(Some("resource-plugin"), "fixture.db", || Ok(()))
    };
    assert!(import(&root, &path, &prepare)
        .unwrap_err()
        .contains("宿主会话已结束"));
    assert!(!db
        .prepare("SELECT 1 FROM resource_blobs")
        .unwrap()
        .exists([])
        .unwrap());
    let manifest = import(&root, &path, &check).unwrap();
    assert!(
        library_resources::guard_plugin(Some("resource-plugin"), "fixture.db", || {
            library_resources::remember(
                &mut db,
                &scope,
                "library",
                &manifest,
                &file_path(&root, &manifest),
                true,
            )
        })
        .is_err()
    );
    drop(owner);
    let _next = crate::plugin_transport::test_host("next-resource-plugin");
    library_resources::guard_plugin(Some("next-resource-plugin"), "fixture.db", || {
        library_resources::remember(
            &mut db,
            &scope,
            "library",
            &manifest,
            &file_path(&root, &manifest),
            true,
        )
    })
    .unwrap();
    assert!(verify(&root, &manifest, &check).unwrap());
}
