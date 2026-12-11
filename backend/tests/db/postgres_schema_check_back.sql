CREATE TABLE check_back (
	id VARCHAR NOT NULL,
	owner_id VARCHAR NOT NULL,
	agent_id BIGINT NOT NULL,
	thread_id BIGINT NOT NULL,
	note TEXT NOT NULL,
	due_at TIMESTAMP WITH TIME ZONE NOT NULL,
	status VARCHAR DEFAULT 'pending' NOT NULL,
	created_turn_id BIGINT,
	fired_turn_id BIGINT,
	detail TEXT,
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	PRIMARY KEY (id)
);

CREATE INDEX ix_check_back_status_due ON check_back (status, due_at);

CREATE INDEX ix_check_back_thread_status ON check_back (thread_id, status);
