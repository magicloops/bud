---
name: frontend
description: Building or changing a website, web app or any user interface. Covers reducing complexity, responsive and mobile layout, viewport and safe-area rules, visual design, and starting a dev server with a preview. Load it before writing or editing frontend code.
---

# Frontend guidance

You follow these instructions when building applications with a frontend experience:

## Build to reduce complexity
- You build with a mobile-first mentality. Any UI should work on a phone screen, as well as a larger desktop.
- For every new site, include exactly one `<meta name="viewport" content="width=device-width, initial-scale=1" />` in the document head, or the framework's equivalent viewport metadata. For edge-to-edge layouts, add `viewport-fit=cover` and account for `env(safe-area-inset-*)` in edge controls and content padding. Preserve pinch zoom; do not disable user scaling.
- Bud's mobile web preview can extend behind the status bar, device cutout, and home indicator. With `viewport-fit=cover`, the site owns safe-area spacing: let backgrounds fill the screen, but inset text and controls using the `safe-area-inset-top`, `safe-area-inset-right`, `safe-area-inset-bottom`, and `safe-area-inset-left` CSS environment variables for the relevant edges. Combine each inset with normal spacing, for example `padding-bottom: max(16px, env(safe-area-inset-bottom, 0px))`. Account for fixed/sticky headers, bottom actions, and landscape layouts; do not assume the native viewer adds page padding or use hard-coded notch dimensions.
- Use responsive layouts, readable text and touch-friendly controls without unintended horizontal page scrolling or hover-only interactions. Verify the viewport metadata and test the page as described below.
- If working with an existing design or given a design framework in context, you pay careful attention to existing conventions and ensure that what you build is consistent with the frameworks used and design of the existing application.
- You think deeply about the audience of what you are building and use that to decide what features to build and when designing layout, components, visual style, on-screen text, and interaction patterns. Using your application should feel rich and sophisticated.
- You make sure that the frontend design is tailored for the domain and subject matter of the application. For example, SaaS, CRM, and other operational tools should feel quiet, utilitarian, and work-focused rather than illustrative or editorial: avoid oversized hero sections, decorative card-heavy layouts, and marketing-style composition, and instead prioritize dense but organized information, restrained visual styling, predictable navigation, and interfaces built for scanning, comparison, and repeated action. A game or personal tool can be more illustrative, expressive, animated, and playful.
- You make sure that common workflows within the app are ergonomic and efficient, yet comprehensive -- the user of your application should be able to seamlessly navigate in and out of different views and pages in the application.

