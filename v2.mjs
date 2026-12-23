// OpenCode 2.x face of the OpenKodo provider plugin.
//
// OpenCode 2.x loads the package's exports["."] and wants its default to be
// { id, setup(ctx) }. The 1.x hooks in ./index.mjs are adapted to the 2.x
// surface the way the community plugins' shared opencode2 adapter does:
//
//   - ctx.integration.connection.active(id) / .resolve(connection)
//         read the credential the user stored for this integration.
//   - ctx.integration.transform(draft => draft.method.update(...))
//         registers the API-key sign-in method with the host.
//   - ctx.provider.transform(editor => editor.add({ info, models }))
//         publishes the provider and its model catalog.
//   - ctx.aisdk.hook("sdk", (event) => ...) (or the older ctx.aisdk.sdk)
//         routes requests through the active credential at request time.
//   - ctx.event.subscribe(...) re-reads the account's models after a sign-in,
//     sign-out or credential switch, then reloads the provider.
//
// Setup publishes the bundled catalog and returns; the account's own list is
// read in the background so an unreachable vendor never stalls the host.

import * as v1 from "./index.mjs"

const ID = "openkodo"
const NAME = "OpenKodo"
const BASE = "https://api.openkodo.ai/v1"
const PACKAGE = "@ai-sdk/openai-compatible"
const PLACEHOLDER = "opencode2-v1-key"

const isRecord = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))
const record = (value) => (isRecord(value) ? value : {})
const strings = (value) =>
  Object.fromEntries(Object.entries(record(value)).filter(([, v]) => typeof v === "string"))
