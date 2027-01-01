mod ai;
mod ai_fetch;
mod ai_settings;
mod app_feedback;
mod app_update;
mod audio_transcode;
mod board_pen;
mod chunked_sync;
mod collaboration;
mod collaboration_assets;
mod content_export;
mod content_history;
mod data_change_scope;
mod database;
mod history_archive;
mod history_compression;
mod history_payload;
mod history_preparation;
mod history_resources;
mod history_retention;
mod image_settings;
mod incoming_file;
mod incoming_share;
#[cfg(mobile)]
mod ink_stream;
#[cfg(target_os = "ios")]
mod ios_input_accessory;
mod library_files;
mod library_resources;
mod logger;
mod mcp_settings;
mod media_cache;
mod media_network;
mod media_stream;
mod models;
mod network_address;
mod plugin_ai;
mod plugin_ai_skills;
mod plugin_center;
mod plugin_fetch;
mod plugin_files;
mod plugin_permissions;
mod plugin_provider;
mod plugin_socket;
mod plugin_transport;
mod plugins;
mod provider_settings;
mod public_share;
mod reading_font;
mod recording;
mod remote_resource_cache;
mod replica_resource_cache;
mod replica_resource_files;
mod resource_upload;
mod setting;
mod sync;
mod tts_settings;
mod video_fullscreen;
mod widget_bridge;

use rusqlite::ffi::sqlite3_auto_extension;
use sqlite_vec::sqlite3_vec_init;
use std::sync::Once;

static SQLITE_VEC_INIT: Once = Once::new();

fn init_sqlite_extensions() {
    SQLITE_VEC_INIT.call_once(|| unsafe {
        assert_eq!(
            sqlite3_auto_extension(Some(database::replica_snapshot::pages::restrict_dbpage)),
            rusqlite::ffi::SQLITE_OK
        );
        sqlite3_auto_extension(Some(std::mem::transmute(sqlite3_vec_init as *const ())));
    });
}

