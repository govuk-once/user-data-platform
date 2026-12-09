# Caching IDX exchange results for the data routes

With `enableIdx` on, `getData`, `postData`, `patchData` and `deleteData` resolve
the caller's identifier to a udpId through IDX before touching the data table:

1. `GET /exchange/{service}/{serviceId}/udp` (SigV4, cross-account, over the
   execute-api VPC endpoint)
2. Decrypt the returned `urn:{sectorRef}:{token}` (AES-SIV, in-process; the URN
   secret is cached by Powertools for 5 minutes)

Step 1 adds a network hop to every request. This note compares two ways to avoid
repeating it, and says what to measure before turning either on in production.

## What is cached, and why staleness matters

The cache maps `{service}#{serviceId}` to a udpId. A cached entry is wrong once
IDX changes that mapping:

- **Unlink** (a service's identifier is unlinked from the user). A stale entry
  lets the caller go on reading and writing that user's data until it expires.
  This is the case that matters.
- **Relink to a different user.** Same risk: the old user's data is served.
- **URN key rotation.** Not a staleness risk: the cache holds the decrypted
  udpId, which does not change when the key does.

Not-found results are never cached, so a newly linked user works at once.

## Option A: in-memory cache in each Lambda container (implemented, off by default)

`createIdxIdentityResolver` in `libs/data-access/services/idxIdentity.ts` keeps
a `Map` per container, bounded at 1,000 entries (oldest dropped first), with a
fixed TTL. It is enabled by setting `IDX_EXCHANGE_CACHE_TTL_SECONDS` on the
Lambda. Unset or `0` means no cache.

|                  |                                                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Latency on a hit | ~0 (no I/O)                                                                                                                 |
| Hit rate         | Low to moderate: each warm container has its own cache, so traffic spread over N containers needs N misses per user per TTL |
| Memory           | ~1,000 short strings: well under 1 MB                                                                                       |
| Cost             | None                                                                                                                        |
| Invalidation     | None possible across containers; staleness is bounded only by the TTL                                                       |
| Failure modes    | None new; a cold container is just a miss                                                                                   |

## Option B: shared cache in DynamoDB with TTL (not implemented)

A table keyed by `{service}#{serviceId}` holding the udpId and an `expiresAt`
attribute, with DynamoDB TTL enabled for clean-up.

|                  |                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Latency on a hit | One `GetItem` in-region via the existing VPC endpoint: typically single-digit ms, similar to a fast IDX call                      |
| Hit rate         | High: shared by every container                                                                                                   |
| Cost             | A read on every request and a write on every miss, plus a new table, KMS key use and IAM                                          |
| Invalidation     | Possible: an unlink route can delete the entry. But IDX unlinks made by other consumers would not, so a TTL bound is still needed |
| Failure modes    | A new dependency on the hot path; needs its own fallback to IDX when DynamoDB errors                                              |
| Correctness      | DynamoDB TTL deletes lazily (often hours late), so reads must check `expiresAt` themselves                                        |

## Recommendation

1. **Measure first, with no cache.** In dev and staging with the flag on,
   take p50, p95 and p99 of `durationMs` on the `Resolved identity via IDX`
   log line (CloudWatch Logs Insights), plus the IDX error and retry rate
   (`Retrying after transient failure` warnings, 5xx responses).
2. **If p95 latency is acceptable, stay uncached.** That is the only option
   with no staleness after an unlink.
3. **If not, turn on Option A with a short TTL (30–60 s)** and measure the hit
   rate from the `cacheHit` field on `Resolved identity via IDX`. A short TTL
   keeps the window after an unlink small, and needs no new infrastructure.
4. **Consider Option B only if** the Option A hit rate is low because traffic
   is spread over many containers, and a shared read is measurably faster than
   IDX. If built, it must check `expiresAt` itself, fall back to IDX on any
   error, and be invalidated by UDP's own unlink and delete routes.

Before enabling any cache in production, agree the acceptable staleness
window after an unlink with the IDX and security owners.