const nonEmpty = (value) => (Object.keys(value).length ? value : undefined)
const int = (value, fallback = 0) => {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n >= 0 ? n : fallback
}
const money = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0)
const keyOf = (auth) => String(auth?.key ?? auth?.access ?? "").trim()
const connKey = (connection) =>
  !connection ? "" : connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`

const packageOf = (npm) => {
  const name = npm || PACKAGE
  if (name === PACKAGE) return "aisdk:@ai-sdk/openai-compatible@2.0.41"
  if (/^@ai-sdk\/[^/@]+$/.test(name)) return `aisdk:${name}@ai-v6`
  return `aisdk:${name}`
}

// ---- credentials ---------------------------------------------------------

const v1Saved = (result) => {
  const { type: _type, provider: _provider, ...rest } = result
  return "key" in result ? { type: "api", ...rest } : { type: "oauth", ...rest }
}

// credentialOf is a 1.x sign-in success as a 2.x credential. The 1.x auth is
// kept in metadata so authOfValue can hand it back to the 1.x hooks unchanged.
export function credentialOf(methodID, result) {
  if (!result || result.type !== "success") {
    throw new Error(result?.error || result?.message || "the sign-in failed")
  }
  const saved = v1Saved(result)
  const api = saved.type === "api"
  return {
    type: "oauth",
    methodID,
    access: String(api ? saved.key ?? "" : saved.access ?? ""),
    refresh: String(saved.refresh ?? ""),
    expires: int(saved.expires),
    metadata: { v1: saved },
  }
}

export function authOfValue(value) {
  if (!value) return null
  if (value.type === "oauth") {
    const saved = record(value.metadata).v1
    if (isRecord(saved)) return saved
    return { type: "oauth", access: value.access, refresh: value.refresh, expires: value.expires }
  }
  if (value.type === "key") {
    const metadata = isRecord(value.metadata) && Object.keys(value.metadata).length
      ? { metadata: value.metadata }
      : {}
    return { type: "api", key: value.key, ...metadata }
  }
  if (value.key || value.access) return { type: "api", key: value.key ?? value.access }
  return null
}

// ---- models --------------------------------------------------------------

// modelOf is one of the 1.x model records as a 2.x Model.Info.
const modelOf = (key, model) => {
  const caps = record(model.capabilities)
  const input = Object.entries(record(caps.input))
    .filter(([, on]) => on)
    .map(([name]) => name)
  const output = Object.entries(record(caps.output))
    .filter(([, on]) => on)
    .map(([name]) => name)
  const cost = record(model.cost)
  const cache = record(cost.cache)
  const variants = Object.entries(record(model.variants))
    .filter(([, value]) => !record(value).disabled)
    .map(([id, value]) => {
      const { disabled: _disabled, ...rest } = record(value)
      return nonEmpty(rest) ? { id, settings: rest } : { id }
    })
  const context = int(model.limit?.context ?? model.context, 1_000_000) || 1_000_000
  const outputLimit = int(model.limit?.output ?? model.output, 131_072) || 131_072
  const inputLimit = int(model.limit?.input ?? context, context) || context
  const out = {
    id: key,
    modelID: String(model.api?.id ?? key),
    providerID: ID,
    name: String(model.name ?? key),
    capabilities: {
      tools: caps.toolcall ?? model.tool_call ?? true,
      input: input.length ? input : ["text"],
      output: output.length ? output : ["text"],
      ...(typeof (caps.temperature ?? model.temperature) === "boolean"
        ? { temperature: caps.temperature ?? model.temperature }
        : {}),
    },
    variants,
    time: { released: Date.parse(model.release_date ?? "") || 0 },
    cost: [{
      input: money(cost.input),
      output: money(cost.output),
      cache: { read: money(cache.read), write: money(cache.write) },
    }],
    status: "active",
    enabled: true,
    limit: {
      context,
      output: outputLimit,
      ...(inputLimit !== context ? { input: inputLimit } : {}),
    },
  }
  const npm = model.api?.npm
  if (npm && npm !== PACKAGE) out.package = packageOf(npm)
  const url = model.api?.url
  if (url && url !== BASE) out.settings = { baseURL: String(url) }
  return out
}

const modelList = (models) =>
  Object.entries(record(models))
    .filter(([, model]) => isRecord(model))
    .map(([key, model]) => modelOf(key, model))

const buildProviderInfo = (baseURL) => ({
  id: ID,
  integrationID: ID,
  name: NAME,
  activation: "auto",
  package: packageOf(PACKAGE),
  settings: { baseURL: baseURL || BASE },
})

// ---- requests ------------------------------------------------------------

const urlOf = (input) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? String(input)

const trimSlash = (value) => String(value ?? "").replace(/\/+$/, "")

// wrapFetch sends each request the SDK made with this account's current
// credential and loader options, replacing the placeholder key. Reading the
// credential at request time keeps a removed or switched account from sending
// an old key.
export function wrapFetch(next, fromBase, options) {
  return async (input, init = {}) => {
    const o = await options()
    let url = urlOf(input)
    const from = trimSlash(fromBase)
    const to = o.baseURL ? trimSlash(o.baseURL) : ""
    if (from && to && from !== to && url.startsWith(from)) url = to + url.slice(from.length)
    const req = input instanceof Request ? input : null
    const headers = new Headers(init.headers ?? (req ? req.headers : undefined))
    for (const [name, value] of [...headers.entries()]) {
      if (!value.includes(PLACEHOLDER)) continue
      if (o.key) headers.set(name, value.replaceAll(PLACEHOLDER, o.key))
      else headers.delete(name)
    }
    for (const [name, value] of Object.entries(strings(o.headers))) headers.set(name, value)
    const send = typeof o.fetch === "function" ? o.fetch : next ?? fetch
    if (req) {
      const method = init.method ?? req.method
      const body = init.body !== undefined
        ? init.body
        : method === "GET" || method === "HEAD"
          ? undefined
          : await req.text()
      return send(url, { ...init, method, headers, body, signal: init.signal ?? req.signal })
    }
    return send(url, { ...init, headers })
  }
}

const fieldsOf = (prompts) => {
  const out = []
  for (const prompt of prompts ?? []) {
    if (!prompt?.key) continue
    const field = { key: String(prompt.key), type: "string", title: String(prompt.message ?? prompt.key) }
    if (prompt.placeholder) field.placeholder = String(prompt.placeholder)
    if (!prompt.condition && prompt.required !== false) field.required = true
    out.push(field)
  }
  return out.length ? out : undefined
}

export async function setup(ctx) {
  ctx ??= {}
  const plugin = await (v1.OpenKodoAuthPlugin ?? v1.default)()
  const hooks = plugin ?? {}
  const cfg = { provider: {} }
  try {
    await hooks.config?.(cfg)
  } catch {}
  const providerConfig = record(cfg.provider?.[ID])
  const configModels = record(providerConfig.models)
  const live = { on: true }
  const wrapped = new WeakSet()

  const providerOf = () => ({
    id: ID,
    name: String(providerConfig.name ?? NAME),
    source: "config",
    env: [],
    options: record(providerConfig.options),
    models: configModels,
  })

  const getAuth = async () => {
    const active = ctx?.integration?.connection?.active
    if (typeof active !== "function") return undefined
    let connection
    try {
      connection = await active(ID)
    } catch {
      return undefined
    }
    if (!connection) return undefined
    let value
    try {
      value = await ctx.integration.connection.resolve(connection)
    } catch {
      return undefined
    }
    return authOfValue(value) ?? undefined
  }

  const loaderOptions = async () => {
    const auth = await getAuth()
    if (!auth) return {}
    const key = keyOf(auth)
    try {
      if (typeof hooks.auth?.loader === "function") {
        const o = record(await hooks.auth.loader(async () => auth))
        return {
          baseURL: typeof o.baseURL === "string" ? o.baseURL : BASE,
          key: typeof o.apiKey === "string" && o.apiKey ? o.apiKey : key,
          headers: strings(o.headers),
          fetch: typeof o.fetch === "function" ? o.fetch : undefined,
        }
      }
    } catch {}
    return { baseURL: BASE, key }
  }

  // ---- provider catalog --------------------------------------------------

  let currentModels = null
  let activeConnection

  const registerProvider = async () => {
    const transform = typeof ctx?.provider?.transform === "function"
      ? ctx.provider.transform
      : typeof ctx?.catalog?.transform === "function"
        ? ctx.catalog.transform
        : null
    if (!transform) return
    try {
      await transform((editor) => {
        const info = buildProviderInfo(BASE)
        const models = currentModels ? modelList(currentModels) : modelList(configModels)
        if (typeof editor?.add === "function") {
          editor.add({
            info,
            models,
            ...(activeConnection ? { sourceConnection: activeConnection } : {}),
          })
          return
        }
        if (typeof editor?.update === "function") {
          editor.update(ID, (existing) => {
            Object.assign(existing, info, { models: existing?.models ?? models })
          })
          if (typeof editor?.models?.set === "function") editor.models.set(ID, models)
        }
      })
    } catch (e) {
      console.error(ID + ": provider setup failed: " + (e?.message ?? e))
    }
  }

  // ---- sign-in method ----------------------------------------------------

  const registerKeyMethod = async () => {
    const method = hooks.auth?.methods?.[0]
    if (!method || typeof ctx?.integration?.transform !== "function") return
    const form = fieldsOf(method.prompts)
    const label = String(method.label ?? "OpenKodo API key")
    const methodID = "v1-0"
    try {
      await ctx.integration.transform((editor) => {
        try {
          editor?.update?.(ID, (integration) => {
            if (integration && (!integration.name || integration.name === ID)) integration.name = NAME
          })
        } catch {}
        if (typeof method.authorize !== "function") {
          editor?.method?.update?.({
            integrationID: ID,
            method: { type: "key", label, ...(form ? { form } : {}) },
          })
          return
        }
        editor?.method?.update?.({
          integrationID: ID,
          method: { id: methodID, type: "oauth", label, ...(form ? { form } : {}) },
          async authorize(answer) {
            const inputs = Object.fromEntries(
              Object.entries(record(answer)).map(([key, value]) => [key, String(value)]),
            )
            const result = await method.authorize(inputs)
            return {
              url: "",
              instructions: "",
              mode: "auto",
              callback: Promise.resolve().then(() => credentialOf(methodID, result)),
            }
          },
        })
      })
    } catch (e) {
      console.error(ID + ": auth method failed: " + (e?.message ?? e))
    }
  }

  // ---- requests ----------------------------------------------------------

  const wireRequests = async () => {
    const handler = (event) => {
      if (event?.model?.providerID && event.model.providerID !== ID) return
      const options = (event.options ??= {})
      if (wrapped.has(options)) return
      wrapped.add(options)
      if (!options.baseURL) options.baseURL = BASE
      options.apiKey = PLACEHOLDER
      options.fetch = wrapFetch(options.fetch, options.baseURL, loaderOptions)
    }
    if (typeof ctx?.aisdk?.hook === "function") {
      try {
        await ctx.aisdk.hook("sdk", handler, { providerID: ID })
        return
      } catch (e) {
        console.error(ID + ": aisdk hook failed: " + (e?.message ?? e))
      }
    }
    if (typeof ctx?.aisdk?.sdk === "function") {
      try {
        await ctx.aisdk.sdk(handler)
      } catch (e) {
        console.error(ID + ": aisdk hook failed: " + (e?.message ?? e))
      }
    }
  }

  // ---- account model refresh ---------------------------------------------

  let lastState = null
  let refreshing = null
  let again = false

  const refresh = () => {
    if (refreshing) {
      again = true
      return refreshing
    }
    refreshing = (async () => {
      try {
        let connection
        try {
          connection = await ctx?.integration?.connection?.active?.(ID)
        } catch {
          connection = undefined
        }
        const auth = connection ? await getAuth() : undefined
        const key = auth ? keyOf(auth) : ""
        const state = connKey(connection) + "\0" + key
        if (state === lastState) return
        lastState = state
        let models = null
        if (auth && key) {
          try {
            const got = await hooks.provider?.models?.(providerOf(), { auth })
            if (isRecord(got) && Object.keys(got).length) models = got
          } catch {}
        }
        let now
        try {
          now = await ctx?.integration?.connection?.active?.(ID)
        } catch {
          now = undefined
        }
        if (connKey(now) !== connKey(connection)) {
          again = true
          return
        }
        currentModels = models
        activeConnection = connection
        try {
          await ctx?.provider?.reload?.()
        } catch {}
        try {
          await ctx?.model?.reload?.()
        } catch {}
      } finally {
        refreshing = null
        if (again && live.on) {
          again = false
          void refresh().catch(() => {})
        }
      }
    })()
    return refreshing
  }

  const watchCredentials = () => {
    if (typeof ctx?.event?.subscribe !== "function") return
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["credential.switched", "credential.updated"],
        })) {
          if (!live.on) return
          if (
            event?.type === "credential.switched" &&
            event?.data?.integrationID &&
            event.data.integrationID !== ID
          ) continue
          await refresh()
        }
      } catch {}
    })()
  }

  // Publish the bundled catalog first, then read the account's live list.
  await registerProvider()
  await registerKeyMethod()
  await wireRequests()
  watchCredentials()
  void refresh().catch(() => {})

  return () => {
    live.on = false
  }
}

export default { id: ID, setup }
