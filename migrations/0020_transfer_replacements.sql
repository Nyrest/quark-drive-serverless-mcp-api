-- Independent retries can use different receipt keys. Only one may replace a job.
CREATE UNIQUE INDEX transfer_replacement ON transfers(principal,json_extract(details,'$.replaces'))
WHERE json_extract(details,'$.replaces') IS NOT NULL;
