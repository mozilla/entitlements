INSERT INTO events_by_ingest
SELECT ingested_at, client_id, event_id_hash
FROM events
WHERE ingested_at >= now64(3) - INTERVAL 3 DAY
  AND ingested_at <
  (
      SELECT min(applied_at)
      FROM schema_migrations
      WHERE name = '006_create_events_by_ingest_mv.sql'
  );