#[tauri::command]
fn request_background(app: tauri::AppHandle) {
    #[cfg(target_os = "android")]
    {
        use jni::objects::JValue;
        use tauri::Manager;

        if let Some(main_webview) = app.get_webview_window("main") {
            let _ = main_webview.with_webview(|webview| {
                webview.jni_handle().exec(|env, activity, _webview| {
                    let _ =
                        env.call_method(activity, "moveTaskToBack", "(Z)Z", &[JValue::from(true)]);
                });
            });
            return;
        }
    }

    #[cfg(target_os = "ios")]
    let _ = app;

    #[cfg(not(target_os = "ios"))]
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_sqlite_extensions();

    tauri::Builder::default()
        .manage(media_stream::MediaStreamManager::default())
        .register_asynchronous_uri_scheme_protocol("taupages", |context, request, responder| {
            let owner = context.webview_label().to_owned();
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(database::replica_snapshot::pages::respond(&owner, request, |scope| {
                    database::replica_snapshot::validate_active_scope(&app, scope)
                }));
            });
        })
        .register_asynchronous_uri_scheme_protocol("tauplan", |context, request, responder| {
            let owner = context.webview_label().to_owned();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(database::replica_storage::respond(&owner, request));
            });
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_native_speech::init())
        .plugin(tauri_plugin_native_record::init())
        .plugin(tauri_plugin_ink_surface::init())
        .plugin(tauri_plugin_plugin_secrets::init())
        .plugin(tauri_plugin_local_notify::init())
        .plugin(tauri_plugin_replica_work::init())
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if window.label() == "main" {
                    use tauri::Manager;
                    window.state::<media_stream::MediaStreamManager>().sessions.close_all();
                    collaboration_assets::transfer::close_all();
                    #[cfg(native_pdf)]
                    database::release_pdf_sessions();
                }
                database::replica_snapshot::pages::release_window(window.label());
                database::replica_snapshot::release_window(window.label());
                let owner = window.label().to_owned();
                let destroyed = std::time::Instant::now();
                tauri::async_runtime::spawn_blocking(move || {
                    database::replica_storage::release_window(&owner, destroyed);
                    let _ = database::replica_library_bootstrap::release_window(&owner, destroyed);
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            ai::ai_library_acquire,
            ai::ai_library_assert,
            ai::ai_library_release,
            ai::ai_run_active,
            ai::ai_session_create,
            ai::ai_session_read,
            ai::ai_session_commit,
            ai::ai_session_patch,
            ai::ai_session_remove,
            ai::ai_session_list,
            ai::ai_session_stage_open,
            ai::ai_session_stage_write,
            ai::ai_session_stage_finish,
            ai::ai_model_config,
            ai::ai_http_context,
            ai::ai_mcp_context,
            ai::ai_custom_mcp_context,
            ai::ai_http_dispose,
            ai::ai_http_open,
            ai::ai_http_upload,
            ai::ai_http_response,
            ai::ai_http_read,
            ai::ai_http_cancel,
            ai_fetch::ai_http_fetch,
            database::todo_delete_group,
            database::todo_convert_event_to_todo,
            database::todo_unlink_schedule,
            database::todo_update_occurrence_override,
            database::todo_set_assistant_recurrence,
            database::todo_assistant_change,
            database::todo_assistant_group_preview,
            logger::app_log,
            app_feedback::app_feedback_image_write,
            app_feedback::app_feedback_image_discard,
            app_feedback::app_feedback_submit,
            app_feedback::app_feedback_inbox,
            app_feedback::app_feedback_inbox_sync,
            app_feedback::app_feedback_reply,
            app_feedback::app_feedback_mark_seen,
            app_update::app_update_check,
            app_update::app_update_download,
            app_update::app_update_install,
            reading_font::reading_font_catalog,
            reading_font::reading_font_installed,
            reading_font::reading_font_download,
            reading_font::reading_font_cancel_download,
            reading_font::reading_font_read,
            plugin_center::plugin_center_refresh,
            plugin_center::plugin_center_config,
            plugin_center::plugin_center_request,
            plugin_center::plugin_center_stage,
            plugin_center::plugin_center_commit,
            provider_settings::plugin_provider_save,
            provider_settings::plugin_provider_select,
            tts_settings::plugin_tts_mutate,
            image_settings::plugin_images_mutate,
            ai_settings::ai_settings_mutate,
            mcp_settings::ai_mcp_servers_mutate,
            plugin_transport::plugin_transport_connect,
            plugin_transport::plugin_transport_disconnect,
            plugin_transport::plugin_transport_reply,
            plugin_socket::plugin_socket_open,
            plugin_socket::plugin_socket_send,
            plugin_socket::plugin_socket_receive,
            plugin_socket::plugin_socket_close,
            plugin_socket::plugin_socket_dispose,
            plugin_fetch::plugin_fetch_open,
            plugin_fetch::plugin_fetch_upload,
            plugin_fetch::plugin_fetch_response,
            plugin_fetch::plugin_fetch_read,
            plugin_fetch::plugin_fetch_buffer,
            plugin_files::plugin_file_read,
            plugin_files::plugin_file_write,
            plugin_fetch::plugin_fetch_cancel,
            plugin_permissions::plugin_permissions_read,
            plugin_permissions::plugin_permissions_reset,
            plugin_permissions::plugin_permissions_usage,
            plugin_permissions::plugin_permissions_write,
            plugin_ai::plugin_ai_register,
            plugin_ai::plugin_ai_unregister,
            plugin_ai::plugin_ai_prepare,
            plugin_ai::plugin_ai_begin,
            plugin_ai::plugin_ai_finish,
            plugin_ai::plugin_ai_status,
            plugin_ai::plugin_ai_info,
            plugin_ai::plugin_ai_configure,
            plugin_ai::plugin_ai_revoke,
            plugin_ai::plugin_ai_running,
            plugin_ai::plugin_ai_usage,
            plugin_ai::plugin_ai_cancel,
            plugin_ai_skills::plugin_ai_skill_sources,
            plugin_ai_skills::plugin_ai_skill_read,
            plugins::plugin_packages,
            plugins::plugin_apply_pending,
            plugins::plugin_stage,
            plugins::plugin_commit,
            plugins::plugin_cancel,
            plugins::plugin_restore,
            plugins::plugin_set_enabled,
            plugins::plugin_reset_bundled_preferences,
            plugins::plugin_uninstall,
            database::plugin_data_read,
            database::plugin_excerpts,
            database::excerpt_open_target,
            database::plugin_material_card,
            database::ai_sql_query,
            database::plugin_flashcards,
            database::plugin_app_query,
            database::plugin_app_refs,
            database::plugin_entity_target,
            database::plugin_own_read,
            database::plugin_own_write,
            database::plugin_tasks_read,
            database::plugin_tasks_write,
            database::plugin_data_write,
            database::plugin_data_operations,
            database::plugin_kv_read,
            database::plugin_kv_write,
            database::plugin_kv_compare_and_delete,
            database::plugin_kv_clear,
            setting::bootstrap_app,
            setting::read_setting_json,
            setting::write_setting_json,
            database::list_databases,
            database::startup_recovery::startup_recovery,
            database::get_active_database_size,
            database::create_database,
            database::set_active_database,
            database::delete_database::list_database_sync_states,
            database::delete_database::inspect_database_delete,
            database::delete_database::delete_database,
            database::get_home_stats,
            database::get_cards_overview,
            database::get_batch_items,
            database::get_card_tags,
            database::search_all_content,
            database::get_card_detail,
            database::get_content_detail,
            database::read_content_state,
            database::prepare_content_entity_reference,
            database::read_content_preparation_page,
            database::replica_registration::replica_registration_observe,
            database::replica_registration::replica_registration_prepare,
            database::replica_registration::replica_exit,
            database::replica_registration::replica_pdf_annotations,
            database::replica_registration::replica_pdf_sources,
            database::replica_registration::replica_file_sources,
            database::replica_registration::replica_pdf_sessions,
            database::replica_library::replica_library_prepare,
            database::replica_library::replica_library_observe,
            database::replica_library_publication::replica_library_publication_observe,
            database::replica_library_publication::replica_library_publish,
            database::replica_library_bootstrap::replica_library_bootstrap_observe,
            database::replica_library_bootstrap::replica_library_bootstrap_commit,
            database::replica_library_bootstrap::replica_library_bootstrap_planning,
            database::replica_library_bootstrap::replica_library_bootstrap_open,
            database::replica_library_bootstrap::replica_library_bootstrap_close,
            database::capture_exchange::replica_capture_registration,
            database::replica_upgrade::replica_upgrade,
            database::capture_exchange::replica_bootstrap_observe,
            database::capture_exchange::replica_bootstrap_commit,
            database::replica_changeset_transfer::replica_changeset_transfer,
            database::capture_exchange::replica_capture_extend,
            database::actor_replacement::replica_actor_install,
            database::actor_replacement::replica_actor_observe,
            database::capture_exchange::replica_capture_snapshot,
            database::capture_exchange::replica_capture_observe,
            database::capture_exchange::replica_capture_tail,
            database::capture_exchange::replica_capture_inverse,
            database::capture_exchange::replica_capture_commit,
            database::capture_isolation::replica_capture_repair,
            database::replica_exchange::replica_endpoint,
            database::replica_storage::replica_storage,
            database::replica_snapshot::replica_snapshot_open,
            database::replica_snapshot::replica_snapshot_read,
            database::replica_snapshot::receipt::replica_snapshot_receipt,
            database::replica_snapshot::replica_snapshot_check,
            database::replica_resource_gc::replica_resource_gc,
            database::replica_snapshot::replica_snapshot_release,
            database::replica_exchange::replica_diagnostic_query,
            database::local_compaction::replica_compact_batch,
            database::manual_space::space_inspect,
            database::manual_space::space_recover,
            database::manual_space::space_run,
            database::manual_space::space_stop,
            history_preparation::prepare_content_history,
            history_resources::recovery::recover_content_history,
            history_resources::read_content_history_resources,
            history_resources::commit_content_history_resources,
            library_resources::library_resource,
            library_resources::plugin_library_resource,
            database::settle_operation_daily_counts,
            database::create_quick_card,
            database::database_generation,
            database::update_content,
            database::update_card_tags,
            database::update_card_top,
            database::update_card_links,
            database::add_content_link,
            database::remove_content_link,
            database::get_cards_by_ids,
            database::delete_card,
            database::entity_context_get,
            database::entity_context_resolve_entities,
            database::entity_refs_pending,
            database::entity_refs_apply,
            database::get_database_schema_status,
            database::create_content,
            database::diary_list_entries,
            database::diary_get_entry,
            database::diary_upsert_entry,
            database::diary_append_segment,
            database::diary_delete_entry,
            database::diary_delete_segment,
            database::diary_get_tag_settings,
            database::diary_upsert_tag_setting,
            database::diary_rename_tag_setting,
            database::diary_delete_tag_setting,
            database::diary_update_tags,
            database::todo_list_groups,
            database::todo_get_system_groups,
            database::todo_create_group,
            database::todo_update_group,
            database::todo_archive_group,
            database::todo_reorder_groups,
            database::todo_get_group_stats,
            database::todo_get_system_group_stats,
            database::todo_list_items,
            database::todo_list_items_by_type,
            database::todo_get_item_by_id,
            database::todo_create_item,
            database::todo_create_item_relative,
            database::todo_update_item,
            database::todo_batch_update_items,
            database::todo_note_link_list,
            database::todo_note_link_add,
            database::todo_note_link_remove,
            database::calendar_note_link_list,
            database::calendar_note_link_add,
            database::calendar_note_link_remove,
            database::doc_tasks_list,
            database::doc_tasks_toggle,
            database::doc_tasks_promote,
            database::doc_tasks_exclude_document,
            database::reminder_list,
            database::reminder_document_access,
            database::reminder_set,
            database::reminder_upcoming,
            database::todo_toggle_complete_cascade,
            database::todo_move_and_reorder,
            database::todo_archive_item,
            database::todo_delete_item,
            database::todo_delete_item_cascade,
            database::todo_get_recurrence,
            database::todo_get_assistant_states,
            database::todo_get_recurrence_by_item,
            database::todo_create_recurrence,
            database::todo_update_recurrence,
            database::todo_delete_recurrence,
            database::todo_delete_recurrence_by_item,
            database::todo_get_recurrence_completions,
            database::todo_get_recurrence_completion,
            database::todo_get_recurrence_days,
            database::todo_complete_recurrence,
            database::todo_uncomplete_recurrence,
            database::todo_skip_recurrence,
            database::article_list,
            database::article_list_tags,
            database::article_get,
            database::article_create,
            database::article_update,
            database::article_delete,
            database::project_list,
            database::project_get,
            database::project_item_list,
            database::project_create,
            database::project_update,
            database::project_delete,
            database::project_item_create,
            database::project_item_update,
            database::project_item_delete,
            database::project_item_link,
            database::project_item_remove_at,
            database::project_item_move,
            database::plugin_pomodoro,
            database::pomodoro_list_presets,
            database::pomodoro_create_preset,
            database::pomodoro_update_preset,
            database::pomodoro_archive_preset,
            database::pomodoro_reorder_presets,
            database::pomodoro_delete_preset,
            database::pomodoro_get_active_session,
            database::pomodoro_get_live_snapshot,
            database::pomodoro_start_session,
            database::pomodoro_update_binding,
            database::pomodoro_pause_session,
            database::pomodoro_resume_session,
            database::pomodoro_stop_session,
            database::pomodoro_skip_break,
            database::pomodoro_advance_phase,
            database::pomodoro_list_sessions,
            database::pomodoro_list_notes,
            database::pomodoro_update_session,
            database::pomodoro_delete_session,
            database::pomodoro_delete_sessions,
            database::calendar_get_all,
            database::calendar_get_holidays_by_year,
            database::calendar_create,
            database::calendar_update,
            database::calendar_delete,
            database::calendar_group_get_all,
            database::calendar_event_get_by_id,
            database::calendar_event_get_by_date_range,
            database::calendar_event_create,
            database::calendar_event_update,
            database::calendar_update_recurring_event,
            database::calendar_event_delete,
            database::calendar_delete_recurring_event,
            database::pomodoro_summary_today,
            database::pomodoro_summary_total,
            database::pomodoro_summary_daily,
            database::pomodoro_summary_by_target,
            database::flashcard_list_decks,
            database::flashcard_create_deck,
            database::flashcard_update_deck,
            database::flashcard_delete_deck,
            database::flashcard_list_cards,
            database::flashcard_get_card,
            database::flashcard_create_card,
            database::flashcard_create_cards,
            database::flashcard_update_card,
            database::flashcard_delete_card,
            database::flashcard_plan_candidates,
            database::flashcard_get_cards,
            database::flashcard_list_siblings,
            database::flashcard_submit_review,
            database::flashcard_undo_review,
            database::flashcard_review_stats,
            database::flashcard_get_schedule,
            database::flashcard_save_schedule,
            database::flashcard_today_usage,
            database::flashcard_reset_card_progress,
            database::flashcard_restore_card_progress,
            database::flashcard_bury_card,
            database::flashcard_unbury_cards,
            database::flashcard_reschedule_cards,
            database::flashcard_restore_rescheduled,
            database::flashcard_retention_stats,
            database::flashcard_diagnosis,
            resource_upload::resource_upload_begin,
            resource_upload::pdf_upload_url,
            resource_upload::resource_upload_write,
            resource_upload::resource_upload_cancel,
            resource_upload::upload_resource,
            resource_upload::resource_upload_test,
            resource_upload::read_resource_bytes,
            resource_upload::read_image_resource,
            resource_upload::read_resource_thumb,
            content_export::export_share_file,
            content_export::export_save_image,
            remote_resource_cache::remote_resource_to_local,
            recording::recording_start,
            recording::recording_pause,
            recording::recording_resume,
            recording::recording_stop,
            recording::recording_cancel,
            recording::recording_discard,
            recording::recording_open_settings,
            recording::recording_pending,
            recording::recording_recover,
            recording::transcript_audio_prepare,
            recording::transcript_audio_read,
            recording::transcript_audio_release,
            sync::sync_check_versions,
            sync::sync_upload_database,
            sync::sync_download_database,
            sync::resource_sync_refresh,
            sync::resource_sync_start,
            sync::resource_sync_retry_failed,
            sync::resource_sync_cancel,
            sync::resource_sync_get_progress,
            sync::resource_sync_get_status,
            sync::resource_sync_scan_local_large,
            sync::resource_sync_plan,
            sync::resource_sync_download_file,
            sync::resource_sync_blacklist_list,
            sync::resource_sync_blacklist_add,
            sync::resource_sync_blacklist_remove,
            sync::resource_sync_skip_downloads_list,
            sync::resource_sync_skip_downloads_add,
            sync::resource_sync_skip_downloads_remove,
            sync::resource_sync_inspect_file,
            collaboration::collab_get_identity,
            collaboration::collab_update_nickname,
            collaboration::collab_request,
            collaboration_assets::collab_resource,
            collaboration_assets::transfer::collab_transfer,
            collaboration::collab_input_draft,
            collaboration::collab_cache_read,
            collaboration::collab_cache_recovery_read,
            collaboration::collab_cache_adopt,
            collaboration::collab_cache_promote,
            collaboration::collab_cache_recovery_index,
            collaboration::collab_local_recovery_preparation_page,
            collaboration::collab_local_cache_preparation_page,
            collaboration::collab_cache_confirm_prepared,
            collaboration::collab_cache_discard,
            collaboration::collab_cache_snapshot,
            collaboration::collab_cache_append,
            content_history::collab_local_history,
            collaboration::collab_cache_list,
            collaboration::collab_recovery,
            collaboration::collab_node_views,
            collaboration::collab_update_node_view,
            database::collab_bind_content,
            database::collab_get_binding,
            database::collab_list_bindings,
            database::collab_unbind_content,
            database::collab_project_content,
            incoming_file::incoming_file_take,
            incoming_share::incoming_share_take,
            incoming_share::incoming_share_commit_attachment,
            #[cfg(native_pdf)]
            incoming_share::incoming_share_pdf,
            incoming_share::incoming_share_read_book,
            incoming_share::incoming_share_read_image_data_url,
            incoming_share::incoming_share_acknowledge,
            incoming_share::incoming_share_release,
            widget_bridge::quick_action_take,
            widget_bridge::widget_snapshot_update,
            public_share::public_share_content_status,
            public_share::public_share_get_state,
            public_share::public_share_overview,
            public_share::public_share_start_pairing,
            public_share::public_share_poll_pairing,
            public_share::public_share_cancel_pairing,
            public_share::public_share_decide_pairing,
            public_share::public_share_list_devices,
            public_share::public_share_revoke_device,
            public_share::public_share_publish,
            public_share::public_share_check_operation,
            public_share::public_share_cancel,
            database::random_walk_daily_deck,
            database::random_walk_daily_advance,
            database::random_walk_daily_reroll,
            database::random_walk_pick,
            database::random_walk_get,
            database::random_walk_neighbors,
            database::random_walk_mark_seen,
            database::random_walk_mute,
            database::media_note_list,
            database::media_note_get,
            database::media_note_chats,
            database::media_note_link_chat,
            database::media_note_create,
            database::media_note_relink_remote,
            database::media_note_update_meta,
            database::media_note_batch_update,
            database::media_note_record_progress,
            database::media_note_suppress_autocomplete,
            database::media_note_save_transcript,
            database::media_note_note_create,
            database::media_note_note_rename,
            database::media_note_note_delete,
            database::media_note_delete_impact,
            database::media_note_delete_batch,
            database::whiteboard_list,
            database::whiteboard_open,
            database::whiteboard_save,
            database::whiteboard_update_meta,
            database::whiteboard_references,
            database::whiteboard_delete,
            database::whiteboard_source,
            board_pen::board_pen_connect,
            board_pen::board_pen_update,
            database::ebook_list,
            database::ebook_get,
            database::ebook_import,
            database::ebook_update_meta,
            database::ebook_batch_update,
            database::ebook_rename_tag,
            database::ebook_delete_tag,
            database::ebook_record_progress,
            database::ebook_annotations_list,
            database::pdf_ink_page,
            database::pdf_ink_pending,
            database::pdf_ink_stage,
            database::pdf_ink_commit,
            database::ebook_annotation_upsert,
            database::ebook_annotation_delete,
            database::ebook_bookmarks_list,
            database::ebook_bookmark_upsert,
            database::ebook_bookmark_delete,
            database::ebook_delete_impact,
            database::ebook_delete_batch,
            database::ebook_related_list,
            database::ebook_create_related_doc,
            database::ebook_link_related,
            #[cfg(native_pdf)]
            database::pdf_available,
            #[cfg(native_pdf)]
            database::pdf_open,
            #[cfg(native_pdf)]
            database::pdf_call,
            #[cfg(native_pdf)]
            database::pdf_inspect,
            database::ebook_read_file_bytes,
            media_stream::media_stream_open,
            media_stream::media_stream_close,
            media_stream::media_stream_resolve_refresh,
            media_stream::media_stream_health,
            media_cache::media_cache_status,
            media_cache::media_cache_manage,
            media_cache::media_cache_remove,
            media_cache::media_cache_release,
            media_cache::media_cache_prepare,
            media_cache::media_cache_cancel,
            media_cache::media_audio_peaks,
            video_fullscreen::set_video_fullscreen,
            request_background
        ])
        .setup(|app| {
            // 最先打开日志文件，后续所有模块的启动输出才能落盘
            logger::init(app.handle());
            logger::info(format!("[plugins] 原生宿主能力 {:?}", plugin_center::host_capabilities()));
            history_preparation::start(app.handle().clone());
            database::register_pomodoro_live_app(app.handle().clone());
            {
                use tauri::Manager;
                if let Ok(cache) = app.path().app_cache_dir() {
                    tauri::async_runtime::spawn_blocking(move || {
                        if database::replica_storage::recover(&cache).is_err() {
                            logger::warn("[replica:plan] reason=storage-cleanup errorCode=REPLICA_STORAGE_IO");
                        }
                    });
                }
                app.manage(incoming_share::StagedShareBatches::default());
                app.manage(widget_bridge::PendingQuickActions::default());
            }
            #[cfg(target_os = "ios")]
            {
                use tauri::Manager;
                app.manage(incoming_share::PendingIncomingShare::default());
                widget_bridge::install_ios_shortcut_handler(app.handle());
                if let Some(main_webview) = app.get_webview_window("main") {
                    let _ = main_webview
                        .with_webview(|webview| ios_input_accessory::hide(webview.inner()));
                }
            }
            // 启动后后台补齐缺失的封面缩略图，避免列表打开时在关键路径现场解码全尺寸图
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                resource_upload::prewarm_resource_thumbs(handle).await;
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(any(target_os = "android", target_os = "ios"))]
            if let tauri::RunEvent::WindowEvent { ref label, ref event, .. } = _event {
                use tauri::Emitter;
                if label == "main" {
                    match event {
                        tauri::WindowEvent::Resumed => { let _ = _app.emit("app-foreground", ()); }
                        tauri::WindowEvent::Suspended => { let _ = _app.emit("app-background", ()); }
                        _ => {}
                    }
                }
            }
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = _event {
                widget_bridge::receive_ios_opened(_app, &urls);
                incoming_share::receive_ios_opened(_app, &urls);
            }
        });
}
