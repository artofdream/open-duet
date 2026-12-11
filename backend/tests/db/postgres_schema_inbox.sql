CREATE TABLE inbox_seen_ask (
	id BIGINT GENERATED ALWAYS AS IDENTITY,
	owner_id VARCHAR NOT NULL,
	ask_key VARCHAR NOT NULL,
	seen_at TIMESTAMP WITH TIME ZONE,
	unread_override BOOLEAN DEFAULT false NOT NULL,
	updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_inbox_seen_ask_owner_key UNIQUE (owner_id, ask_key)
);
