# Agent guide

## Purpose and architecture

This repository is Rail Map Toolkit (RMT), the shell/homepage that hosts the Rail Map Generator family of apps. It is not one of the editors itself: the individual apps (RMG, RMP, RMA, RSG, palette, templates, gallery, and others) live in their own repositories and are deployed as sibling paths on the same origin (`/rmg/`, `/rmp/`, `/rma/`, …). RMT owns everything around them:

- **Nav bar** (`src/components/menu/`): the app gallery (apps, useful links, devtools), account, language, settings, and help/support views.
- **Workspace** (`src/components/workspace/`): one `<iframe>` per opened app tab, plus the welcome page shown when no tab is open.
- **Shell state** (`src/redux/`): which apps are open, which tab is active, menu state, account/subscription state, notifications, and RMP cloud-save sync state.
- **Cross-app coordination** via `@railmapgen/rmg-runtime`: colour mode (light/dark/system), language, nav-menu visibility, app open/close requests, tab metadata, remote fonts, and notifications are propagated to every iframe through the runtime (BroadcastChannel under the hood), so embedded apps stay in sync with the shell.

Keep this division of responsibility: behaviour that belongs to a single editor belongs in that app's repository. Changes here should be about hosting, navigation, shared settings, account, or coordination. When a fix seems to need shell and app changes together, check whether the runtime contract is the real boundary before changing both sides.

The same build also serves the Tauri desktop app (`tauri/`) and several secondary pages (see Repository map), so a change can affect web, desktop, and embedded contexts at once. The runtime reports the environment (`DEV`/`UAT`/`PRD`) and instance (`Org`, `GitHub`, `GitLab`, `Tauri`, `localhost`, …); use `rmgRuntime.getEnv()` / `getInstance()` rather than sniffing the hostname.

## Workspace and tab invariants

Opened apps are tabs (`WorkspaceTab` in `src/util/constants.ts`: `app`, `id`, optional `url` and `title`), managed by `src/redux/app/app-slice.ts`.

- Every opened tab stays mounted; inactive tabs are hidden with CSS (`display: none`), not unmounted. Unmounting would destroy the embedded app's in-memory state, so do not conditionally render only the active tab, and do not change a tab's React `key` or iframe `id` (`FRAME_ID_PREFIX + tab.id`) casually — the runtime uses the frame id to route metadata updates back to the right tab.
- An iframe's `src` is frozen at first render (`frameUrl` in `app-container.tsx` is memoised on purpose). Later search/hash changes from the app arrive as metadata updates and are stored on the tab's `url` for persistence and restore; they must not reload the running iframe.
- `openApp` semantics matter: without search/hash it focuses an already-open app instead of duplicating it; with search/hash it opens a new tab only for `allowMultiInstances` apps (or when the app is not open yet), otherwise it updates the existing tab's stored URL. `openAppInNew` always creates another tab, and `openTempApp` opens shell-owned pages (contributors, blog, download, privacy) as tabs keyed by their own id.
- Closing the active tab/app falls back to a neighbouring tab in registry order (see `closeTab`/`closeApp`), not simply the last opened one. Preserve that ordering behaviour when touching close logic.
- The active app is mirrored into the `?app=` query string (`workspace.tsx`), and on load `openSearchedApp` honours `?app=` plus `searchParams`/`s` and `hashParams`/`h` deep-link parameters. Only apps available in the current env/instance (and devtools only while devtools are shown) may be opened this way or via `rmgRuntime.onAppOpen`; keep that allow-list check on every new entry point that opens an app by id.
- Opened tabs, the active tab, account, devtools visibility, and RMP sync metadata are persisted through `rmgRuntime.storage` and restored in `src/redux/init.ts`, with listener middleware writing changes back. Persisted shapes are a compatibility surface: old stored values must keep loading (or be normalised, as `initRMPSaveStore` does), and renaming a `LocalStorageKey` or tab field silently resets users' sessions.
- Only one RMT instance is primary. `src/util/instance-checker.ts` uses its own BroadcastChannel (`rmt-instance-checker`) to detect other instances; a non-primary or terminated instance shows the welcome page with a modal and clears its listeners so it stops persisting state. Do not remove that guard when refactoring init or persistence — two shells writing the same storage keys is the failure it prevents.

## App registry

