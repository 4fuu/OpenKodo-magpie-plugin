# OpenKodo Magpie Plugin (modified fork)

This repository is an unofficial fork of
[OpenKodo/OpenKodo-magpie-plugin](https://github.com/OpenKodo/OpenKodo-magpie-plugin),
based on version 0.3.7 and maintained at
[4fuu/OpenKodo-magpie-plugin](https://github.com/4fuu/OpenKodo-magpie-plugin).
It adds reliability and host-compatibility fixes on top of the original
OpenCode / magpie provider plugin.

Install this fork from GitHub. The npm package `openkodo` is published from the
original repository and does not contain these changes.

## What changed in this fork

The detailed list is in [CHANGELOG.md](./CHANGELOG.md#unreleased).

- Catalog and usage requests have timeouts, and Node 18 keeps both the
  caller's abort signal and the timeout.
- The OpenCode 2.x adapter follows the shared community plugin conventions:
  it publishes a provider with the `aisdk` package name, registers the
  API-key sign-in as an OAuth credential, uses `aisdk.hook("sdk", ...)` with
  an `aisdk.sdk` fallback, and reads the active credential per request.
- Setup publishes the bundled model catalog immediately and refreshes the
  account's models in the background, including after sign-in, sign-out and
  credential switches. Removing a credential stops the old key from being
  sent.
- The per-model availability cache is bounded, non-numeric prices become
  zero instead of `NaN`, and account descriptors merge object capabilities
  with the public catalog instead of replacing it.

## What it shows

- Plan name and the OpenKodo mark.
- Three windows, shortest first: **5 hours**, **7 days** and the **plan** for
  the month, each as **% used** with the exact time it comes back to 100%.
- The per-model 5-hour request guardrail.
- The real model context window in both `limit.context` and `limit.input`;
  there is no artificial 200k cap.
- Thinking levels for every model that declares them, taken from the
  authenticated `GET /v1/models` descriptor.
- The live catalog from `https://api.openkodo.ai/api/public/models`.

## How the windows work

Each model has a monthly limit: what your whole plan buys if you use only
that model. Using part of one model's limit uses the same share of the plan
for every model, so the card shows shares, not a dollar or credit balance.

The 5-hour and 7-day windows are fixed blocks counted from the start of your
plan period. When a block ends, that window is back to 100%. Percentages are
truncated, never rounded, so a little use never reads 0% and a nearly full
window never reads 100%.

## Install

From this GitHub repository:

```bash
magpie plugin add github:4fuu/OpenKodo-magpie-plugin
magpie plugin login openkodo
```

For OpenCode:

```bash
opencode plugin add github:4fuu/OpenKodo-magpie-plugin
```

In magpie's desktop app, add the repository URL `4fuu/OpenKodo-magpie-plugin`
under Plugins, then sign in to the `openkodo` provider.

## Sign in

Paste an OpenKodo API key from **Console → API keys**. Keys start with
`ok_live_`. The plugin validates the key against
`https://api.openkodo.ai/api/plugin/usage`; it does not store the key itself,
and it never creates keys, changes plans, or spends credits. The host keeps
the sign-in.

## Provider

- Provider id: `openkodo`
- Base URL: `https://api.openkodo.ai/v1`
- SDK: `@ai-sdk/openai-compatible`
- Models: fetched live, with a bundled fallback when the catalog cannot be
  reached. Models the per-model endpoint answers 404 for are dropped; other
  check failures leave the model in the list.

## Compatibility and limits

- Requires Node.js 18 or newer.
- The 1.x entry in `index.mjs` serves magpie and OpenCode 1.x. `v2.mjs` adapts
  the same hooks to the OpenCode 2.x plugin surface.
- `auth.usage` is a magpie hook; OpenCode ignores it.
- The plugin only contacts `api.openkodo.ai` and `openkodo.ai`. Requests and
  the API key are not sent anywhere else.

## Development

```bash
npm test             # unit tests, no network
npm run check:public # release gate: no credentials or private backend details
npm run pack:check   # public-surface check + what would be published
```

The tests stub `fetch`, so they never use a real API key. See
[CONTRIBUTING.md](./CONTRIBUTING.md) for contribution rules and
[PUBLISHING.md](./PUBLISHING.md) for the release gate.

## License

[MIT](./LICENSE)
