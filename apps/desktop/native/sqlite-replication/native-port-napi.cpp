extern "C" int tau_pending_pages(sqlite3*, unsigned, unsigned char*, size_t);
extern "C" int tau_image_pages(sqlite3*, unsigned, unsigned char*, size_t);

namespace TauSync {

struct Conflict { int type; std::string table; };

int AbortConflict(void* context, int type, sqlite3_changeset_iter* iterator) {
	auto* conflicts = static_cast<std::vector<Conflict>*>(context);
	const char* table = nullptr;
	int columns = 0, operation = 0, indirect = 0;
	if (type != SQLITE_CHANGESET_FOREIGN_KEY) sqlite3changeset_op(iterator, &table, &columns, &operation, &indirect);
	conflicts->push_back({type, table ? table : ""});
	return SQLITE_CHANGESET_ABORT;
}

Napi::Value Fail(Napi::Env env, Database* db, int status) {
	Database::ThrowSqliteError(env, db->GetAddon(), sqlite3_errstr(status), status);
	return env.Undefined();
}

// Both handles stay on the calling thread. Bind SQLite values directly, including
// signed 64-bit integers, empty blobs and text with embedded NULs.
int CopyTable(sqlite3* source, sqlite3* target, const std::string& name) {
	char* query = sqlite3_mprintf("SELECT * FROM main.\"%w\"", name.c_str());
	if (!query) return SQLITE_NOMEM;
	sqlite3_stmt* read = nullptr;
	int status = sqlite3_prepare_v2(source, query, -1, &read, nullptr);
	sqlite3_free(query);
	if (status != SQLITE_OK) return status;
	const int columns = sqlite3_column_count(read);
	sqlite3_str* sql = sqlite3_str_new(target);
	sqlite3_str_appendf(sql, "INSERT INTO main.\"%w\"(", name.c_str());
	for (int i = 0; i < columns; ++i) {
		const char* column = sqlite3_column_name(read, i);
		if (!column) { status = SQLITE_NOMEM; break; }
		sqlite3_str_appendf(sql, "%s\"%w\"", i ? "," : "", column);
	}
	sqlite3_str_appendall(sql, ") VALUES(?");
	for (int i = 1; i < columns; ++i) sqlite3_str_appendall(sql, ",?");
	sqlite3_str_appendall(sql, ")");
	char* insert = sqlite3_str_finish(sql);
	sqlite3_stmt* write = nullptr;
	if (!insert) status = SQLITE_NOMEM;
	if (status == SQLITE_OK) status = sqlite3_prepare_v2(target, insert, -1, &write, nullptr);
	sqlite3_free(insert);
	while (status == SQLITE_OK && (status = sqlite3_step(read)) == SQLITE_ROW) {
		for (int i = 0; i < columns; ++i) {
			status = sqlite3_bind_value(write, i + 1, sqlite3_column_value(read, i));
			if (status != SQLITE_OK) break;
		}
		if (status != SQLITE_OK) break;
		status = sqlite3_step(write);
		if (status != SQLITE_DONE) break;
		status = sqlite3_reset(write);
	}
	sqlite3_finalize(write);
	sqlite3_finalize(read);
	return status == SQLITE_DONE ? SQLITE_OK : status;
}

Napi::Value Value(Napi::Env env, sqlite3_value* value) {
	return value ? Data::GetValueJS(env, value, true) : env.Undefined();
}

Napi::Value TextBytes(Napi::Env env, sqlite3_value* value) {
	if (!value || sqlite3_value_type(value) != SQLITE_TEXT) return env.Undefined();
	const unsigned char* data = sqlite3_value_text(value);
	const int size = sqlite3_value_bytes(value);
	return Napi::Buffer<unsigned char>::Copy(env, data ? data : reinterpret_cast<const unsigned char*>(""), size);
}

int InspectRows(Napi::Env env, sqlite3_changeset_iter* iterator, Napi::Array rows, Napi::Function* visit = nullptr) {
	int status = SQLITE_OK;
	uint32_t row_index = 0;
	while ((status = sqlite3changeset_next(iterator)) == SQLITE_ROW) {
		Napi::HandleScope scope(env);
		const char* table = nullptr;
		int columns = 0, operation = 0, indirect = 0;
		unsigned char* primary_key = nullptr;
		int pk_columns = 0;
		status = sqlite3changeset_op(iterator, &table, &columns, &operation, &indirect);
		if (status != SQLITE_OK) break;
		status = sqlite3changeset_pk(iterator, &primary_key, &pk_columns);
		if (status != SQLITE_OK) break;
		auto row = Napi::Object::New(env);
		auto old_values = Napi::Array::New(env, columns);
		auto new_values = Napi::Array::New(env, columns);
		auto keys = Napi::Array::New(env, columns);
		auto old_text = Napi::Array::New(env, visit ? columns : 0);
		auto new_text = Napi::Array::New(env, visit ? columns : 0);
		for (int column = 0; column < columns; ++column) {
			sqlite3_value* before = nullptr;
			sqlite3_value* after = nullptr;
			if (operation != SQLITE_INSERT) status = sqlite3changeset_old(iterator, column, &before);
			if (status != SQLITE_OK) break;
			if (operation != SQLITE_DELETE) status = sqlite3changeset_new(iterator, column, &after);
			if (status != SQLITE_OK) break;
			old_values.Set(column, Value(env, before));
			new_values.Set(column, Value(env, after));
			keys.Set(column, Napi::Boolean::New(env, primary_key[column] != 0));
			if (visit) {
				old_text.Set(column, TextBytes(env, before));
				new_text.Set(column, TextBytes(env, after));
			}
		}
		if (status != SQLITE_OK) break;
		row.Set("table", StringFromUtf8(env, table, -1));
		row.Set("operation", Napi::String::New(env, operation == SQLITE_INSERT ? "insert" : operation == SQLITE_DELETE ? "delete" : "update"));
		row.Set("indirect", Napi::Boolean::New(env, indirect != 0));
		row.Set("primaryKey", keys);
		row.Set("oldValues", old_values);
		row.Set("newValues", new_values);
		if (visit) {
			auto text = Napi::Object::New(env);
			text.Set("oldValues", old_text);
			text.Set("newValues", new_text);
			row.Set("textBytes", text);
			visit->Call({row});
		}
		else rows.Set(row_index++, row);
		if (env.IsExceptionPending()) return SQLITE_ABORT;
	}
	return status;
}

int FinishInspect(Napi::Env env, sqlite3_changeset_iter* iterator, Napi::Array rows, Napi::Function* visit = nullptr) {
	int status = InspectRows(env, iterator, rows, visit);
	int final_status = sqlite3changeset_finalize(iterator);
	return status == SQLITE_DONE ? final_status : status;
}

int Inspect(Napi::Env env, const void* bytes, int length, Napi::Array rows) {
	sqlite3_changeset_iter* iterator = nullptr;
	int status = sqlite3changeset_start(&iterator, length, const_cast<void*>(bytes));
	if (status != SQLITE_OK) { if (iterator) sqlite3changeset_finalize(iterator); return status; }
	return FinishInspect(env, iterator, rows);
}

struct Stream {
	Napi::Function callback;
};

int Read(void* context, void* bytes, int* length) {
	auto* stream = static_cast<Stream*>(context);
	auto env = stream->callback.Env();
	Napi::HandleScope scope(env);
	if (*length <= 0) { *length = 0; return SQLITE_OK; }
	auto value = stream->callback.Call({Napi::Number::New(env, *length)});
	if (env.IsExceptionPending()) { *length = 0; return SQLITE_ABORT; }
	if (!value.IsBuffer()) {
		Napi::TypeError::New(env, "Changeset input must return a Buffer").ThrowAsJavaScriptException();
		*length = 0; return SQLITE_ABORT;
	}
	auto buffer = value.As<Napi::Buffer<char>>();
	if (buffer.Length() > static_cast<size_t>(*length)) {
		Napi::RangeError::New(env, "Changeset input exceeds requested capacity").ThrowAsJavaScriptException();
		*length = 0; return SQLITE_ABORT;
	}
	if (buffer.Length()) memcpy(bytes, buffer.Data(), buffer.Length());
	*length = static_cast<int>(buffer.Length());
	return SQLITE_OK;
}

int Write(void* context, const void* bytes, int length) {
	auto* stream = static_cast<Stream*>(context);
	auto env = stream->callback.Env();
	for (int offset = 0; offset < length;) {
		Napi::HandleScope scope(env);
		const int size = length - offset > 512 * 1024 ? 512 * 1024 : length - offset;
		stream->callback.Call({Napi::Buffer<char>::Copy(env, static_cast<const char*>(bytes) + offset, size)});
		if (env.IsExceptionPending()) return SQLITE_ABORT;
		offset += size;
	}
	return SQLITE_OK;
}

}

