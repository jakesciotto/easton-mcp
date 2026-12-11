# Easton MCP
One remote MCP server that gives Easton coaches, through claude.ai, read access to the gym's data and a small set of audited writes. v1 covers the leaderboard and a set of Easton documents in Google Workspace.

Status: draft, 2026-10-15. Not built. Decided: host on Vercel at `mcp.eastontc.com`; the document registry lives in Supabase; Jake is the Workspace super admin and grants the delegation scopes.

## Goals
1. A coach signs in once with the eastontc.com Google account and asks Claude questions across Easton data.
2. The server owns no domain data. Each product stays the source of truth behind a thin adapter.
3. Every write is explicit, idempotent and audited. No write reaches a product that has no safe write path.
4. New products (duals, Easton+, Mat Lab) attach as adapters without a change to auth or transport.

## Non-goals for v1
- Per-academy filtering of leaderboard reads. The leaderboard is public at eastonpodium.com.
- Writes to competition results, rankings or settings.
- Duals, Easton+ and Mat Lab adapters.
- A web UI beyond the OAuth consent page.

## Consumers
- claude.ai custom connectors (web, desktop, mobile) for coaches. This is the v1 target.
- Claude Code and other MCP clients work with the same server because the transport and auth follow the MCP 2025-06-18 specification.

## Architecture

```
claude.ai  ──OAuth 2.1 + Streamable HTTP──▶  easton-mcp (Hono, Node 22, Vercel)
                                                 │
                       ┌─────────────────────────┼──────────────────────────┐
                       ▼                         ▼                          ▼
              Supabase (leaderboard)     Google Workspace APIs       Supabase (easton-mcp project)
              competitors, entries,      Drive, Docs, Sheets         oauth_clients, auth_codes,
              competitions, erp_history  via service account         refresh_tokens, audit_log
              (publishable key, RLS)     with domain-wide delegation
```

One package, three layers:

1. `server/auth`: the OAuth 2.1 authorization server and resource server.
2. `server/adapters/<product>`: one module per product. Each exports tools and resources.
3. `server/mcp`: the registry that mounts adapters and the Streamable HTTP endpoint at `/mcp`.

The server is stateless. No MCP session store. Every request carries a bearer token and the server validates it on every call.

## Authentication and authorization

### Why the server is its own authorization server
claude.ai discovers the authorization server through Protected Resource Metadata and registers itself with Dynamic Client Registration. Google and Supabase Auth do not offer Dynamic Client Registration. So easton-mcp runs the authorization server itself and delegates the login to Google.

### Claude client facts (claude.com/docs/connectors/building/authentication, read 2026-10-15)
- The hosted apps redirect to `https://claude.ai/api/mcp/auth_callback`. Claude Code redirects to `http://localhost/callback` or `http://127.0.0.1/callback` on any port; the server matches both with the port ignored.
- Claude prefers a Client ID Metadata Document (CIMD) over Dynamic Client Registration when the authorization server metadata advertises `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`. CIMD avoids one new registered client per connection. The server supports CIMD first and DCR as the fallback.
- The 401 must carry `WWW-Authenticate` with `resource_metadata` and may carry `scope` to control the requested scopes. Claude ignores the header on a 200.
- The protected resource metadata `resource` must equal the URL the coach enters, so the canonical resource is `https://mcp.eastontc.com/mcp`, and `authorization_servers` lists one issuer.
- The token endpoint accepts `application/x-www-form-urlencoded`, rotates refresh tokens, and answers `invalid_grant` when a refresh token is dead. Claude appends `offline_access` when `scopes_supported` lists it.
- Discovery, registration and token endpoints must answer within 10 seconds; refresh within 30. A Vercel cold start plus one Supabase round trip must fit; the health check keeps the function warm.
- Anthropic egress is `160.79.104.0/21`.

