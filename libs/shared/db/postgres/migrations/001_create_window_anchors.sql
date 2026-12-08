CREATE TABLE window_anchors
(
    client_id   text        NOT NULL,
    slug        text        NOT NULL,
    subject     text        NOT NULL,
    anchor_date date        NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (client_id, slug, subject)
);