`src/util/asset-enablements.ts` is the single registry of everything the nav bar can show. Each entry has a display `name`, `url`, `assetType` (`app`, `devtool`, or `link`), and optional `allowedEnvs`, `allowedInstances`, `allowMultiInstances`, contributor/donator flags, and `supportSafeAreaInset`.

- Registry order is user-visible: it is the nav-bar order and the order used for close-tab fallback. Insert new entries deliberately, not alphabetically by default.
- `getAvailableAsset(type, env, instance)` is the only filtering path; do not hard-code app lists in components. The welcome page's four featured apps are the one deliberate exception.
- Display names are translated by splitting on `' - '` and translating each part, so a new app name (and each part of a compound name) needs entries in every locale file under `src/i18n/translations/`.
- The About modal derives the component name from the first URL path segment and fetches `/<component>/info.json` for its version, and links to `github.com/railmapgen/<component>`. A new same-origin app should follow that convention or the modal will show `unknown`.
- For local development, sibling apps are proxied to production by the `server.proxy` table in `vite.config.mts`. Adding an app usually means adding its path there too, otherwise the iframe will 404 against the dev server. Note the proxy serves the deployed app, not a local checkout of it.
- `tempAssets` maps shell-owned pages that open as workspace tabs rather than external links; keep it in sync when adding such a page.

## Runtime coordination (rmg-runtime)

`@railmapgen/rmg-runtime` is the contract between the shell and every embedded app. Treat its API as a cross-repository interface: changing how the shell calls it can break apps that are deployed independently and versioned separately.

- Startup is gated on `rmgRuntime.ready()` in each entry point (`src/index.tsx` and the secondary pages). The main entry initialises the store, refreshes the account token, syncs saves and subscription, registers runtime listeners, and only then renders. Keep new startup work inside that flow and mind the ordering — listeners such as `onAppOpen`, `onAppClose`, `onAppMetadataUpdate`, `onRemoteFontLoaded`, and `onNewNotification` must be registered before apps start posting.
- Colour mode and language are shell-owned settings: change them through `rmgRuntime.setColourMode` / `setLanguage` (plus the local Mantine/i18n update, as in `settings-view.tsx` and `language-view.tsx`) so the runtime broadcasts them to all iframes. Do not write theme or language to `localStorage` directly or invent a parallel channel. The one exception is the legacy `chakra-ui-color-mode` key written at startup for not-yet-migrated apps; keep it until that migration is done.
- Nav-menu visibility is likewise shared: when the shell opens/closes the menu in response to navigation (especially on small screens, where selecting an app auto-closes it), call `rmgRuntime.toggleNavMenu(...)` alongside the Redux dispatch, as the existing handlers do, so embedded apps that render their own header state stay consistent.
- Analytics consent goes through `rmgRuntime.allowAnalytics(...)` and may require a refresh; surface that via the existing `requireRefresh` state instead of reloading silently. Analytics events use the `Events` enum in `src/util/constants.ts`; add new event names there rather than inline strings.
- The shell has two BroadcastChannels of its own, separate from the runtime's: `rmt-instance-checker` (primary-instance election) and `rmt-save-manager` (RMP save-change notifications, debounced before triggering cloud sync). Keep their message shapes compatible with the other participants (other shell instances, and RMP respectively).

## Account, saves, and subscriptions

The shell owns the Rail Map Toolkit account: login/register/password flows, token refresh, subscriptions and redemption, and RMP cloud saves, all against the API in `src/util/constants.ts` (`API_URL`, `API_ENDPOINT`) via `apiFetch` in `src/util/api.ts`.

- Token refresh is centralised in `checkTokenAndRefresh` (on load, then on a timer from `initAccountStore`); do not add per-request refresh logic. A 401 from the save/subscription endpoints generally means logout, following the existing thunks in `account-slice.ts`.
- Account state, including tokens, is persisted via `rmgRuntime.storage` by the listener in `init.ts`. Never log tokens or account payloads, and be careful with the local-storage export tool in settings — it exists for debugging and shows raw stored values.
- RMP save sync is hash-based (`src/util/rmp-sync.ts` decides noop/align/pull/push/conflict from local, base, and cloud hashes; base metadata is persisted per user/save). Changes here can overwrite a user's cloud save, so keep the decision logic pure and unit-tested, preserve the conflict-resolution modal path, and never resolve a conflict by silently picking a side.
- Subscription redemption can be triggered from inside an embedded app (`src/util/subscription-redemption.ts` listens for a runtime message and opens the account view); keep that entry point working when refactoring the account UI.