### Flow
1. claude.ai calls `/mcp` without a token. The server answers 401 with `WWW-Authenticate: Bearer resource_metadata="https://mcp.eastontc.com/.well-known/oauth-protected-resource/mcp", scope="leaderboard:read docs:read leaderboard:write docs:write"`.
2. claude.ai reads the resource metadata, then `/.well-known/oauth-authorization-server`. It identifies itself with its CIMD URL as `client_id`, or registers with `POST /oauth/register` when it cannot.
3. claude.ai opens `/oauth/authorize` with PKCE and `resource=https://<host>`.
4. The server redirects the coach to Google OIDC with `hd=eastontc.com`. Google returns the id token. The server rejects any account outside eastontc.com.
5. The server shows one consent page that names the client and the scopes, then redirects to the claude.ai callback with a code.
6. claude.ai exchanges the code at `/oauth/token`. The server issues an access token (JWT, 1 hour, `aud` = canonical server URL, `sub` = coach email, `role`, `scope`) and a rotating refresh token (30 days).
7. Every `/mcp` request validates the signature, `aud` (`https://mcp.eastontc.com/mcp`), expiry and scope.

CIMD handling: when `client_id` is an https URL, the server fetches the document, requires that its `client_id` field equals the URL, caches it for one hour, and accepts only redirect URIs the document lists. The server allows CIMD documents from `claude.ai` only (`MCP_CIMD_HOSTS`).

Implementation: `@hono/mcp` 0.3.2 ships `mcpAuthRouter`, `StreamableHTTPTransport` and `bearerAuth` for Hono over `@modelcontextprotocol/sdk` 1.32.1. The server supplies a custom `OAuthServerProvider` and a clients store that resolves CIMD URLs and DCR rows. Storage for clients, codes and refresh tokens is a separate Supabase project `easton-mcp`. The server holds a service role key for that project only. For the leaderboard it holds the publishable key alone, so it can never bypass Row Level Security on product tables. The project must not pause: paid tier or a keepalive ping from the health check. Registered redirect URIs are validated exactly. claude.ai callback URLs are an allowlist in env, verified at build time against the current claude.ai documentation.

### Roles
- `coach`: any eastontc.com account. Reads everything in v1. May call the coach writes.
- `admin`: members of a Google Group named in env (`MCP_ADMIN_GROUP`). The server reads the group through the Directory API with the existing domain-wide delegation pattern from Easton+. Admin writes are gated on this role.

Roles are resolved at login and embedded in the token. A role change takes effect at the next token refresh, at most one hour later.

### Scopes
- `leaderboard:read`, `docs:read`, `leaderboard:write`, `docs:write`. claude.ai requests all four. Google Groups grant scopes through the `scope_grants` table in the state project: a row maps a group email, or `*` for every signed in account, to one scope. The server reads the coach's direct groups through the Directory API as `GOOGLE_WORKSPACE_ADMIN_EMAIL` at sign in, at the code exchange and at every refresh. The refresh row keeps the consented scopes, and each access token carries the consented scopes the groups grant at that moment, so a group change applies within an hour in both directions without a new sign in. The consent page lists the granted scopes and the withheld ones. An account the directory no longer knows ends its token family. Members of `MCP_ADMIN_GROUP` get the admin role, which admin writes check on top of the scope.
- The authorization redirect carries `iss` (RFC 9207), and the metadata advertises it, so ChatGPT uses its stable callback and its stable client metadata document.

## Adapters

### Adapter contract
Each adapter exports `{ name, tools, resources, health }`. A tool declares `inputSchema` (zod), `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`), the scope it requires, and a handler that receives `{ auth, input }`. The registry enforces the scope before the handler runs. Outputs are compact JSON with a hard cap of 50 KB per call and cursor pagination above that.

### leaderboard (Supabase)
Reads use the publishable key so RLS applies, the same as the public site. The adapter reads persisted columns only (`competitors.erp`, `rank_order`, `rank_change`, `erp_history`, `peer_averages`) and never recomputes rankings. The math stays in the leaderboard.

