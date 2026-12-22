CREATE TABLE app_feedback_attachments_new (
  id TEXT PRIMARY KEY,
  feedback_id TEXT NOT NULL REFERENCES app_feedback(id) ON DELETE CASCADE,
  reply_id TEXT REFERENCES app_feedback_replies(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('image','log','perf','crash')),
  object_key TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  position INTEGER NOT NULL,
  crash_json TEXT,
  CHECK ((kind='crash') = (crash_json IS NOT NULL))
);
INSERT INTO app_feedback_attachments_new(id,feedback_id,reply_id,kind,object_key,mime,size,position)
  SELECT id,feedback_id,reply_id,kind,object_key,mime,size,position FROM app_feedback_attachments;
DROP TABLE app_feedback_attachments;
ALTER TABLE app_feedback_attachments_new RENAME TO app_feedback_attachments;
CREATE INDEX app_feedback_attachments_feedback ON app_feedback_attachments(feedback_id,position);
CREATE INDEX app_feedback_attachments_reply ON app_feedback_attachments(reply_id,position);