## Repository map

- `src/components/menu/` — nav bar: `main-view/` (app/link gallery), `account-view/`, `support-view/`, language and settings views.
- `src/components/workspace/` — workspace, per-tab iframe container, welcome page.
- `src/components/modal/`, `src/components/notifications/`, `src/components/common/`, `src/components/hook/` — shell modals (about, cookies, redeem, conflict, multi-instance, …), toast notifications, shared controls, hooks.
- `src/redux/` — store (`index.ts`, typed hooks, listener middleware) and slices: `app/`, `account/`, `notification/`, `rmp-save/`; `init.ts` restores persisted state and registers persistence listeners.
- `src/util/` — app registry, constants, API client, instance checker, save sync, and misc helpers.
- `src/i18n/` — i18next setup built on the runtime's `I18nBuilder` with `@railmapgen/rmg-translate` defaults; locale resources in `translations/` (en, zh-Hans, zh-Hant, ja, ko, fr, es, ru).
- `contributors/`, `download/`, `privacy/`, `runtime-demo/` — secondary Vite entry points (own `index.html` + `src/`), built alongside the main entry; they reuse `src/index.css` and `src/i18n/config.ts`, wait for `rmgRuntime.ready()`, and call `injectUITools()`. `runtime-demo` is the devtool for exercising runtime features (metadata, notifications, fonts) from inside an iframe.
- `public/` — static assets copied to `dist/`, including the generated web fonts and `/fonts/config.json` manifest consumed by the runtime (see Fonts).
- `scripts/` — `build.sh` (CI build/release), font generation and checks.
- `tauri/` — Tauri 2 desktop app (Rust): file export, SVG rendering via resvg, updater. The web build is bundled as its frontend (`frontendDist: ui`), and source fonts in `tauri/fonts/` are bundled as resources.
- Tests are colocated with their implementation as `*.test.ts` or `*.test.tsx`.

## Implementation conventions