Tools, all read only under `leaderboard:read`, one PostgREST request each:
- `leaderboard_competitors({ names })` one to ten names or ids. One profile per name with ERP, rank, rank change, the 15 latest entries and the ERP history; several matches answer the candidates with ids.
- `leaderboard_rankings({ division, academy?, belt?, age_group?, gender?, limit })` stored rank order inside the kids or adults division, at most 100 rows.
- `leaderboard_competitions({ query?, year?, source?, division?, limit })` enabled events newest first with their entry count.
- `leaderboard_results({ competitions, academy?, belt?, age_group?, limit })` entries at one to five events by id or name words, grouped by event, at most 200 rows.
- `leaderboard_academy_stats({ academies, division?, granularity?, from?, to? })` the stored quarterly or monthly snapshot rows where belt, age group, type and competitor are null, which the snapshot cube uses for all values.

The data issue write is out of v1 (Jake, 2026-10-22: read only).

Resources:
- `easton://leaderboard/weight-classes` the `weight_class_definitions` table
- `easton://leaderboard/ranking-settings` the `ranking_settings` row
- `easton://academies` the nine academies

### docs (Google Workspace)
The server authenticates with a service account that has domain-wide delegation and impersonates the signed-in coach. Google then enforces the coach's own sharing permissions, so the server cannot expose a document the coach cannot open in Drive. Scopes to grant on the service account: `drive.readonly`, `documents.readonly`, `spreadsheets.readonly`, plus `drive.file` and `spreadsheets` if docs writes ship.

Access is limited to a registry table `easton_mcp.documents` (`drive_id`, `kind` folder|doc|sheet|slides, `title`, `writable`, `added_by`, `added_at`, `removed_at`). A folder row admits every file below it. A search outside the registry returns nothing. Admins change the registry through a tool, so a new document needs no deploy.

Tools:
- `docs_search({ query, limit, collection? })` full text through Drive search, scoped to the registered roots. Each root row is a collection named by its title and every result names its collection. read. Shipped first for the SOP set.
- `docs_read({ names })` one to five ids or exact titles; a Doc returns markdown through the Drive export. read. Shipped with docs_search. Sheets and Slides wait for an export type each.
- `docs_list()` the registered collections with their ids. read. Shipped.
- `add_comment({ id, anchor_text?, body })` coach write. A Drive comment under the coach's own name.
- `append_rows({ sheet_id, tab, rows })` admin write, only on registry rows with `writable = true`.
- `register_document({ drive_id, kind, writable })` admin write. Verifies the admin can open the file through the Drive API before the insert.
- `remove_document({ drive_id })` admin write. Sets `removed_at`; no row is deleted.

Resources:
- `easton://docs/registry` the live registry rows

Rate limits: Drive and Sheets reads are capped at 4 concurrent calls per coach with retry on 429, the pattern the leaderboard's sheets layer already uses.

## Tool design rules
1. A tool is a task, not an endpoint. It takes a name or an array of names, carries a shared prefix per adapter, and the adapter states its tool budget in its spec.
2. A tool call makes one data round trip. Lookups that every call needs come from a per instance cache: the document registry for five minutes, a sync version for leaderboard reads, a Google access token for its hour.
3. A common coach question costs at most two tool calls, which the phase gates test.
4. Every tool carries a title, a scope and the three annotations. A description states what the tool does, when to call it and which tool continues the task, and never tells Claude how to behave. An error names the failed input and what a retry should change. Only a `ToolError` carries its text to the client; any other error answers a fixed message.
5. Google reaches the server through jose and fetch, with no Google SDK. The function runs in iad1 beside the state project.
6. Planned: read audits leave the response path, the server advertises an instructions field, and audit_log records response bytes.

## Writes: the rules
1. A write tool carries `idempotency_key` in its input. The server stores the key with the result in `easton_mcp.audit_log` and returns the stored result on a repeat.
2. Every tool call, read or write, writes one audit row: coach, tool, input hash, outcome, duration. Inputs for writes are stored in full.
3. A write never calls a product's sync, scrape or settings path.
4. Admin writes act only on rows an admin registered. The registry is data, but only an admin tool writes it, and every change carries an audit row.

