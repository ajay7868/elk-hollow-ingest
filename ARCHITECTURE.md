# Scaling to 5M records per tenant

**Queue.** Pullers honour the source rate limit (3 req/s, `Retry-After`) and write raw pages to object storage, then publish record batches to a log (Kafka or SQS FIFO) partitioned by `tenant + blocking key` (last name, birth year), so candidates for one person reach one consumer.

**Backpressure.** Consumers pull at their own pace with bounded in-flight batches. Pullers pause when lag threatens the 15-minute freshness target. Autoscale on lag; cap per tenant so one backfill cannot starve others.

**Idempotent consumer.** Append source versions keyed by `(tenant, source, member_id, event_time, hash)` with `ON CONFLICT DO NOTHING`; re-merge only the affected block, not the tenant; commit the offset after the database commit. Redelivery is harmless.

**Retries.** Exponential backoff with jitter for transient errors; invalid records go straight to a dead-letter queue with a reason, replayable after a fix.

**Hot changes needed here.** Today each batch rebuilds the whole tenant under one lock: fine for 115 records, not for 5M. Priority would be precomputed and indexed rather than sorted in application memory.

**What Postgres gives up.** No native horizontal write scaling (tenant partitioning first, then sharding), no built-in fuzzy search, no replayable event stream, and weaker large-scan analytics than a warehouse. In return: transactions, simple tenant scoping and low cost.
