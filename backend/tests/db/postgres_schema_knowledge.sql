CREATE TABLE knowledge_entry (
	id BIGINT GENERATED ALWAYS AS IDENTITY,
	owner_id VARCHAR NOT NULL,
	title VARCHAR NOT NULL,
	body TEXT NOT NULL,
	all_agents BOOLEAN DEFAULT true NOT NULL,
	agent_ids JSON NOT NULL,
	created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	PRIMARY KEY (id)
);

CREATE INDEX ix_knowledge_entry_owner ON knowledge_entry (owner_id);
