-- Fencing token: a counter that goes up by one on EVERY claim of the job and never goes down
-- (attempts is reset by a DLQ replay, so it cannot serve). A worker remembers the value its claim
-- returned and every write it makes later is conditional on it still being current, so a worker
-- that stalled, lost its lease and woke up after another worker took the job writes nothing.
-- See _claim / _complete in app/worker.py and DECISIONS.md "Fencing tokens".
ALTER TABLE jobs ADD COLUMN fence bigint NOT NULL DEFAULT 0;
