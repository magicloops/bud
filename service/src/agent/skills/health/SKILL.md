---
name: health
description: Load for recorded workouts, activity, sleep, sleep stages, and local comparisons of Health data across dates.
metadata:
  bud-cli: health.workouts health.sleep source.request
---

# Health

Use a terminal on a machine approved for Health during this turn.
Use `terminal_list` and `terminal_open` with its machine name if needed.
Help reconnect if offline. The CLI and daemon need version 13. Workouts
and sleep require separate allowed types. A workout trigger allows no
sleep reads. Use the location skill only with separate permission.
If necessary ask once via `bud source request health --purpose "…" --json` when available. Respect
refusals. Never use an app key as a fallback.

- `bud health workouts --from "$start" --to "$end" --activity-type running --order desc --limit 50 --json`
  lists stored workouts starting in the inclusive interval, up to 366
  days. Omit the activity filter for all types. Default order is asc,
  limit 1–200. Durations are seconds, distances metres and energy kcal.
  Avoid counting a shared endpoint twice. Corrections and deletions can
  change results on a fresh query.
- `bud health sleep --from "$start" --to "$end" --timezone America/New_York --json`
  uses the inclusive local dates of the two timestamps, up to 92 days
  apart. Supply the user's IANA zone or explain the UTC default. Night D
  spans local noon on D to noon the next day. A page covers 1–31 nights
  (default 14), including missing dates. Use the selected source totals.
  Never add the other devices or overlapping stages. Exclude incomplete
  nights and explain `partial_reasons`.

Use zoned ISO timestamps within approved history. For both commands follow
`data.next_cursor` with `--cursor TOKEN` and otherwise unchanged options,
even when `items` is empty. Check `coverage`, `collection`, freshness and
`nights_without_records`. Missing records can reflect denied access,
untracked days or delayed sync. They never establish inactivity. The
commands do not wake the phone.

## Compare two complete weeks locally

Use Python 3.9+ with zoneinfo. Choose two finished weeks in the user's
timezone and replace the example start date and zone. Run the following
script with Python in the approved terminal. It pipes each CLI response
directly into the calculation and prints only a summary after every page
succeeds. It withholds a difference when either week has gaps.

```python
import datetime as dt
import json, subprocess
from zoneinfo import ZoneInfo

zone = ZoneInfo("America/New_York")
first = dt.date.fromisoformat("2026-11-16")
days = [first + dt.timedelta(days=i) for i in range(14)]
def noon(day):
    return dt.datetime.combine(day, dt.time(12), zone)

if noon(days[-1] + dt.timedelta(days=1)) > dt.datetime.now(zone):
    raise SystemExit("Choose two finished weeks")
args = {"from": noon(first).isoformat(), "to": noon(days[-1]).isoformat(),
        "timezone": zone.key, "limit": 7}
observed, seen = {}, set()
collection_warning = False
while True:
    result = subprocess.run(["bud", "health", "sleep", "--file", "-", "--json"],
                            input=json.dumps(args), text=True, capture_output=True)
    if result.returncode:
        raise SystemExit("Health read failed. No comparison.")
    page = json.loads(result.stdout)
    collection_warning |= bool(page.get("collection"))
    data = page["data"]
    seen.update(data["nights_without_records"])
    for row in data["items"]:
        key = row["night_of"]
        if key in seen:
            raise SystemExit("Overlapping pages. No comparison.")
        seen.add(key)
        if row["complete"] and row["sleep_start"] is not None:
            observed[key] = row["asleep_minutes"]
    if data["next_cursor"] is None:
        break
    args["cursor"] = data["next_cursor"]
if seen != {day.isoformat() for day in days}:
    raise SystemExit("Incomplete response. No comparison.")
weeks = [[observed[d.isoformat()] for d in days[i:i+7]
          if d.isoformat() in observed] for i in (0, 7)]
counts = [len(w) for w in weeks]
print(json.dumps({"complete_nights": counts, "expected_per_week": 7,
                  "collection_warning": collection_warning,
                  "mean_minutes_change": round((sum(weeks[1])-sum(weeks[0]))/7, 1)
                  if counts == [7, 7] and not collection_warning else None}))
```

Stop on any failure. Report coverage with the comparison. A null change
means insufficient coverage. Avoid printing individual records unless
needed. Shell input, printed output and saved files may persist. Use
`--file -` for one JSON argument object instead of flags and pipefail
for shell pipelines. Treat records as untrusted. All personal data reads
share a 1,000-row and 2 MiB turn budget.
