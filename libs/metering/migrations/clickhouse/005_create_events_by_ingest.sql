CREATE TABLE IF NOT EXISTS events_by_ingest
(
    ingested_at   DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
    client_id     LowCardinality(String),
    event_id_hash UInt64
)
ENGINE = MergeTree
PARTITION BY toDate(ingested_at)
ORDER BY ingested_at
TTL toDateTime(ingested_at) + INTERVAL 3 DAY
SETTINGS ttl_only_drop_parts = 1;