## Transport and runtime
- Streamable HTTP at `POST /mcp`, JSON responses, no SSE stream kept open. `GET /mcp` answers 405.
- Hono on Node 22 as one Vercel function, the duals pattern. `NODEJS_HELPERS=0` on the project, the known requirement for a Hono function on Vercel.
- `GET /health` reports version and adapter health without auth.
- Per-coach rate limit of 60 tool calls per minute, stored in the same Postgres schema.
- PostHog server events per tool call with the hashed coach subject, tool, adapter, duration and outcome, plus unhandled exceptions and OTLP logs. Telemetry is off unless POSTHOG_KEY and POSTHOG_HOST are both set.

## Repository
- New public repo `easton-mcp`, the same conventions as the other Easton repos: semver tags, coherence specs, gitleaks pre-commit and CI, env only for every id, URL and key.
- One npm package, TypeScript, vitest.
- `easton-mcp.spec.md` at root with invariants: the served version equals the package version; every write tool declares `idempotency_key`; every tool declares a scope; no tool handler reads `process.env`.

## Environment
```
MCP_PUBLIC_URL            canonical server URL, the token audience
MCP_JWT_SIGNING_KEY       ed25519 private key
MCP_ALLOWED_REDIRECTS     https://claude.ai/api/mcp/auth_callback plus the two loopback forms
MCP_CIMD_HOSTS            claude.ai
MCP_ADMIN_GROUP           Google Group email for admins
GOOGLE_OAUTH_CLIENT_ID    Google login for coaches
GOOGLE_OAUTH_CLIENT_SECRET
GOOGLE_SERVICE_ACCOUNT_EMAIL
GOOGLE_PRIVATE_KEY        domain-wide delegation
GOOGLE_WORKSPACE_ADMIN_EMAIL
LEADERBOARD_SUPABASE_URL
LEADERBOARD_SUPABASE_PUBLISHABLE_KEY   leaderboard reads, RLS enforced
MCP_SUPABASE_URL
MCP_SUPABASE_SERVICE_ROLE_KEY          server state project only
POSTHOG_KEY               PostHog project token (phc_)
POSTHOG_HOST              PostHog ingest origin, https only
```

## Delivery phases
1. Auth and transport. Discovery endpoints, DCR, Google login, consent page, token issue and validation, `/health`. Gate: claude.ai connects and calls a `whoami` tool.
2. Leaderboard reads. Six tools, three resources, audit log. Gate: a coach answers three real questions in claude.ai with correct numbers checked against eastonpodium.com.
3. Docs reads. Jake grants the delegation scopes in the Workspace admin console, seeds the registry, three read tools ship. Gate: a coach reads one Doc and one Sheet they can open in Drive, and gets nothing for one they cannot.
4. Writes. `report_data_issue`, `add_comment`, `append_rows`, idempotency, admin gate. Gate: a repeated call returns the stored result and one audit row.

Future adapters in order: duals (Turso, read), Easton+ (Firestore, read, academy scoped), Mat Lab.

## Decided
1. Host: Vercel, one Hono function, hostname `mcp.eastontc.com`.
2. Document registry: Supabase table, admin tools to change it, no env allowlist.
3. Jake holds Workspace super admin and grants the service account scopes.
4. Server state lives in a new Supabase project `easton-mcp`. The server never holds a service role key for a product project.
5. v1 writes: `report_data_issue` and `add_comment` for coaches; `append_rows`, `register_document` and `remove_document` for admins.

## Open questions
1. The first documents to seed in the registry.

## Risks
- Domain-wide delegation grants the service account the right to impersonate any user in the domain. The private key is the most sensitive secret in the system. It lives in Vercel env only.
- Supabase RLS on leaderboard tables is the only read boundary. The `015` and later migrations enabled RLS on settings and sync tables; verify every table the adapter reads has a public select policy and nothing more.
- Token lifetime of one hour bounds a role change. Acceptable for v1.
- claude.ai callback URLs change over time. Keep them in env, not code.

