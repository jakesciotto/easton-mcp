## 0.1.0 - unreleased

- Security: dynamic client registration stores only client_name, redirect_uris, the supported grant_types and scope, each under a cap, and refuses a field over its cap.
- Security: a tool, resource or docs_read name that fails inside the server answers a fixed message or a public Drive reason; Google and state project error text goes only to the audit row. Unhandled errors reach the Vercel log through the scrub wrapper.
- Security: the server refuses to boot outside local development when a Google directory value is missing, instead of resolving every sign in to the `*` grants without a word.
- Coherence moved from @danilocampos/coherence 0.37.1 to @posthog/coherence 1.8.0: specs rewritten in the 1.x bullet grammar, the why prose moved to docs/design.md, the 0.37 journal archived under .coherence/archive-0.37, CI runs spec --check and the chokepoint run.
- Skeleton: Hono app, health route, adapter types, CI and coherence gates.
