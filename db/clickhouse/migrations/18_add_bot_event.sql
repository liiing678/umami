-- Bot event evidence table
-- Stores events excluded by bot detection at collection time.
-- Mirrors website_event structure plus detection metadata.
CREATE TABLE IF NOT EXISTS umami.bot_event
(
    website_id UUID,
    session_id UUID,
    visit_id UUID,
    event_id UUID,
    hostname LowCardinality(String),
    browser LowCardinality(String),
    os LowCardinality(String),
    device LowCardinality(String),
    screen LowCardinality(String),
    language LowCardinality(String),
    country LowCardinality(String),
    region LowCardinality(String),
    city String,
    url_path String,
    url_query String,
    referrer_domain String,
    page_title String,
    event_type UInt32,
    event_name String,
    distinct_id String,
    created_at DateTime('UTC'),
    -- Bot detection metadata for audit trail
    detection_reason String,
    matched_ip String,
    matched_browser String,
    matched_os String,
    user_agent String,
    client_ip String
)
ENGINE = MergeTree
    PARTITION BY toYYYYMM(created_at)
    ORDER BY (toStartOfHour(created_at), website_id, session_id, created_at)
    PRIMARY KEY (toStartOfHour(created_at), website_id, session_id)
    SETTINGS index_granularity = 8192
    COMMENT 'Events excluded by bot detection — preserved for audit and evidence.';
