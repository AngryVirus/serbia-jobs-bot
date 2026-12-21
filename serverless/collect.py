"""All configured Serbian job sources -> cloud database -> immediate matching alerts."""
import json
import sys
import time
import uuid
from cloud import invoke
from enrich_jobs import enrich_job
from sources import SOURCES, collect_all
from source_policy import source_enabled
from vacancy_availability import inspect_batch


MAX_BATCH_BYTES = 90 * 1024


class BudgetReached(RuntimeError):
    """The time budget ended this run. Work already saved is kept; this is not a failure."""


def upload_batches(jobs):
    """Keep full public descriptions without exceeding a bounded RPC payload."""
    batch, size = [], 2
    for job in jobs:
        encoded = len(json.dumps(job, ensure_ascii=False, separators=(',', ':')).encode('utf-8')) + 1
        if encoded + 2 > MAX_BATCH_BYTES:
            raise RuntimeError('Vacancy exceeds the safe collection batch size')
        if batch and (len(batch) >= 25 or size + encoded > MAX_BATCH_BYTES):
            yield batch
            batch, size = [], 2
        batch.append(job)
        size += encoded
    if batch:
        yield batch


def notify(deadline):
    sent, uncertain = 0, 0
    while time.monotonic() < deadline:
        # The database owns the cursor, so another cycle resumes after the last
        # processed subscriber rather than starting again at the smallest ID.
        result = invoke('notify_batch', limit=10)
        sent += result.get('sent', 0)
        uncertain += result.get('uncertain', 0)
        if result.get('retry_after') or result.get('busy') or result.get('done'):
            # An explicit 429 retains the retryable delivery in cloud. Never
            # wait out a cooldown inside this collection's limited budget.
            break
        # At most ten sends per batch; pacing stays outside the cloud isolate.
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(1.1, remaining))
    return sent, uncertain

def recheck(owner,deadline):
    totals={'checked':0,'closed':0,'verified':0}
    # Durable numeric cursor, four bounded pages, no dependency on listing links.
    for _ in range(4):
        if time.monotonic()>=deadline:break
        batch=invoke('availability_due',owner=owner)
        if not isinstance(batch.get('candidates'),list):return totals
        results=inspect_batch(batch['candidates'],deadline=deadline)
        saved=invoke('availability_apply',owner=owner,probe=str(uuid.uuid4()),after=batch['after'],cursor=batch['cursor'],started_at=batch['started_at'],results=results)
        totals['checked']+=len(results)
        for field in ['closed','verified']:totals[field]+=saved.get(field,0)
        if not batch['cursor']:break
    return totals


def main():
    status = invoke('init')
    if not status['active']:
        print('Cloud collection skipped: migration has not been activated')
        return
    owner = str(uuid.uuid4())
    invoke('collection_begin', owner=owner)
    failed = True
    totals = {'added': 0, 'sent': 0, 'uncertain': 0, 'sources': 0, 'healthy_sources': 0,
              'discovered': 0, 'inspected': 0, 'parsed_count': 0,
              'skipped_known': 0, 'rejected': 0, 'truncated_sources': 0}
    deadline = time.monotonic() + 1200
    try:
        try:
            availability=recheck(owner,min(deadline,time.monotonic()+180))
        except (ValueError,RuntimeError,OSError):
            # A deferred maintenance probe must not prevent discovery. The next
            # fenced source request still stops a run whose lease was lost.
            availability={'checked':0,'closed':0,'verified':0,'deferred':1}
            print('Saved vacancy recheck deferred; collection continues without resetting its cursor.',flush=True)
        totals.update({'availability_'+key:value for key,value in availability.items()})
        print('Saved vacancy recheck:',json.dumps(availability,sort_keys=True),flush=True)
        # State belongs to the shared database, not an ephemeral Actions checkout.
        # Read one bounded source at a time; never export users or credentials.
        crawl_states = {}
        for source in SOURCES:
            if source_enabled(source):
                if time.monotonic() >= deadline:
                    raise BudgetReached('Collection budget reached while loading source positions')
                crawl_states[source] = invoke('collection_state', owner=owner, source=source).get('state', {})
        sent, uncertain = notify(min(deadline, time.monotonic()+30))
        totals['sent'] += sent; totals['uncertain'] += uncertain
        def on_source(source, jobs, status):
            if time.monotonic() > deadline:
                raise BudgetReached('Collection budget reached; saved results retained for next cycle')
            enriched = [enrich_job(job) for job in jobs]
            batches = list(upload_batches(enriched))
            added = 0
            for batch in batches:
                if time.monotonic() >= deadline:
                    raise BudgetReached('Collection budget reached; source position retained for retry')
                written = invoke('collect', source=source, jobs=batch, owner=owner)['added']
                added += written
                totals['added'] += written
            # A separate final commit keeps a large checkpoint from sharing the
            # RPC's byte budget with long descriptions. Earlier upload failure
            # leaves the old source position intact for a safe retry.
            if time.monotonic() >= deadline:
                raise BudgetReached('Collection budget reached; source position retained for retry')
            invoke('collect', source=source, jobs=[], status=status, owner=owner)
            totals['sources'] += 1
            if (status.get('state') in ('ok', 'empty') and status.get('healthy') is not False
                    or status.get('state') == 'partial' and status.get('healthy') is True):
                totals['healthy_sources'] += 1
            metrics = {key: status.get(key, 0) for key in ('discovered', 'inspected', 'parsed_count', 'skipped_known')}
            for key, value in metrics.items():
                if type(value) is int and value >= 0:
                    totals[key] += value
            rejected = status.get('rejected', {})
            totals['rejected'] += sum(value for value in rejected.values() if type(value) is int and value >= 0) if isinstance(rejected, dict) else 0
            totals['truncated_sources'] += int(status.get('truncated') is True)
            metrics.update({'truncated': status.get('truncated') is True, 'backlog': status.get('backlog', 0)})
            print('Source', source, status.get('state'), 'found', len(jobs), 'new', added,
                  'coverage', json.dumps(metrics, separators=(',', ':')), flush=True)
            if added:
                sent, uncertain = notify(min(deadline,time.monotonic()+30))
                totals['sent'] += sent; totals['uncertain'] += uncertain
        # Expiry corrections reach cloud too. Cloud only updates already-known
        # expired URLs, so this cannot import an archive of old vacancies.
        collect_all(on_source=on_source, include_expired=True, crawl_states=crawl_states,
                    detail_limit=24, page_limit=4)
        sent, uncertain = notify(deadline)
        totals['sent'] += sent; totals['uncertain'] += uncertain
        failed = False
    except BudgetReached as stop:
        # Sources saved before the stop stay saved; the next cycle resumes from them.
        # Only a real error should mark the run as failed.
        totals['budget_stopped'] = True
        failed = False
        print(stop, flush=True)
    finally:
        completed = invoke('collection_end',owner=owner,failed=failed,totals=totals)
        if completed.get('released') is not True:
            raise RuntimeError('Collection completion not confirmed; inspect state before retrying')
    print('Collection stopped at the time budget; saved work is kept:' if totals.get('budget_stopped') else 'Collection complete:', json.dumps(totals))
    if not failed and totals['healthy_sources'] > 0:
        # The success heartbeat is committed first. Reuse the watchdog's durable
        # transition claims so recovery is prompt without duplicate notices.
        try:
            invoke('health_tick')
        except (ValueError, RuntimeError, OSError):
            # A separate health request cannot undo the confirmed collection.
            # Private gateway errors stay out of logs; the watchdog can retry.
            print('Collection saved; immediate health check unavailable. Independent watchdog will retry.',
                  file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, OSError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
