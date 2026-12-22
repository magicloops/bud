# Built-in skills

`index.ts` discovers and parses each directory's `SKILL.md` with the
[Bud content parser](../../bud-content/bud-content.spec.md) at startup.
The [agent](../agent.spec.md) lists descriptions and loads instructions
on demand. A Bud's own skill with the same name takes precedence.
Descriptions stay at the thread revision until compaction. Explicit
loads use the latest publication. Instructions are available offline.
Only a ready pinned root in the selected terminal can supply scripts.
The base prompt also carries the port check, private browser, consent,
publication and uncertain outcome rules needed before the first action.

- [Automations](automations/automations.spec.md) covers schedules, event rules, history and owner review.
- [Browser](browser/browser.spec.md) covers scripted browsing and user handoff.
- [Content](content/content.spec.md) covers BUD.md, skill authoring, local tests and publication recovery.
- [Contacts](contacts/contacts.spec.md) covers approved terminal reads and local filtering.
- [Delegation](delegation/delegation.spec.md) covers Bud inventory, starting and messaging threads, result delivery and stopping work.
- [Frontend](frontend/frontend.spec.md) guides interface implementation.
- [Health](health/health.spec.md) covers stored workouts, nights of sleep, coverage and local comparison. The example runs with Python 3.9+ and zoneinfo.
- [Location](location/location.spec.md) covers phone observations, visits and contact context.
- [Places](places/places.spec.md) covers saved places, external lookups and authorized saves.
- [Web view](web-view/web-view.spec.md) covers direct local previews.

- [App data](app-data/app-data.spec.md) covers standing installation access, explicit CLI identity and permission reviews.

- [Research](research/research.spec.md) covers public sources, saved pages and citations.
