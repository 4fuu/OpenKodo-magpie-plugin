import assert from "node:assert/strict"
import test from "node:test"

import * as core from "../index.mjs"
import * as v1Module from "../v1.mjs"
import * as v2Module from "../v2.mjs"

const v1Plugin = v1Module.default
const v2 = v2Module.default
const { authOfValue, credentialOf, setup, wrapFetch } = v2Module

const ICON = "https://openkodo.ai/openkodo-logo.svg"
const BASE = "https://api.openkodo.ai/v1"
const WEBSITE = "https://openkodo.ai"
const PLACEHOLDER = "opencode2-v1-key"

const readPkg = async () => {
  const { readFile } = await import("node:fs/promises")
  return JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
}

const waitFor = async (condition, message = "condition not met", timeout = 1000) => {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const stubFetch = (t, liveModels, usage = { plan: "Go", email: "go@example.com" }) => {
  const fetched = []
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (url, init) => {
    const href = String(url)
    fetched.push({ url: href, init })
    if (href.includes("/api/plugin/usage")) {
      return { ok: true, status: 200, json: async () => structuredClone(usage) }
    }
    return { ok: true, status: 200, json: async () => structuredClone(liveModels) }
  }
  return fetched
}

const stubLiveCatalog = (t) =>
  stubFetch(t, {
    models: [
      {
        code: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        context_window: 1_000_000,
        max_output: 65_536,
      },
    ],
  })

const providerEditor = (captured) => ({
  add: (input) => {
    captured.added = input
  },
  update: (id, fn) => {
    const existing = { id, ...(captured.added?.info ?? {}), models: captured.added?.models }
    fn(existing)
    captured.updated = existing
  },
  get: () => (captured.added ? { provider: captured.added.info, models: captured.added.models } : undefined),
  models: {
    set: (id, models) => {
      captured.modelsSet = models
    },
  },
})

// A fake OpenCode 2.x host with the surfaces the community plugins' shared
// adapter uses: integration connection + transform, provider transform/reload,
// aisdk.hook, model.reload and credential events.
const fake2xHost = (initialKey, captured, options = {}) => {
  let key = initialKey
  let providerCallback = null
  let waiter = null
  const queue = []
  const host = {
    integration: {
      connection: {
        active: async (id) => {
          captured.activeID = id
          return key ? { type: "credential", id: "conn-1", label: "key" } : undefined
        },
        resolve: async () => (key ? { type: "key", key } : { type: "key", key: "" }),
      },
      transform: async (callback) => {
        captured.integration ??= { id: "openkodo", name: "openkodo" }
        callback({
          update: (id, fn) => {
            captured.integration = captured.integration ?? { id, name: "openkodo" }
            fn?.(captured.integration)
          },
          method: {
            update: (input) => {
              captured.method = input
            },
          },
        })
      },
    },
    provider: {
      transform: async (callback) => {
        providerCallback = callback
        callback(providerEditor(captured))
      },
      reload: async () => {
        captured.reloads = (captured.reloads ?? 0) + 1
        if (providerCallback) providerCallback(providerEditor(captured))
      },
    },
    model: {
      reload: async () => {
        captured.modelReloads = (captured.modelReloads ?? 0) + 1
      },
    },
    aisdk: {
      hook: async (name, callback, hookOptions) => {
        captured.hookName = name
        captured.hookOptions = hookOptions
        captured.sdkCallback = callback
      },
    },
    event: {
      subscribe: (subscribeOptions) => {
        captured.eventTypes = subscribeOptions?.types
        return {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              if (!queue.length) await new Promise((resolve) => (waiter = resolve))
              while (queue.length) yield queue.shift()
            }
          },
        }
      },
    },
  }
  if (options.legacySdk) {
    host.aisdk = {
      sdk: async (callback) => {
        captured.sdkCallback = callback
      },
    }
  }
  captured.setKey = (value) => {
    key = value
  }
  captured.emit = (event) => {
    queue.push(event)
    waiter?.()
    waiter = null
  }
  return host
}