int Database::TauAuthorize(void* context, int action, const char* table, const char*, const char* schema, const char*) {
	auto* db = static_cast<Database*>(context);
	if (action == SQLITE_READ && table) {
		auto record = [&](const char* database) {
			std::string key = std::string(database) + "." + table;
			db->tau_preparing_reads.insert(key);
			if (db->tau_read_scope) db->tau_scope_reads.insert(key);
		};
		if (schema) record(schema);
		else {
			// Unqualified COUNT(*) may omit the database name; retain every possible dependency.
			for (int index = 0;; ++index) {
				const char* name = sqlite3_db_name(db->db_handle, index);
				if (!name) break;
				record(name);
			}
		}
	}
	return SQLITE_OK;
}

void Database::TauInitialize() {
	// The connection factory owns authorizer composition and installs tracking before statements are prepared.
	sqlite3_set_authorizer(db_handle, TauAuthorize, this);
}

int Database::TauCommit(void* context) {
	auto* db = static_cast<Database*>(context);
	if (db->tau_commit_wake) uv_async_send(db->tau_commit_wake);
	return 0;
}

void Database::TauRollback(void* context) { TauCommit(context); }

NODE_METHOD(Database::JS_tauSync) {
	UseIsolate;
	REQUIRE_ARGUMENT_STRING(first, Napi::String command);
	UNWRAP_OR_RETURN(Database, db, info.This());
	REQUIRE_DATABASE_OPEN(db->GetState());
	REQUIRE_DATABASE_NOT_BUSY(db->GetState());
	REQUIRE_DATABASE_NO_ITERATORS_UNLESS_UNSAFE(db->GetState());
	std::string action = command.Utf8Value();
	if (action == "sameFile") {
		int moved = 0;
		const int status = sqlite3_file_control(db->db_handle, "main", SQLITE_FCNTL_HAS_MOVED, &moved);
#ifdef _WIN32
		// The Windows VFS holds an open file handle without FILE_SHARE_DELETE.
		if (status == SQLITE_NOTFOUND) return Napi::Boolean::New(env, true);
#endif
		return Napi::Boolean::New(env, status == SQLITE_OK && !moved);
	}
	if (action == "memory") {
		auto result = Napi::Object::New(env);
		auto measure = [&](const char* key, int counter) {
			sqlite3_int64 value = 0, peak = 0;
			if (sqlite3_db_status64(db->db_handle, counter, &value, &peak, 0) == SQLITE_OK)
				result.Set(key, Napi::Number::New(env, static_cast<double>(value)));
		};
		measure("cacheBytes", SQLITE_DBSTATUS_CACHE_USED);
		measure("schemaBytes", SQLITE_DBSTATUS_SCHEMA_USED);
		measure("statementBytes", SQLITE_DBSTATUS_STMT_USED);
		measure("tempSpillBytes", SQLITE_DBSTATUS_TEMPBUF_SPILL);
		const auto capture = db->tau_session ? sqlite3session_memory_used(db->tau_session) : 0;
		const auto delta = db->tau_delta ? sqlite3session_memory_used(db->tau_delta) : 0;
		result.Set("sessionBytes", Napi::Number::New(env, static_cast<double>(capture + delta)));
		result.Set("diffBytes", Napi::Number::New(env, db->tau_diff_image.capacity()));
		return result;
	}
	if (action == "copyFactTable") {
		if (!info[1].IsObject() || !IsInstanceOf<Database>(env, info[1]) || !info[2].IsString())
			return ThrowTypeError(env, "Expected fact mirror and table name");
		UNWRAP_OR_RETURN(Database, mirror, info[1]);
		REQUIRE_DATABASE_OPEN(mirror->GetState());
		REQUIRE_DATABASE_NOT_BUSY(mirror->GetState());
		REQUIRE_DATABASE_NO_ITERATORS(mirror->GetState());
		const auto name = info[2].As<Napi::String>().Utf8Value();
		const char* file = sqlite3_db_filename(mirror->db_handle, "main");
		if (db == mirror || (file && *file) || sqlite3_get_autocommit(mirror->db_handle) ||
			sqlite3_get_autocommit(db->db_handle) || name.empty() || name.find('\0') != std::string::npos)
			return ThrowTypeError(env, "Expected source transaction and private mirror transaction");
		db->busy = mirror->busy = true;
		int status = TauSync::CopyTable(db->db_handle, mirror->db_handle, name);
		db->busy = mirror->busy = false;
		if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		return env.Undefined();
	}
	if (action == "snapshot") {
		const char* path = sqlite3_db_filename(db->db_handle, "main");
		if (!path || !*path || !info[1].IsFunction() || TauSnapshot::pending) return ThrowTypeError(env, "Expected snapshot factory");
		const std::string filename(path);
		TauSnapshot::pending = filename.c_str();
		auto result = info[1].As<Napi::Function>().Call({});
		TauSnapshot::pending = nullptr;
		return result;
	}
	if (action == "restoreInsertRowid") {
		if (sqlite3_get_autocommit(db->db_handle) || !info[1].IsBigInt()) return ThrowTypeError(env, "Expected transaction and row id");
		bool exact = false;
		auto id = info[1].As<Napi::BigInt>().Int64Value(&exact);
		if (!exact) return ThrowRangeError(env, "Invalid row id");
		sqlite3_set_last_insert_rowid(db->db_handle, id);
		return env.Undefined();
	}
	if (action == "pendingPages") {
		if (!info[1].IsBuffer() || !info[2].IsNumber()) return ThrowTypeError(env, "Expected page buffer and page size");
		auto output = info[1].As<Napi::Buffer<unsigned char>>();
		return Napi::Number::New(env, tau_pending_pages(db->db_handle, info[2].As<Napi::Number>().Uint32Value(), output.Data(), output.Length()));
	}
	if (action == "imagePages") {
		if (!info[1].IsBuffer() || !info[2].IsNumber()) return ThrowTypeError(env, "Expected image buffer and first page");
		auto output = info[1].As<Napi::Buffer<unsigned char>>();
		int status = tau_image_pages(db->db_handle, info[2].As<Napi::Number>().Uint32Value(), output.Data(), output.Length());
		if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		return env.Undefined();
	}
	if (action == "watchCommit") {
		if (!info[1].IsFunction()) return ThrowTypeError(env, "Commit observer must be a function");
		if (db->tau_commit_wake) return ThrowTypeError(env, "A commit observer is already installed");
		uv_loop_t* loop = nullptr;
		if (napi_get_uv_event_loop(env, &loop) != napi_ok || !loop) return ThrowTypeError(env, "Commit observer event loop is unavailable");
		auto* wake = new uv_async_t;
		int status = uv_async_init(loop, wake, [](uv_async_t* handle) {
			auto* owner = static_cast<Database*>(handle->data);
			if (!owner || !owner->open || !sqlite3_get_autocommit(owner->db_handle)) return;
			Napi::HandleScope scope(owner->Env());
			auto listener = owner->tau_commit_listener.Value();
			if (listener.IsFunction()) listener.Call({});
		});
		if (status != 0) { delete wake; return ThrowTypeError(env, "Commit observer could not be initialized"); }
		wake->data = db;
		db->tau_commit_wake = wake;
		db->tau_commit_listener.Reset(info[1].As<Napi::Function>(), 0);
		uv_unref(reinterpret_cast<uv_handle_t*>(wake));
		sqlite3_commit_hook(db->db_handle, TauCommit, db);
		sqlite3_rollback_hook(db->db_handle, TauRollback, db);
		return env.Undefined();
	}
	if (action == "start" || action == "startDelta") {
		sqlite3_session*& session = action == "start" ? db->tau_session : db->tau_delta;
		if (session) return ThrowTypeError(env, "A capture session is already active");
		if (!info[1].IsArray()) return ThrowTypeError(env, "Capture tables must be an array");
		auto tables = info[1].As<Napi::Array>();
		std::vector<std::string> names;
		for (uint32_t index = 0; index < tables.Length(); ++index) {
			auto value = tables.Get(index);
			if (!value.IsString()) return ThrowTypeError(env, "Capture table names must be strings");
			std::string name = value.As<Napi::String>().Utf8Value();
			if (name.empty() || name.find('\0') != std::string::npos) return ThrowTypeError(env, "Invalid capture table name");
			names.push_back(name);
		}
		int status = sqlite3session_create(db->db_handle, "main", &session);
		for (const auto& name : names) {
			if (status != SQLITE_OK) break;
			status = sqlite3session_attach(session, name.c_str());
		}
		if (status != SQLITE_OK) { if (session) sqlite3session_delete(session); session = nullptr; return TauSync::Fail(env, db, status); }
		return env.Undefined();
	}
	if (action == "stop" || action == "stopDelta") {
		sqlite3_session*& session = action == "stop" ? db->tau_session : db->tau_delta;
		if (session) sqlite3session_delete(session);
		session = nullptr;
		return env.Undefined();
	}
	if (action == "writeChanges" || action == "writeDelta") {
		sqlite3_session* session = action == "writeChanges" ? db->tau_session : db->tau_delta;
		if (!session) return ThrowTypeError(env, "No capture session is active");
		if (!info[1].IsFunction()) return ThrowTypeError(env, "Changeset output must be a function");
		TauSync::Stream stream{info[1].As<Napi::Function>()};
		db->busy = true;
		int status = sqlite3session_changeset_strm(session, TauSync::Write, &stream);
		db->busy = false;
		if (env.IsExceptionPending()) return env.Undefined();
		if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		return env.Undefined();
	}
	if (action == "visitChanges") {
		if (!info[1].IsObject()) return ThrowTypeError(env, "Changeset inspection requires callbacks");
		auto request = info[1].As<Napi::Object>();
		if (!request.Get("read").IsFunction() || !request.Get("visit").IsFunction()) return ThrowTypeError(env, "Invalid changeset inspection callbacks");
		TauSync::Stream stream{request.Get("read").As<Napi::Function>()};
		auto visit = request.Get("visit").As<Napi::Function>();
		sqlite3_changeset_iter* iterator = nullptr;
		int status = sqlite3changeset_start_strm(&iterator, TauSync::Read, &stream);
		if (status == SQLITE_OK) status = TauSync::FinishInspect(env, iterator, Napi::Array::New(env), &visit);
		else if (iterator) sqlite3changeset_finalize(iterator);
		if (env.IsExceptionPending()) return env.Undefined();
		if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		return env.Undefined();
	}
	if (action == "applyChanges") {
		if (!info[1].IsFunction()) return ThrowTypeError(env, "Changeset input must be a function");
		if (sqlite3_get_autocommit(db->db_handle)) return ThrowTypeError(env, "Apply requires an outer transaction");
		TauSync::Stream stream{info[1].As<Napi::Function>()};
		std::vector<TauSync::Conflict> conflicts;
		db->busy = true;
		int status = sqlite3changeset_apply_v2_strm(db->db_handle, TauSync::Read, &stream, nullptr, TauSync::AbortConflict, &conflicts, nullptr, nullptr, SQLITE_CHANGESETAPPLY_FKNOACTION);
		db->busy = false;
		if (db->was_js_error) { db->ThrowDatabaseError(env); return env.Undefined(); }
		if (env.IsExceptionPending()) return env.Undefined();
		auto result = Napi::Object::New(env);
		result.Set("status", Napi::Number::New(env, status));
		return result;
	}
	if (action == "take" || action == "takeDelta") {
		sqlite3_session* session = action == "take" ? db->tau_session : db->tau_delta;
		if (!session) return ThrowTypeError(env, "No capture session is active");
		int length = 0;
		void* bytes = nullptr;
		int status = sqlite3session_changeset(session, &length, &bytes);
		if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		auto result = Napi::Buffer<char>::Copy(env, length ? static_cast<const char*>(bytes) : "", length);
		sqlite3_free(bytes);
		return result;
	}
	if (action == "diff" || action == "writeDifference") {
		if (!info[1].IsObject()) return ThrowTypeError(env, "Diff requires a snapshot and tables");
		auto request = info[1].As<Napi::Object>();
		if (!request.Get("before").IsBuffer() || !request.Get("tables").IsArray()) return ThrowTypeError(env, "Invalid diff request");
		if (db->tau_diff_attached || db->tau_session) return ThrowTypeError(env, "Diff requires an idle capture connection");
        if (action == "writeDifference" && !request.Get("write").IsFunction()) return ThrowTypeError(env, "Changeset output must be a function");
		auto before = request.Get("before").As<Napi::Buffer<char>>();
		if (!before.Length() || before.Length() > static_cast<size_t>(MAX_BUFFER_SIZE)) return ThrowRangeError(env, "Invalid diff snapshot size");
		auto tables = request.Get("tables").As<Napi::Array>();
		std::vector<std::string> names;
		for (uint32_t index=0; index<tables.Length(); ++index) {
			auto value=tables.Get(index);
			if (!value.IsString()) return ThrowTypeError(env,"Invalid diff table");
			auto name=value.As<Napi::String>().Utf8Value();
			if (name.empty() || name.find('\0')!=std::string::npos) return ThrowTypeError(env,"Invalid diff table name");
			names.push_back(name);
		}
		int status=sqlite3_exec(db->db_handle,"ATTACH ':memory:' AS replica_before",nullptr,nullptr,nullptr);
		if (status!=SQLITE_OK) return TauSync::Fail(env,db,status);
		db->tau_diff_image.assign(before.Data(),before.Data()+before.Length());
		db->tau_diff_attached=true;
		status=sqlite3_deserialize(db->db_handle,"replica_before",reinterpret_cast<unsigned char*>(db->tau_diff_image.data()),before.Length(),before.Length(),SQLITE_DESERIALIZE_READONLY);
		sqlite3_session* session=nullptr;
		if (status==SQLITE_OK) status=sqlite3session_create(db->db_handle,"main",&session);
		for (const auto& name:names) {
			if (status!=SQLITE_OK) break;
			status=sqlite3session_attach(session,name.c_str());
			if (status==SQLITE_OK) {
				char* message=nullptr;
				status=sqlite3session_diff(session,"replica_before",name.c_str(),&message);
				sqlite3_free(message);
			}
		}
		int length=0;
		void* bytes=nullptr;
		if (status==SQLITE_OK) {
			if (action == "writeDifference") {
				TauSync::Stream stream{request.Get("write").As<Napi::Function>()};
				db->busy = true;
				status = sqlite3session_changeset_strm(session, TauSync::Write, &stream);
				db->busy = false;
			} else status=sqlite3session_changeset(session,&length,&bytes);
		}
		if (session) sqlite3session_delete(session);
		int detached=sqlite3_exec(db->db_handle,"DETACH replica_before",nullptr,nullptr,nullptr);
		if (detached==SQLITE_OK) {
			db->tau_diff_attached=false;
			// SQLite no longer borrows this image. Do not retain its capacity on the connection.
			std::vector<char>().swap(db->tau_diff_image);
		}
		if (status==SQLITE_OK) status=detached;
		if (env.IsExceptionPending()) { sqlite3_free(bytes); return env.Undefined(); }
		if (status!=SQLITE_OK) {sqlite3_free(bytes); return TauSync::Fail(env,db,status);}
		if (action == "writeDifference") return env.Undefined();
		auto result=Napi::Buffer<char>::Copy(env,length?static_cast<char*>(bytes):"",length);
		sqlite3_free(bytes);
		return result;
	}
	const bool captured = action == "applyCaptured" || action == "applyInverseCaptured";
	if (action == "inspect" || action == "apply" || captured) {
		const bool streamed = captured && info[1].IsFunction();
		void* data = nullptr;
		int size = 0;
		if (!streamed) {
			if (!info[1].IsBuffer()) return ThrowTypeError(env, "Expected a changeset Buffer");
			auto bytes = info[1].As<Napi::Buffer<char>>();
			if (bytes.Length() > static_cast<size_t>(MAX_BUFFER_SIZE)) return ThrowRangeError(env, "Changeset exceeds SQLite input limit");
			data = bytes.Data();
			size = static_cast<int>(bytes.Length());
		}
		if (action == "inspect") {
			auto rows = Napi::Array::New(env);
			int status = TauSync::Inspect(env, data, size, rows);
			if (env.IsExceptionPending()) return env.Undefined();
			if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
			return rows;
		}
		if (sqlite3_get_autocommit(db->db_handle)) return ThrowTypeError(env, "Apply requires an outer transaction");
		int triggers = 1;
		if (captured) {
			int status = sqlite3_db_config(db->db_handle, SQLITE_DBCONFIG_ENABLE_TRIGGER, -1, &triggers);
			if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
			status = sqlite3_db_config(db->db_handle, SQLITE_DBCONFIG_ENABLE_TRIGGER, 0, nullptr);
			if (status != SQLITE_OK) return TauSync::Fail(env, db, status);
		}
		std::vector<TauSync::Conflict> conflicts;
		db->busy = true;
		int flags = SQLITE_CHANGESETAPPLY_FKNOACTION;
		if (action == "applyInverseCaptured") flags |= SQLITE_CHANGESETAPPLY_INVERT;
		int status;
		if (streamed) {
			TauSync::Stream stream{info[1].As<Napi::Function>()};
			status = sqlite3changeset_apply_v2_strm(db->db_handle, TauSync::Read, &stream, nullptr, TauSync::AbortConflict, &conflicts, nullptr, nullptr, flags);
		} else {
			status = sqlite3changeset_apply_v2(db->db_handle, size, data, nullptr, TauSync::AbortConflict, &conflicts, nullptr, nullptr, flags);
		}
		db->busy = false;
		if (captured) {
			int restored = sqlite3_db_config(db->db_handle, SQLITE_DBCONFIG_ENABLE_TRIGGER, triggers, nullptr);
			if (restored != SQLITE_OK) return TauSync::Fail(env, db, restored);
		}
		if (db->was_js_error) { db->ThrowDatabaseError(env); return env.Undefined(); }
		auto result = Napi::Object::New(env);
		auto problems = Napi::Array::New(env, conflicts.size());
		for (uint32_t index = 0; index < conflicts.size(); ++index) {
			auto conflict = Napi::Object::New(env);
			conflict.Set("type", Napi::Number::New(env, conflicts[index].type));
			conflict.Set("table", conflicts[index].table);
			problems.Set(index, conflict);
		}
		result.Set("status", Napi::Number::New(env, status));
		result.Set("conflicts", problems);
		return result;
	}
	if (action == "readStart") {
		if (db->tau_read_scope) return ThrowTypeError(env, "A synchronous read scope is already active");
		db->tau_scope_reads.clear();
		db->tau_read_scope = true;
		return env.Undefined();
	}
	if (action == "readEnd") {
		if (!db->tau_read_scope) return ThrowTypeError(env, "No read scope is active");
		db->tau_read_scope = false;
		auto tables = Napi::Array::New(env, db->tau_scope_reads.size());
		uint32_t index = 0;
		for (const auto& name : db->tau_scope_reads) tables.Set(index++, name);
		return tables;
	}
	return ThrowTypeError(env, "Unknown internal driver command");
}
