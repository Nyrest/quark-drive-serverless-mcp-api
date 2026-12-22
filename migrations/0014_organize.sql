CREATE TABLE organize_tasks (
 id TEXT PRIMARY KEY,
 principal TEXT NOT NULL,
 account_key TEXT NOT NULL,
 revision INTEGER NOT NULL,
 state TEXT NOT NULL,
 digest TEXT,
 record TEXT NOT NULL
);
CREATE TABLE album_jobs (
 id TEXT PRIMARY KEY,
 principal TEXT NOT NULL,
 account_key TEXT NOT NULL,
 revision INTEGER NOT NULL,
 record TEXT NOT NULL
);
CREATE TABLE organize_journal (
 task TEXT NOT NULL REFERENCES organize_tasks(id),
 seq INTEGER NOT NULL,
 part INTEGER NOT NULL,
 cipher TEXT NOT NULL,
 PRIMARY KEY(task,seq,part)
);