- Keep shell state in Redux (typed hooks `useRootDispatch`/`useRootSelector` from `src/redux/`); dispatch focused actions instead of duplicating derived state in components. Side effects that persist state belong in the listener middleware setup in `init.ts`, not scattered through components.
- Use the existing Mantine components, `@railmapgen/mantine-components` shell components (`RMWindow`, `RMPage`, `RMSection`, …), CSS modules, and nearby component patterns. The shell must work at mobile widths too: the nav menu overlays and auto-closes on selection there, and safe-area insets are handled per app via `supportSafeAreaInset`.
- Standalone (PWA) height: `src/index.css` sizes `html` with `100vh` in `display-mode: standalone`. Do not switch this to `100dvh` — on iOS standalone it resolves short of the full screen (by roughly the top safe-area inset), leaving a black bar at the bottom (verified on device, #451). Relatedly, every flex level of the shell height chain (`RMPage` row, nav body/aside/main, workspace, app container) carries `min-height: 0` so the non-PRD warning alert cannot push the bottom of the shell past the viewport; keep that when refactoring layout.
- All user-facing text goes through `useTranslation`; keep every locale file in `src/i18n/translations/` consistent when adding or changing strings. Language codes and names come from `@railmapgen/rmg-translate` — do not hard-code a language list.
- Add or update focused tests for behaviour changes, especially tab open/close/focus semantics, registry filtering, init/restore, and save-sync decisions. For UI tests, prefer `@testing-library/user-event` over `fireEvent`, query by accessible role/name, and use the custom `render` from `src/test-utils.tsx` so store/i18n/Mantine providers are present.
- Iframes in tests do not load real apps; assert on tab state, iframe `src`/`id`, and dispatched effects rather than embedded content.

## Fonts

Shared web fonts are generated, not hand-edited. Source fonts (`.ttf`/`.otf`) live in `tauri/fonts/` and are registered in `scripts/font-sources.json`; `npm run fonts:build` generates the `.woff2` files and `config.json` manifest in `public/fonts/`, which the runtime serves to all apps. Never place raw fonts in `public/fonts/` or edit its `config.json` by hand — `scripts/check-public-fonts.mjs` runs in `npm run build` and CI and will fail. Follow `public/fonts/README.md` for adding or updating a family, and run `npm run fonts:check` afterwards.

## Useful commands

- `npm run dev` starts the Vite dev server (sibling apps proxied from production; see App registry).
- `npx vitest run src/path/to/file.test.tsx` runs a focused test.
- `npm test` runs the test suite with coverage.
- `npm run lint` checks all entry points (`src`, `contributors`, `download`, `privacy`, `runtime-demo`) with ESLint; `npm run lint:fix` applies fixes. This repository uses ESLint + Prettier, not Biome.
- `npm run build` runs the public-fonts check, the TypeScript check, and the production Vite build of all entry points.
- `npm run fonts:build` / `npm run fonts:check` regenerate and verify the shared web fonts (Python 3.10+ with `scripts/requirements-fonts.txt`).

Run the smallest relevant test or check for a change; use the full build or suite when the scope warrants it. Tauri/Rust changes are checked by `.github/workflows/tauri-code-check.yml`; there is no npm script for them.

## Git naming conventions

- Name issue branches `#<issue-number>-<short-kebab-case-description>` (for example, `#447-gitlab-retirement-notice`).
- Start commit subjects with `#<issue-number>` followed by a concise imperative summary (for example, `#447 Add GitLab Pages mirror retirement notice`). Add an optional commit body after a blank line and place trailers at the end.
- Non-functional changes without an issue (docs, agent guides, comment-only fixes) may use `#NOISSUE` as the commit subject prefix instead of creating an issue. Functional changes should have a proper issue.

## Build and deployment

Deployment follows the same pattern as the other Rail Map Generator family repositories:

- `.github/workflows/build.yml` ("Build and Release") is manually dispatched with `auto_deploy` (`NONE`/`UAT`/`PRD`) and `bump_version` (`patch`/`minor`/`major`). It runs `scripts/build.sh`, which lints, tests, and builds; on `main` it bumps the version in `package.json`, commits and tags `railmapgen.github.io-<version>`, while other branches build a hashed version (`<version>.<branch>.<githash>`) without tagging.
- With `auto_deploy` set to `UAT` or `PRD`, the `railmapgen/releaser` action publishes `dist/` to that environment; `PRD` additionally runs `railmapgen/releaser-org` to update the official site. The shell is served from the origin root, so a bad deploy affects every embedded app's entry point — be extra careful with `index.html`, base paths, and the entry-point list in `vite.config.mts`.
- Pull requests run `.github/workflows/code-check.yml` (fonts check, lint, tests) and, for Tauri changes, `tauri-code-check.yml`.
- The desktop app is published separately by `.github/workflows/build-tauri.yml`, on manual dispatch and a monthly schedule; it is not part of a normal web preview deployment.

## Environments and mirrors

The same shell build is served from several origins; `info.json` at each origin root reports its `environment` and `instance`, which is what `rmgRuntime.getEnv()` / `getInstance()` surface in the app:

- Production, official site (`PRD`, `Org`): https://railmapgen.org
- Production, GitHub Pages mirror (`PRD`, `GitHub`): https://railmapgen.github.io
- Production, GitLab Pages mirror (`PRD`, `GitLab`): https://railmapgen.gitlab.io (retirement notice is shown on this instance)
- UAT preview (`UAT`, `GitHub`): https://uat-railmapgen.github.io

Embedded apps are sibling paths on the same origin in each case (for example, RMG is `/rmg/` on all of them) and are deployed to UAT independently per app, so the UAT shell loads whatever UAT build of each app is currently published there — check `/<app>/info.json` on the UAT origin to see which branch/version that is. Non-PRD environments show the testing-environment warning alert in the nav menu; that alert is often the only visible difference between UAT and PRD, so check layout with it present.

## Preview deployment

- After pushing a branch change to the remote, an agent may trigger the `.github/workflows/build.yml` workflow upon request.
- Select the branch that was just pushed, set `auto_deploy` to `UAT`, and set `bump_version` to `patch`. The preview is then served at https://uat-railmapgen.github.io.
- Do not select `PRD` for a preview deployment.
- After triggering the workflow, report the run link and do not wait for the result; it takes a while.
