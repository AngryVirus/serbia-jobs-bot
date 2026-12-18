"""Send one reviewed system notice to every reachable user once, then print delivery counts."""
import json
import sys
import time
import uuid
from cloud import invoke

NOTICE_ID = 'maintenance-2026-12-18'


def main():
    owner = str(uuid.uuid4())
    deadline = time.monotonic() + 1500
    totals = {}
    while time.monotonic() < deadline:
        result = invoke('system_notice_batch', id=NOTICE_ID, owner=owner)
        for name in ('sent', 'skipped', 'already', 'forbidden', 'failed', 'uncertain'):
            totals[name] = totals.get(name, 0) + int(result.get(name, 0))
        if result.get('retry_after'):
            time.sleep(min(300, max(1, int(result['retry_after']))))
            continue
        if result.get('done'):
            break
    else:
        print('System notice budget reached; rerun to continue without repeats', file=sys.stderr)
    print('This run:', json.dumps(totals, sort_keys=True), flush=True)
    print('Delivery statistics:', json.dumps(invoke('system_notice_stats', id=NOTICE_ID), ensure_ascii=False, sort_keys=True), flush=True)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, OSError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