## Rationale by component

The coherence 0.37 specs carried this prose in a `## why` section. Coherence 1.x keeps rationale on the invariant as a `because:` line, so the longer account lives here.

### Easton MCP

Easton MCP is one Hono function on Vercel. Coaches reach it from claude.ai over Streamable HTTP. It owns no domain data. Each product stays the source of truth behind a thin adapter, and a new product attaches without a change to auth or transport.

The server is its own OAuth 2.1 authorization server, because claude.ai needs Dynamic Client Registration and Google does not offer it. Coaches sign in with an eastontc.com Google account. The server issues a one hour JWT with the coach's role and scopes, and validates it on every call. Leaderboard reads use the publishable key, so Row Level Security always applies.

Every write is explicit, idempotent and audited. A write carries an idempotency key and the server returns the stored result on a repeat. Every call writes one audit row. A write never calls a product's sync, scrape or settings path, and admin writes act only on registered documents.

A release is a semver tag that equals the package version and the VERSION constant. Releases come from main only. Secrets live in env only, gitleaks runs in the pre-commit hook and in CI, and the coherence specs are the source of the rules.

### Adapters

Planned invariant, anchored at the registry mount once a second adapter ships: an adapter folder exports exactly one Adapter and the registry contract never changes for a new product.

Auth and transport stay fixed while products join. The registry enforces scope, audit and the output cap for every tool, so an adapter file holds only its schema, its query and its output shape. Order of arrival: docs search for the SOP set, then leaderboard, then duals, plus and matlab. Tools are task tools under a shared prefix per adapter, take names or arrays of names, and make one data round trip per call, so a common coach question costs at most two tool calls.

### Docs adapter

The first docs use is the SOP set. A coach asks how something is done at Easton, Claude calls docs_search with the words of the question, then docs_read with the id or the exact title. A question that names the SOP costs one call. The tool budget for this adapter is three read tools plus the planned admin writes, under the shared prefix docs_.

Each root row is a collection and its title is the collection name, so the kids and the adult shared drives answer as two collections. Every search and read result names the collection of the document, and docs_search takes an optional collection that selects root rows by title, case insensitive, before the Drive call. An unknown collection answers an error that lists the registered names, and docs_list answers the names with their ids, so Claude learns them in one call when a question names a program the titles do not.

The registry is the documents table in the state project. A root row of kind drive admits every document in that shared drive, in one Drive call with corpora drive. A root row of kind folder admits the direct children of that folder, because the Drive query filter in parents matches one level only, and folder rows combine into one call. A doc row admits that one document for docs_read. The registry is read through the service role key and cached for five minutes per function instance, so a warm call makes one Drive round trip for a search. docs_read makes one lookup and one export per name, in parallel across names.

The server never holds a Google SDK. jose signs the delegation assertion for the coach's email and plain fetch calls the token endpoint and the Drive REST API. The token endpoint answers once per coach per hour per instance. Drive exports a Doc as text/markdown, so no converter exists in this repo. Every coach string reaches Drive inside a quoted literal with backslashes and quotes escaped, which is the only escaping the Drive query language defines.

A document the coach cannot open answers found false with the reason, not an error, and a Drive failure on one name stays with that name, so the other names in the same call still answer. Only a 404 and the Drive reasons forbidden, insufficientFilePermissions, notFound and fileNotFound mean no access; a rate limit, an export size limit or a backend error surfaces with its Drive reason and a retry hint. Every other reason answers `drive <action> failed` without the reason, and a failure outside Drive, such as a refused delegation, answers a fixed reason. Google's message text never reaches the client: docs_read hands each failure to `recordError`, and the text lands in the audit row. A name that looks like a Drive id but answers nothing falls through to the title lookup. Two registered documents with one title answer found false and ask for the id. A doc row counts for the title lookup through one get per row. docs_read splits sixty percent of the result cap across the names, because JSON escaping grows markdown, and marks each truncated document. A removed registry row stays readable for up to five minutes on a warm instance, which is the cache price. Sheets and Slides wait for an export type each.