test("1.x entry exports the plugin factory", () => {
  assert.equal(typeof v1Module.OpenKodoAuthPlugin, "function")
  assert.equal(typeof v1Plugin, "function")
  assert.equal(v1Plugin, core.OpenKodoAuthPlugin)
})

test("2.x entry declares the default { id, setup } shape", () => {
  assert.equal(v2.id, "openkodo")
  assert.equal(typeof v2.setup, "function")
  assert.equal(v2.setup, setup)
})

test("package.json exports the 1.x server entry and keeps magpie identity", async () => {
  const pkg = await readPkg()
  assert.equal(pkg.name, "openkodo")
  assert.equal(pkg.magpie.name, "OpenKodo")
  assert.equal(pkg.exports["."], "./v2.mjs")
  assert.equal(pkg.exports["./plugin"], "./v1.mjs")
  assert.equal(pkg.exports["./server"], "./v1.mjs")
  assert.equal(pkg.magpie.icon, ICON)
})

test("icon and website metadata agree across package, 1.x and 2.x", async () => {
  const plugin = await core.OpenKodoAuthPlugin()
  assert.equal(plugin.auth.icon, ICON)
  assert.equal(plugin.auth.website, WEBSITE)
  const cfg = { provider: {} }
  await plugin.config(cfg)
  assert.equal(cfg.provider.openkodo.icon, ICON)
  assert.equal(cfg.provider.openkodo.website, WEBSITE)
  const pkg = await readPkg()
  assert.equal(pkg.magpie.icon, plugin.auth.icon)
})

test("2.x setup publishes a provider and registers the sign-in method", async (t) => {
  stubLiveCatalog(t)
  const captured = {}
  const host = fake2xHost("ok_live_test", captured)
  const stop = await setup(host)
  assert.equal(typeof stop, "function")
  await waitFor(() => captured.added?.models?.[0]?.id === "deepseek-v4.1-flash", "live models were not published")
  assert.equal(captured.activeID, "openkodo")
  const added = captured.added
  assert.equal(added.info.id, "openkodo")
  assert.equal(added.info.integrationID, "openkodo")
  assert.equal(added.info.name, "OpenKodo")
  assert.equal(added.info.activation, "auto")
  assert.equal(added.info.package, "aisdk:@ai-sdk/openai-compatible@2.0.41")
  assert.equal(added.info["settings"].baseURL, BASE)
  assert.ok(Array.isArray(added.models))
  assert.equal(added.models[0].providerID, "openkodo")
  assert.equal(added.models[0].modelID, "deepseek-v4.1-flash")
  assert.equal(captured.integration.name, "OpenKodo")
  assert.equal(captured.method.integrationID, "openkodo")
  assert.equal(captured.method.method.type, "oauth")
  assert.equal(captured.method.method.label, "OpenKodo API key")
  assert.equal(captured.method.method.form[0].key, "apiKey")
  assert.equal(captured.hookName, "sdk")
  assert.deepEqual(captured.hookOptions, { providerID: "openkodo" })
  assert.deepEqual(captured.eventTypes, ["credential.switched", "credential.updated"])
  stop()
})

test("2.x sign-in turns a validated key into a credential and back", async (t) => {
  const fetched = stubLiveCatalog(t)
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured))
  const login = await captured.method.authorize({ apiKey: "ok_live_test" })
  assert.equal(login.mode, "auto")
  const credential = await login.callback
  assert.equal(credential.type, "oauth")
  assert.equal(credential.methodID, "v1-0")
  assert.equal(credential.access, "ok_live_test")
  assert.deepEqual(authOfValue(credential), {
    type: "api",
    key: "ok_live_test",
    metadata: { plan: "Go", email: "go@example.com" },
  })
  assert.ok(fetched.some((call) => call.url.includes("/api/plugin/usage")))
  assert.equal(fetched.find((call) => call.url.includes("/api/plugin/usage")).init.headers.Authorization, "Bearer ok_live_test")
  assert.throws(() => credentialOf("v1-0", { type: "failed", error: "nope" }), /nope/)
})

