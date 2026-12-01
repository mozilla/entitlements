CREATE MATERIALIZED VIEW IF NOT EXISTS events_by_ingest_mv TO events_by_ingest AS
SELECT ingested_at, client_id, event_id_hash
FROM events;
