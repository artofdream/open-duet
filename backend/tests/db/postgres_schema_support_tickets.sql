CREATE TABLE support_ticket (
	id BIGINT GENERATED ALWAYS AS IDENTITY,
	owner_id VARCHAR NOT NULL,
	agent_id BIGINT NOT NULL,
	account_id VARCHAR NOT NULL,
	thread_id VARCHAR NOT NULL,
	subject VARCHAR,
	customer VARCHAR,
	status VARCHAR DEFAULT 'open' NOT NULL,
	summary TEXT,
	summary_by VARCHAR,
	last_message_at TIMESTAMP WITH TIME ZONE,
	last_customer_at TIMESTAMP WITH TIME ZONE,
	status_changed_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	resolved_at TIMESTAMP WITH TIME ZONE,
	reopened_count INTEGER DEFAULT '0' NOT NULL,
	chat_thread_id BIGINT,
	priority VARCHAR,
	priority_reason VARCHAR,
	priority_at TIMESTAMP WITH TIME ZONE,
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT fk_support_ticket_agent_id FOREIGN KEY(agent_id) REFERENCES agent (id) ON DELETE CASCADE
);

CREATE INDEX ix_support_ticket_agent_status ON support_ticket (agent_id, status, last_message_at);

CREATE UNIQUE INDEX uq_support_ticket_thread ON support_ticket (agent_id, account_id, thread_id);
