# Geoapify Places API: mixing some categories drops the others

Temporary notes (2026-11-05), for deciding the fix in Bud and for reporting to Geoapify. Measured
against `GET https://api.geoapify.com/v2/places` with our free-plan key, near the 16th St Mission
BART station in San Francisco (37.76503, -122.41948).

## Summary

A Places request with several categories is documented as returning places in any of them (the
docs' example is `categories=catering.restaurant,catering.cafe`). That holds for most categories,
but when the list includes `tourism`, `accommodation`, `sport` or `airport` (or one of their
subcategories, such as `accommodation.hotel` or `tourism.attraction`), the response contains only
places from those categories, even with `bias=proximity` and nearer places in the others. With a
`filter=circle` that the first categories have no places inside, the response is empty. The
response is a normal `200` FeatureCollection with no warning.

## Reproduction

Each request: `bias=proximity:-122.41948,37.76503`, `limit=40`, and `filter=circle:-122.41948,37.76503,100`
where noted. Counts are results whose categories fall under each requested category.

| `categories` | Circle | Results |
|---|---|---|
| `catering` | none | 40, 28–233 m: catering 40 |
| `tourism` | none | 40, 219–253 m: tourism 40 |
| `catering,commercial,office` | none | 40, 17–156 m: commercial 23, catering 12, office 5 (mixed, as expected) |
| `catering,tourism` | none | 40, 219–253 m: **tourism 40, no catering** |
| `tourism,catering` | none | same: **tourism only** (the order in the list doesn't matter) |
| `catering,accommodation.hotel` | none | 40, 66–1,828 m: **hotels only**, out to 1.8 km |
| `catering` | 100 m | 7, 28–90 m: catering 7 |
| `catering,tourism` | 100 m | **0** |
| `catering,tourism` (limit 500) | 100 m | **0** |

Example request (key removed):

```
https://api.geoapify.com/v2/places?categories=catering,tourism&filter=circle:-122.41948,37.76503,100&bias=proximity:-122.41948,37.76503&limit=40&apiKey=…
```

Expected: the 7 catering places within 100 m (plus any tourism ones). Actual: an empty
FeatureCollection.

## What it looks like

Results seem ranked by category before distance: `tourism`, `accommodation`, `sport` and `airport`
come first, and `limit` fills with them before other categories appear. The empty result with a
circle and `limit=500` suggests the limit is taken before the circle is applied, or that only the
first category group is searched at all.

Categories that mix correctly with each other (in our tests): `catering`, `commercial`, `education`,
`entertainment`, `healthcare`, `office`, `service`, `religion`, `public_transport`, `activity`,
`leisure`, `childcare`, `rental`, `pet` and `sport.fitness`. The four above also mix among
themselves (`tourism,accommodation` returned both).

## Effect on Bud

Bud names a visit's likely place with one Places request around the visit (100 m circle, nearest
named result). With the broad category list it found nothing for any visit; with the four left out
it works, but hotels, attractions, sports centres and airports can't be a visit's likely place.

## Options

1. **Two requests, merged by distance** (proposed): the categories that mix correctly, then
   `tourism,accommodation,sport,airport`. One more credit per lookup (about 3 per visit name).
2. **Leave the four out** (current): one request; no hotels, attractions, sports centres or airports.
3. **Wait for Geoapify:** report it with this table; adopt one request again if they fix it.

## For Geoapify

Question to send: is this the intended ranking for multiple categories, and is there a parameter
that ranks a mixed list by distance (with `bias=proximity`) instead of by category?
