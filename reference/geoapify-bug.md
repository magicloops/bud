**Your request matches Geoapify’s current documentation. Based on the results in your doc, this looks like a Geoapify query bug or undocumented behavior—not a missing distance-ranking parameter.** I would use your two-request workaround provisionally, with three changes: add `conditions=named`, cap each request at 20 results, and validate the exact category groups you intend to ship.

I reviewed the current REST reference and official examples. I couldn’t obtain a live API response through the public playground, so the behavioral diagnosis below relies on **your recorded measurements**, rather than an independent replay with your key.

## 1. Your category combination is supposed to work

There is stronger documentation supporting your interpretation than the restaurant-plus-café example.

Geoapify’s official marker tutorial makes **one request combining restaurants, cafés, supermarkets, pharmacies, hotels, and parks**. It reports a mixed response containing, among other results, 66 restaurants and 15 hotels. That directly contradicts any general rule that including `accommodation.hotel` should exclude ordinary businesses. [Geoapify](https://apidocs.geoapify.com/how-to/maps/marker-icon-set-place-categories/?utm_source=chatgpt.com)

Your spatial parameters also follow the documented nearest-place recipe:

| Your parameter | Documented purpose | Assessment |
|---|---|---|
| `categories=catering,tourism` | Search multiple categories using a comma-separated list | Correct format |
| `filter=circle:-122.41948,37.76503,100` | Restrict results to a circle, using longitude, latitude, radius in metres | Correct |
| `bias=proximity:-122.41948,37.76503` | Order matching results by distance from that point | Correct |
| `limit=40` | Cap the response size | Valid |

The official nearest-place guide specifically combines a circle filter, proximity bias, and even `limit=1` to retrieve the nearest qualifying place within a maximum radius. You are already using the documented distance-ordering mechanism. [Geoapify](https://apidocs.geoapify.com/docs/places/?utm_source=chatgpt.com)

I found no documented compatibility groups, category-precedence rule, or additional `sort=distance` parameter that explains your results.

## 2. Your strongest finding is result loss, not category ranking

These two observations are the decisive part of your report:

```text
catering          + the same 100 m circle → 7 results
catering,tourism  + the same 100 m circle → 0 results
```

Under the documented “match any requested category” behavior, adding `tourism` expands the eligible category set. It should not eliminate every catering match.

**Ordinary ranking cannot explain that transition.** Ranking may change which results fit into a limited response, but it cannot produce an empty response when eligible results exist and the limit is positive.

Your unbounded examples are consistent with category priority, but the bounded example shows that something more is happening. Possibilities include:

- Incorrect construction of the combined category query.
- Selection of one internal search path while another is omitted.
- Incorrect ordering of internal candidate selection and spatial filtering.
- A problem specific to the proximity-bias path.

Those are hypotheses. Your measurements do not distinguish them.

I would therefore change the interpretation in **“What it looks like”** to:

- **Established:** Adding certain categories causes otherwise matching places to disappear.
- **Unestablished:** Whether this is category priority, premature limiting, query routing, or another implementation issue.

This is also useful when evaluating Geoapify against Apple: **this particular failure is not evidence that Geoapify lacks the catering places.** Your single-category request proves those records are available.

### The remaining client-side check

Before treating this as a confirmed provider defect, ensure the zero is the length of the **raw HTTP response’s `features` array**, before Bud’s name filtering, category classification, caching, or merging.

Also, inspect the whole `properties.categories` array when counting categories. Geoapify explicitly warns that its first element is not necessarily the category you requested; a pharmacy can have a commercial category first. This could distort the category counts, although it would not explain a genuinely empty raw FeatureCollection. [Geoapify](https://apidocs.geoapify.com/how-to/maps/marker-icon-set-place-categories/?utm_source=chatgpt.com)

## 3. What I would implement in Bud

### A. Keep the two-query split as a temporary compatibility workaround

Use your currently working category list for the first request:

```text
catering,commercial,education,entertainment,healthcare,office,service,religion,public_transport,activity,leisure,childcare,rental,pet,sport.fitness
```

Use the proposed second list:

```text
tourism,accommodation,sport,airport
```

For **both** requests, use:

```text
filter=circle:-122.41948,37.76503,100
bias=proximity:-122.41948,37.76503
conditions=named
limit=20
```

Keep the same location, radius, language, and other conditions across the two requests.

There is one gap in the evidence: your note establishes that `tourism,accommodation` mix, but that does **not yet establish that `tourism,accommodation,sport,airport` all mix correctly together**. Validate that exact second request before shipping it.

I would keep these groups configurable and describe them in the code as a workaround for observed behavior. They are not a documented division of Geoapify’s category system.

### B. Add `conditions=named`

This is a useful API feature for your exact requirement. Geoapify documents `named` as a condition requiring the place’s name property to be defined. [Geoapify](https://apidocs.geoapify.com/docs/places/?utm_source=chatgpt.com)

Bud currently wants the nearest **named** result. Expressing that requirement in the request prevents unnamed objects from consuming the response limit before Bud discards them.

It does not establish that the category-mixing bug will disappear. Treat it as an independent improvement, and preserve your original reproduction without this additional condition when reporting the issue.

### C. Query both groups, then merge

The merge should:

1. Collect both successful responses.
2. Deduplicate by `properties.place_id`.
3. Sort by numeric `properties.distance`.
4. Apply Bud’s venue-selection logic.

Geoapify documents `properties.distance` as metres from the proximity-bias origin, which is why both queries must use the same origin. Its pagination example also uses `place_id` for deduplication. [Geoapify](https://apidocs.geoapify.com/how-to/place-discovery/nearest-place-by-category/?utm_source=chatgpt.com)

Two implementation details matter:

- **Run the second query even when the first returns results.** Making it an empty-result fallback would miss a hotel 15 metres away whenever the first query also finds a café 30 metres away.
- **Keep partial failure distinct from an empty search.** If one group fails, the remaining candidates are an incomplete result, rather than evidence that no closer venue exists.

Your inclusion of `sport.fitness` in the first group overlaps with `sport` in the second. That overlap is acceptable with deduplication; I would preserve the fitness coverage you have already observed working until the full second group is validated. The documented category hierarchy places fitness under sport. [Geoapify](https://apidocs.geoapify.com/docs/places/?utm_source=chatgpt.com)

### D. Start with 20 candidates per group

If Bud strictly chooses the nearest named result, **one result from each correctly functioning group is mathematically sufficient**: the nearest place in the union must be the nearest place from one of the groups.

Nevertheless, I would start with `limit=20`. It gives you candidates for evaluating ambiguity and debugging the Apple comparison, while remaining in the same published credit tier as `limit=1`. [Geoapify Location Platform](https://www.geoapify.com/pricing-details/?utm_source=chatgpt.com)

## 4. Your credit estimate needs a qualification

The note says:

> One more credit per lookup (about 3 per visit name).

That is a predictable budget if each Places request is capped at 20 and the visit flow also makes one reverse-geocoding request.

Geoapify charges one credit for a Places request’s initial block of up to 20 results, with additional blocks increasing the charge. Its worked examples use the number actually returned, including an example where `limit=500` returns 120 places and costs six credits. [Geoapify](https://www.geoapify.com/places-api/?utm_source=chatgpt.com)

| Lookup pattern | Places credits | Total with one additional reverse-geocoding request |
|---|---:|---:|
| One Places request, `limit=20` | 1 | 2 |
| Two Places requests, each `limit=20` | 2 | 3 |
| Two Places requests, each returning 40 places | 4 | 5 |

Reverse geocoding is separately priced at one credit. [Geoapify Location Platform](https://www.geoapify.com/pricing-details/?utm_source=chatgpt.com)

Thus, **two requests do not necessarily mean two Places credits when you retain `limit=40`**. The actual cost can be lower than the four-credit maximum if fewer places are returned, but capping each at 20 makes the intended budget explicit.

Also, a reverse-geocoding call is not inherently necessary just to obtain the venue name—the Places response supplies it. Whether Bud needs that additional call depends on what other address or fallback information the flow uses.

## 5. The most useful diagnostic checks

You have already done enough to demonstrate a serious discrepancy. I would add a small number of controls that can distinguish likely causes and validate the workaround.

| Check | What it resolves |
|---|---|
| Run `catering`, `tourism`, and `catering,tourism` separately with the identical 100 m circle and `limit=500` | Completes the bounded reproduction. Your table is missing the explicit **tourism-only, 100 m** result. |
| Repeat the mixed request **without `bias`** | Tests whether the failure depends on the proximity-ranking path. |
| Compare `catering.restaurant` and `accommodation.hotel` individually and together | Tests a pair of specific subcategories, reducing the role of broad parent-category expansion. |
| Send the equivalent request using structured **POST** | Tests whether the GET representation or parsing contributes to the issue. |
| Compare the **exact two proposed groups** against individual-category controls at a few locations | Establishes whether the production workaround preserves the categories you need. |

For any assertion that *all* individual results must remain in the mixed response, make sure the combined eligible count is below the limit. A response cap can legitimately remove some results from a larger union. It still cannot explain your seven-to-zero case.

### Structured POST is currently documented

The current API reference supports a JSON body at:

```text
POST https://api.geoapify.com/v2/places
```

Use `Content-Type: application/json`, authenticate with the documented `x-api-key` header or `apiKey` query parameter, and send this equivalent diagnostic body: [Geoapify](https://apidocs.geoapify.com/docs/places/?utm_source=chatgpt.com)

```json
{
  "categories": ["catering", "tourism"],
  "filter": {
    "type": "circle",
    "lon": -122.41948,
    "lat": 37.76503,
    "radius": 100
  },
  "bias": {
    "type": "proximity",
    "lon": -122.41948,
    "lat": 37.76503
  },
  "limit": 40
}
```

**POST is a diagnostic control, not a verified fix.** If it behaves differently, that gives Geoapify a useful clue and may offer a simpler workaround after further validation.

Likewise, if removing `bias` fixes the mixed query, do not immediately replace server ranking with a client sort of an arbitrary truncated response. Client sorting can select the true nearest place only if the response includes the relevant candidates.

For the report, capture the exact request with the key removed, timestamp, HTTP status, any returned request identifier, and a reduced response containing IDs, names, categories, and distances.

## 6. How I would revise the report

Your reproduction table is useful. I would make four edits.

**Change the title to emphasize the failure:**

**“Adding some categories removes otherwise matching places from a bounded Places search.”**

That describes the observable problem without committing to an internal explanation.

**Lead with the 100 m example.** The unbounded distance ranges are useful supporting evidence, but the seven-to-zero result makes the discrepancy much easier to assess.

**Label the category split as empirical.** In particular, `sport.fitness` working while `sport` does not is a reason to avoid generalizing that every descendant of a problematic parent must behave the same way.

**Change the support question.** Asking whether there is another distance-ranking parameter understates the problem. Ask Geoapify to:

- Confirm that mixed categories retain union semantics with a circle filter and proximity bias.
- Explain why adding `tourism` removes the existing in-radius catering matches.
- Confirm whether this is a known issue and whether the two-group split—or another request form—is a supported temporary workaround.

## One separate issue for Bud’s place selection

After fixing retrieval, I would revisit the rule **“nearest named result = likely visited place.”**

With such a broad category list, a named station entrance 10 metres away can beat a restaurant 25 metres away. That is a correct nearest-place result, but it is not enough evidence to conclude which venue the user visited. This matters when the result becomes durable agent memory or photo metadata.

Keeping a small candidate set lets Bud consider location accuracy, user-confirmed places, and ambiguity between nearby venues. Where the evidence is weak, the stored observation can remain “near ABC Taco Shop” or an unresolved location rather than asserting a visit.

**My recommended next step is to validate and ship the two-query workaround with `conditions=named` and `limit=20`, while reporting the bounded result-loss case to Geoapify.** Your current request does not appear to be the mistake; the main corrections are to the report’s causal claim, the workaround’s validation, and its credit estimate.