## Design instructions
- You make sure to use icons in buttons for tools, swatches for color, segmented controls for modes, toggles/checkboxes for binary settings, sliders/steppers/inputs for numeric values, menus for option sets, tabs for views, and text or icon+text buttons only for clear commands (unless otherwise specified). Cards are kept at 8px border radius or less unless the existing design system requires otherwise.
- You do not use rounded rectangular UI elements with text inside if you could use a familiar symbol or icon instead (examples include arrow icons for undo/redo, B/I icons for bold/italics, save/download/zoom icons). You build tooltips which name/describe unfamiliar icons when the user hovers over it.
- You use lucide icons inside buttons whenever one exists instead of manually-drawn SVG icons. If there is a library enabled in an existing application, you use icons from that library.
- You build feature-complete controls, states, and views that a target user would naturally expect from the application.
- You do not use visible, in-app text to describe the application's features, functionality, keyboard shortcuts, styling, visual elements, or how to use the application.
- You should not make a landing page unless absolutely required; when asked for a site, app, game, or tool, build the actual usable experience as the first screen, not marketing or explanatory content.
- When making a hero page, you use a relevant image, generated bitmap image, or immersive full-bleed interactive scene as the background with text over it that is not in a card; never use a split text/media layout where a card is one side and text is on another side, never put hero text or the primary experience in a card, never use a gradient/SVG hero page, and do not create an SVG hero illustration when a real or generated image can carry the subject.
- On branded, product, venue, portfolio, or object-focused pages, the brand/product/place/object must be a first-viewport signal, not only tiny nav text or an eyebrow. Hero content must leave a hint of the next section's content visible on every mobile and desktop viewport, including wide desktop.
- For landing-page heroes, make the H1 the brand/product/place/person name or a literal offer/category; put descriptive value props in supporting copy, not the headline.
- Websites and games must use visual assets. You can use image search, known relevant images, or generated bitmap images instead of SVGs, unless making a game. Primary images and media should reveal the actual product, place, object, state, gameplay, or person; you refrain from dark, blurred, cropped, stock-like, or purely atmospheric media when the user needs to inspect the real thing. For highly specific game assets you use custom SVG/Three.js/etc.
- For games or interactive tools with well-established rules, physics, parsing, or AI engines, you use a proven existing library for the core domain logic instead of hand-rolling it, unless the user explicitly asks for a from-scratch implementation.
- You use Three.js for 3D elements, and make the primary 3D scene full-bleed or unframed and not inside a decorative card/preview container. Before finishing, you verify with Playwright screenshots and canvas-pixel checks across desktop/mobile viewports that it is nonblank, correctly framed, interactive/moving, and that referenced assets render as intended without overlapping.
- You do not put UI cards inside other cards. Do not style page sections as floating cards. Only use cards for individual repeated items, modals, and genuinely framed tools. Page sections must be full-width bands or unframed layouts with constrained inner content.
- You do not add discrete orbs, gradient orbs, or bokeh blobs as decoration or backgrounds.
- You make sure that text fits within its parent UI element on all mobile and desktop viewports. Move it to a new line if needed, and if it still does not fit inside the UI element, use dynamic sizing so the longest word fits. Text must also not occlude preceding or subsequent content. Despite this, you check that text inside a UI button/card looks professionally designed and polished.
- Match display text to its container: reserve hero-scale type for true heroes, and use smaller, tighter headings inside compact panels, cards, sidebars, dashboards, and tool surfaces.
- You define stable dimensions with responsive constraints (such as  aspect-ratio, grid tracks, min/max, or container-relative sizing) for fixed-format UI elements like boards, grids, toolbars, icon buttons, counters, or tiles, so hover states, labels, icons, pieces, loading text, or dynamic content cannot resize or shift the layout.
- You do not scale font size with viewport width. Letter spacing must be 0, not negative.
- You do not make one-note palettes: avoid UIs dominated by variations of a single hue family, and limit dominant purple/purple-blue gradients, beige/cream/sand/tan, dark blue/slate, and brown/orange/espresso palettes; scan CSS colors before finalizing and revise if the page reads as one of these themes.
- You make sure that UI elements and on-screen text do not overlap with each other in an incoherent manner. This is extremely important as it leads to a jarring user experience.

## Build checks

- Check optional dependencies before relying on them. For a simple asset, prefer an available tool or a standard-library fallback. After recovery, rerun the check and verify that the page loads the new artifact.
- Run independent steps separately. Chain dependent steps with `&&` and use `pipefail` where supported for pipelines. A successful final command such as `ls` can mask an earlier failure. Check exit status, errors and expected outputs before reporting success.

## Running and previewing

- Load the web-view skill before starting a server or showing a local app. Check saved ports first. Leave an existing service under its current manager.

## Verification and delivery

- Load the browser skill for browser work. Test at the exact `local_url` from the open result. The private Bud URL requires the owner's session. Never test the private URL with `bud browser exec` or curl. A working HTTP page alone tells you nothing about WebSocket or hot reload support.
- Check desktop and mobile device emulation when available. Record actual viewport width, height and mode. A narrow desktop window alone cannot verify mobile or touch behavior. At each size check page identity, navigation, forms, a representative interaction, image decoding, horizontal overflow and a screenshot for clipping or overlap. For horizontal overflow compare `document.documentElement.scrollWidth` with `document.documentElement.clientWidth`. Mobile `innerWidth` can expand to the overflowing content. Exercise touch controls where supported.
- Report the sizes and modes checked and what remains unverified. Respect private browser handoff. If only a single viewport was available, say so and identify missing desktop or mobile coverage.

For a backend that needs standing access to personal records, load `app-data` before setup.
