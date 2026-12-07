# Primary-source API investigation

Reference repository inspected before implementation: `QuentinBtd/gerrit-branch-review`,
including BUILD/MODULE, exact Gerrit release/checksum matrix, mise, hooks, scripts, workflows,
compatibility, release policy and native/acceptance test conventions. The reference and the
separate working branch-review checkout were not modified.

Primary pinned sources used:

- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/Documentation/pg-plugin-endpoints.txt`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/polygerrit-ui/app/api/plugin.ts`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/polygerrit-ui/app/api/rest.ts`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/polygerrit-ui/app/elements/core/gr-main-header/gr-main-header.ts`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/polygerrit-ui/app/elements/shared/gr-js-api-interface/gr-plugin-rest-api.ts`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/polygerrit-ui/app/utils/account-util.ts`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/java/com/google/gerrit/server/util/AccountTemplateUtil.java`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/java/com/google/gerrit/server/extensions/events/CommentAdded.java`
- `https://gerrit.googlesource.com/gerrit/+/v3.14.4/java/com/google/gerrit/json/OutputFormat.java`

The same pinned `pg-plugin-endpoints.txt` and `api/plugin.ts` were fetched for 3.12.11 and
3.13.10: both expose footer-left and screen().
For 3.15.0, `api/plugin.ts` (screen, registerCustomComponent, restApi), `api/rest.ts`
(getLoggedIn, get, fetch) and `gr-icon` are unchanged; the Polymer global removed in 3.15 is not used. Actual `javap` contracts and compilation
against each checksum-verified plugin API establish Java surface compatibility; native
acceptance tests establish tested behavior, not a blanket cross-series binary guarantee.

## Header result

The 3.14 source contains `header-top-right`, but the pinned public endpoint documentation
does not list it. A source-level implementation detail is not a documented stable plugin
contract. Public `header-title` decorates content within the home anchor, so an interactive
bell there would nest links. Decision (revised): the bell uses `header-top-right`, verified present in
3.12.11, 3.13.10, 3.14.4 and 3.15.0 `gr-main-header.ts` between the search box and settings button.
It is source-level, not documented, so it must be re-checked on each Gerrit upgrade.

## REST and frontend

The public RestPluginApi prefix defaults to empty and delegates requests to Gerrit's normal
REST service, including its base URL/authentication/XSRF handling. The plugin uses
getLoggedIn/get/fetch. Gson's standard output policy is LOWER_CASE_WITH_UNDERSCORES,
accounted for in frontend types. The local API declarations describe only used public methods.

Real packaged 3.14.4 qualification exposed two assumptions that DOM mocks had missed:

- Actual `plugin.url()` returned the plugin resource root, ending in
  `/plugins/notification-center/`, despite a public interface comment describing a same-origin
  Gerrit root. Navigation derives the Gerrit root from that installed-plugin URL before adding
  screen or Change paths. Native clicks verified a non-root `/r` deployment. CDN-hosted plugin
  navigation is not qualified.
- `post/send` attempted to parse a successful empty 204 response as prefixed JSON and rejected
  after the server had already committed the mutation. Use public `fetch('POST', ...)` and
  check the native Response's success status instead. No mutation retry or XSRF bypass was
  introduced. Real read/archive actions now refresh successfully after 204 responses.