### Leaderboard adapter

Planned invariants, each anchored at its tool once the tool exists: the adapter reads persisted ranking columns and never recomputes a rank or an ERP; every tool requires a leaderboard scope and none reads with the service role; a list tool pages with a cursor and never returns more than one hundred rows; report_data_issue requires an idempotency key and stamps the signed in coach as the reporter.

The leaderboard owns its math. The adapter is a thin read surface over the same publishable key the public site uses, so a coach through Claude sees exactly what the site shows. The one write lands in a data_issues table the leaderboard project owns with its own RLS, and admins accept or reject it there.

Layout: `client.ts` holds the config and the Supabase client, `tools/` holds one file per tool that exports a factory taking the client, `resources/` holds one file per resource, `prompts/` holds one file per prompt once the registry mounts prompts. `index.ts` only assembles the lists.

The adapter mounts in `app.ts` only when both leaderboard env values exist, so the server boots without them and `/health` lists the adapters that are live.

### Auth

The server is its own authorization server. claude.ai identifies itself with a Client ID Metadata Document or registers itself with Dynamic Client Registration, and Google offers neither. So the server publishes its own metadata and delegates only the login to Google.

CIMD comes before DCR because Claude prefers it when the metadata advertises support. A CIMD client id is a URL on an allowed host, so no row is created per connection. The fetch follows no redirect, refuses a document longer than 64 KB, and keeps only the redirect URIs that pass the same allowlist as DCR, so a document on an allowed host cannot send a code elsewhere. DCR stays as the fallback and issues public clients only. The register route takes a body from anyone, so a DCR row keeps an allowlist: client_name up to 200 characters, one to ten redirect_uris of up to 2048 characters each, the supported grant_types (authorization_code and refresh_token) and a scope up to 1000 characters. A field over its cap or a grant list with no supported grant answers invalid_client_metadata. Every other RFC 7591 field (logo, contacts, jwks, software statement and the rest) is dropped, and the SDK schema already drops unknown fields, so the metadata column of a new row is empty. The registration answer and every later read of a row carry only those fields, so a row written before the allowlist serves no stored extra. Because a CIMD client has no row, the code and refresh token tables carry the client id as plain text with no foreign key to the clients table (migration 0003); the first live consent from claude.ai failed on that key. Every client record carries the full scope list, because the adapter's authorize handler rejects a scope the client did not register and Claude's documents list none.

Loopback redirects ignore the port because native clients such as Claude Code pick a free port at run time (RFC 8252 section 7.3). Every other redirect must match an https entry exactly.

The login is stateless on the server. The authorize call signs the pending request into the Google state parameter, the Google callback verifies that state, exchanges the code, verifies the id token against Google's keys, and requires a verified email in the hosted domain plus the nonce from the state. The consent page carries a second signed token, and only the allow decision mints a code. Codes and refresh tokens are stored as SHA-256 hashes. The adapter's own PKCE check is switched off, so the exchange consumes the code in one atomic take and verifies S256 itself.

Access tokens are EdDSA JWTs with the server's mcp URL as audience, one hour long. Refresh tokens rotate on every use inside one Postgres function, so two concurrent refreshes cannot both win. A refresh token presented after its rotation revokes the whole family, which is the OAuth 2.1 reuse rule. The family keeps the expiry of its first token, thirty days from sign in, so rotation never extends a session; the coach signs in again. Every refresh re-resolves the role, and an account the resolver no longer allows loses its family at once. The token endpoint answers invalid_grant for every dead token, which is what Claude's client expects before it signs the coach in again. The exchange requires the redirect URI and consumes the code on any attempt, so a failed exchange also burns the code.

Two review findings stay open by choice. A replayed code is refused but does not revoke the tokens its first use issued; the code lives five minutes and its first use needed the PKCE verifier, which only the client holds. A consent token can mint more than one code inside its ten minutes; each code carries the same PKCE challenge, so nobody without the verifier can exchange one. Both become store-backed single use if the audit log ever shows a replay.

