CREATE DATABASE IF NOT EXISTS linkedin_integration
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE linkedin_integration;

CREATE TABLE IF NOT EXISTS linkedin_leads (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    event_id VARCHAR(512) NOT NULL,
    linkedin_lead_id VARCHAR(255) NOT NULL,
    lead_gen_form VARCHAR(255) NOT NULL,
    lead_type VARCHAR(40) NOT NULL,
    lead_action ENUM('CREATED', 'DELETED') NOT NULL,
    status ENUM('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED', 'IGNORED')
        NOT NULL DEFAULT 'PENDING',
    retry_count INT UNSIGNED NOT NULL DEFAULT 0,
    next_retry_at DATETIME NULL,
    locked_until DATETIME NULL,
    lease_token CHAR(36) NULL,
    meritto_request_started_at DATETIME NULL,
    last_error VARCHAR(1000) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_linkedin_leads_event_id (event_id),
    KEY idx_linkedin_leads_eligible (status, next_retry_at, locked_until),
    KEY idx_linkedin_leads_lease (status, locked_until)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash CHAR(64) NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (state_hash),
    KEY idx_oauth_states_expiry (expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS linkedin_oauth_tokens (
    id TINYINT UNSIGNED NOT NULL,
    encrypted_access_token TEXT NOT NULL,
    access_token_expires_at DATETIME NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    CONSTRAINT chk_linkedin_oauth_tokens_singleton CHECK (id = 1)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS worker_heartbeat (
    worker_id VARCHAR(100) NOT NULL,
    heartbeat_at DATETIME NOT NULL,
    PRIMARY KEY (worker_id),
    KEY idx_worker_heartbeat_at (heartbeat_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS integration_metrics (
    metric_key VARCHAR(100) NOT NULL,
    metric_value DATETIME NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (metric_key)
) ENGINE=InnoDB;