test("2.x requests carry the current credential and never a removed one", async (t) => {
  stubLiveCatalog(t)
  const fetched = []
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = async (url, init) => {
    fetched.push({ url: String(url), init })
    return { ok: true, status: 200, json: async () => ({ models: [] }) }
  }
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured))
  const event = { model: { providerID: "openkodo" }, options: {} }
  await captured.sdkCallback(event)
  assert.equal(event.options.baseURL, BASE)
  assert.equal(event.options.apiKey, PLACEHOLDER)
  assert.equal(typeof event.options.fetch, "function")
  await event.options.fetch(`${BASE}/chat/completions`, { headers: { authorization: `Bearer ${PLACEHOLDER}` } })
  assert.equal(fetched.at(-1).init.headers.get("authorization"), "Bearer ok_live_test")

  captured.setKey("")
  captured.emit({ type: "credential.updated" })
  await waitFor(() => captured.reloads > 0, "credential removal did not refresh the provider")
  await event.options.fetch(`${BASE}/chat/completions`, { headers: { authorization: `Bearer ${PLACEHOLDER}` } })
  assert.equal(fetched.at(-1).init.headers.get("authorization"), null)
})

test("2.x requests ignore other providers", async (t) => {
  stubLiveCatalog(t)
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured))
  const foreign = { model: { providerID: "anthropic" }, options: {} }
  await captured.sdkCallback(foreign)
  assert.deepEqual(foreign.options, {})
})

test("2.x setup falls back to the older aisdk.sdk surface", async (t) => {
  stubLiveCatalog(t)
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured, { legacySdk: true }))
  const event = { model: { providerID: "openkodo" }, options: {} }
  await captured.sdkCallback(event)
  assert.equal(event.options.apiKey, PLACEHOLDER)
  assert.equal(typeof event.options.fetch, "function")
})

test("2.x setup does not mix the offline FALLBACK into the live catalog", async (t) => {
  stubLiveCatalog(t)
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured))
  await waitFor(() => captured.added?.models?.[0]?.id === "deepseek-v4.1-flash")
  const ids = captured.added.models.map((m) => m.id)
  assert.deepEqual(ids, ["deepseek-v4.1-flash"])
  assert.ok(!ids.includes("glm-5.3"), "offline FALLBACK model leaked into the live catalog")
})

test("2.x setup publishes the bundled catalog before the live read completes", async (t) => {
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  globalThis.fetch = () => new Promise(() => {})
  const captured = {}
  await setup(fake2xHost("ok_live_test", captured))
  assert.ok(captured.added.models.length > 0, "host startup waited for the live catalog")
  assert.ok(captured.added.models.some((m) => m.id === "glm-5.3"))
})

test("2.x credential switch refreshes the account's models", async (t) => {
  const live = {
    models: [{ code: "first-model", name: "First", context_window: 100_000, max_output: 10_000 }],
  }
  stubFetch(t, live)
  const captured = {}
  await setup(fake2xHost("ok_live_first", captured))
  await waitFor(() => captured.added?.models?.[0]?.id === "first-model")
  captured.setKey("ok_live_second")
  captured.emit({ type: "credential.switched", data: { integrationID: "openkodo" } })
  await waitFor(() => captured.modelReloads > 1, "credential switch did not reload models")
  assert.ok(captured.reloads >= 2)
})

test("wrapFetch replaces the placeholder and leaves foreign headers alone", async () => {
  const seen = []
  const wrapped = wrapFetch(
    async (url, init) => {
      seen.push({ url, headers: init.headers })
      return { ok: true }
    },
    BASE,
    async () => ({ baseURL: BASE, key: "secret" }),
  )
  await wrapped(`${BASE}/chat/completions`, {
    headers: { authorization: "Bearer opencode2-v1-key", "x-other": "1" },
  })
  assert.equal(seen[0].headers.get("authorization"), "Bearer secret")
  assert.equal(seen[0].headers.get("x-other"), "1")
})

test("package.json names the plugin OpenKodo for magpie", async () => {
  const pkg = await readPkg()
  assert.equal(pkg.name, "openkodo")
  assert.equal(pkg.magpie.name, "OpenKodo")
})