The role is resolved at login by an injected function. Phase 1 resolves every coach to coach. Phase 3 adds the Directory API group check for admin.

The directory is required outside local development. Without it every sign in would resolve to the `*` grants alone, no admin would resolve, and no refresh could end the family of an account the directory no longer knows. The server would run degraded and nothing would say so. So the boot stops with an error that names the missing Google values when MCP_PUBLIC_URL is not a loopback URL. A loopback server, and the tests, run without the directory and grant the `*` rows only. The check reuses the loopback rule that already lets a local server use http, so no new flag decides what production is.

### Transport

Each request builds its own server and transport, because Vercel functions share nothing between calls. The transport runs stateless with JSON responses, so no session id exists to lose.

Every tool carries a title, a scope and the three annotations, because claude.ai grants a read only tool auto permission from readOnlyHint and the directory review requires a title on every tool. A description states what the tool does and when to call it, names the sibling tool a coach question continues with, and never tells Claude how to behave. An error names the input that failed and what a retry should change.

Planned, not yet anchored: the read audit row moves off the response path, the server advertises an instructions field, and audit_log gains a response_bytes column.

The registry enforces scope, not the tool. A tool declares one scope and the registry checks it against the bearer before the handler runs. A tool with the empty scope is open to every signed in coach, and whoami uses it.

Every tool call writes one audit row, whether it succeeds, fails or is denied. The row keeps the input and result only for tools that write.

Error text stays on the server. Google and the state project put emails, scope names and setup steps in their errors, so `invokeTool` answers the client with the public message of a `ToolError` and a fixed message for every other error, and writes the full text to the audit row. A tool that keeps a failure inside its result, as docs_read does per name, hands the error to `recordError`, and the audit row of that ok call keeps the text in its error column. A failed audit write, a failed replay lookup and a failed resource read answer the same fixed message. A resource read that throws still writes no audit row; its text goes to telemetry.

Outputs are capped at 50,000 characters, well under Claude's 150,000 character limit. A longer result is cut and followed by a block that marks it truncated.

A write tool must carry an idempotency key. The registry looks the key up in the audit log before the handler runs and replays the stored result on a repeat, so a retried write never lands twice. The audit row for a successful write is written after the handler, outside its error path, and a failed audit write after a successful write still returns the result, because the write already happened. A resource carries a scope like a tool. A denied read and a successful read each write an audit row; a read whose handler throws writes none.

### Telemetry

PostHog is an observer. The app gets a telemetry sink through its options, like every other dependency, and nothing reads `process.env` at import. A sink failure is caught and logged as a warning, so a PostHog outage never fails a tool call or a response. The wrapper is also the only path to the console for an exception: it logs the scrubbed error, so Vercel logs see `[email]` where PostHog does, and the `no-console` lint rule refuses a `console.error` anywhere in the tree. The flush runs after the response through `waitUntil` with a two second timeout, so a slow PostHog adds no latency for the coach. Every event names the coach by the sha256 of the subject, and an exception reaches PostHog with every email in its message and stack replaced by `[email]`, so the email stays in the audit rows. The hash is unsalted, so a person with PostHog access can confirm a guessed email; an HMAC with a server secret closes that if it matters. A failed audit write, a failed replay lookup and a handler throw each send an exception, because the MCP SDK turns them into an error result that never reaches onError. The PostHog and OTLP clients each time out at two seconds. The logs go through an OTLP `LoggerProvider` alone, without the OTEL Node SDK, so no global instrumentation starts.

The per-tool path lives in `invokeTool` in src/mcp/invoke.ts: the scope check, the idempotency replay, the audit row and the telemetry event. `createMcpHandler` only registers tools and resources.

A docs search that spans several collections answers from the collections that answered. A collection the coach cannot open answers as empty, because Drive sharing splits the collections. A collection that fails for another reason appears in `failed` with a fixed retry reason and never the Drive text, and `partial` is true when a collection failed or Drive reported an incomplete search. The search throws only when every collection fails.

