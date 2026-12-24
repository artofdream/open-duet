CREATE TABLE meeting (
	id VARCHAR(36) NOT NULL,
	owner_id VARCHAR NOT NULL,
	agent_id BIGINT NOT NULL,
	thread_id BIGINT NOT NULL,
	provider VARCHAR(16) DEFAULT 'meet' NOT NULL,
	title VARCHAR(160) NOT NULL,
	url VARCHAR(2048) NOT NULL,
	disclosure VARCHAR(500) NOT NULL,
	state VARCHAR(16) DEFAULT 'queued' NOT NULL,
	join_at TIMESTAMP WITH TIME ZONE,
	reply_name VARCHAR(80),
	transcript_path VARCHAR(2048),
	events JSON NOT NULL,
	recap JSON,
	failure VARCHAR(500),
	recap_status VARCHAR(16),
	recap_turn_id BIGINT,
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	live_at TIMESTAMP WITH TIME ZONE,
	notice_posted_at TIMESTAMP WITH TIME ZONE,
	ended_at TIMESTAMP WITH TIME ZONE,
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	PRIMARY KEY (id)
);

CREATE INDEX ix_meeting_owner_state ON meeting (owner_id, state);

CREATE INDEX ix_meeting_owner_state_join_at ON meeting (owner_id, state, join_at);

CREATE INDEX ix_meeting_owner_thread_created ON meeting (owner_id, thread_id, created_at);

CREATE UNIQUE INDEX uq_meeting_one_active_per_agent ON meeting (owner_id, agent_id) WHERE state IN ('queued', 'joining', 'authenticating', 'waiting', 'live');
