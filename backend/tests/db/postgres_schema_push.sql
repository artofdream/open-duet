CREATE TABLE push_device (
	id BIGINT GENERATED ALWAYS AS IDENTITY,
	session_id BIGINT NOT NULL,
	token VARCHAR NOT NULL,
	registered_at TIMESTAMP WITH TIME ZONE NOT NULL,
	checked_at TIMESTAMP WITH TIME ZONE NOT NULL,
	sent JSON,
	PRIMARY KEY (id)
);

CREATE UNIQUE INDEX uq_push_device_session_id ON push_device (session_id);
