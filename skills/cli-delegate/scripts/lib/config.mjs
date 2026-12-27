import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { normalizeCli } from "./backends.mjs"
import { win32FromHostPath } from "./paths.mjs"
import { homeDir } from "./state.mjs"

export class ConfigError extends Error {}

const ALIAS_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/

/** The folder variable that decides which login a CLI uses. */
const ACCOUNT_HOME = { codex: "CODEX_HOME" }

export function emptyConfig() {
  return { claude: { settings: {} }, codex: { accounts: {} } }
}

export function configPath(env = process.env) {
  return path.join(homeDir(env), "config.json")
}

export function exampleConfigPath() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "config.example.json")
}

export function looksLikeSettingsPath(value) {
  const raw = String(value ?? "").trim()
  if (!raw) return false
  return /[\\/]/.test(raw) || /^[a-zA-Z]:/.test(raw) || /\.json$/i.test(raw)
}

export function isSettingsAlias(value) {
  return ALIAS_RE.test(String(value ?? "").trim())
}

function assertAlias(name) {
  if (!isSettingsAlias(name)) {
    throw new ConfigError(
      `Invalid settings name '${name}'. Use letters, digits, _ or - (e.g. cpa, official).`
    )
  }
}

function resolveSettingsPath(raw, base = process.cwd()) {
  return path.resolve(base, win32FromHostPath(String(raw).trim(), process.platform, base))
}

function stripComments(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith("_")) continue
    out[key] = stripComments(item)
  }
  return out
}

function normalizeSettingsMap(raw, base) {
  const settings = {}
  if (typeof raw === "string" && raw.trim()) {
    // Old single-path shape: keep the file findable under a name.
    settings.default = resolveSettingsPath(raw, base)
    return settings
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings
  for (const [name, item] of Object.entries(raw)) {
    if (name.startsWith("_")) continue
    if (!isSettingsAlias(name)) continue
    if (item == null || item === "" || item === "null") continue
    if (typeof item === "string" && item.trim()) {
      settings[name] = resolveSettingsPath(item, base)
    }
  }
  return settings
}

export function normalizeConfig(raw, accountBase) {
  const src = stripComments(raw && typeof raw === "object" ? raw : {})
  const codex = { accounts: normalizeSettingsMap(src.codex?.accounts, accountBase) }
  if (typeof src.codex?.fast === "boolean") codex.fast = src.codex.fast
  if (typeof src.codex?.effort === "string" && src.codex.effort.trim()) codex.effort = src.codex.effort.trim()
  return {
    claude: { settings: normalizeSettingsMap(src.claude?.settings) },
    codex,
  }
}

export function loadConfig(env = process.env) {
  const file = configPath(env)
  let raw
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (error) {
    if (error && error.code === "ENOENT") return emptyConfig()
    throw new ConfigError(`Cannot read ${file}: ${error.message}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${error.message}`)
  }
  return normalizeConfig(parsed, path.dirname(file))
}

export function saveConfig(config, env = process.env) {
  const file = configPath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const normalized = normalizeConfig(config, path.dirname(file))
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, "utf8")
  return file
}

export function knownConfigKeys(config) {
  const keys = ["claude.settings"]
  const settings = config?.claude?.settings
  if (settings && typeof settings === "object") {
    for (const name of Object.keys(settings).sort()) {
      keys.push(`claude.settings.${name}`)
    }
  }
  keys.push("codex.accounts")
  for (const name of Object.keys(config?.codex?.accounts || {}).sort()) {
    keys.push(`codex.accounts.${name}`)
  }
  keys.push("codex.fast", "codex.effort")
  return keys
}

export function probeClaudeSettings(config) {
  const probe = {}
  const settings = config?.claude?.settings || {}
  for (const [name, file] of Object.entries(settings)) {
    probe[name] = { path: file, exists: Boolean(file && fs.existsSync(file)) }
  }
  return probe
}

function parseKey(key) {
  const raw = String(key ?? "").trim()
  if (raw === "codex.fast" || raw === "codex.effort") return { kind: "default", name: raw.split(".")[1] }
  const match = raw.match(/^(claude\.settings|codex\.accounts)(?:\.([^.]+))?$/)
  if (match) {
    const [, table, name] = match
    if (name === undefined) return { kind: "map", table }
    assertAlias(name)
    return { kind: "alias", table, name }
  }
  throw new ConfigError(
    `Unknown config key '${key}'. Use claude.settings.<name>, codex.accounts.<name>, codex.fast or codex.effort.`
  )
}

function tableOf(config, table) {
  const [cli, key] = table.split(".")
  config[cli] ||= {}
  if (!config[cli][key] || typeof config[cli][key] !== "object") config[cli][key] = {}
  return config[cli][key]
}

export function getConfigValue(config, key) {
  const spec = parseKey(key)
  if (spec.kind === "default") return config.codex?.[spec.name] ?? null
  const table = tableOf(config, spec.table)
  if (spec.kind === "map") return table
  return table[spec.name] ?? null
}

export function setConfigValue(config, key, rawValue) {
  const spec = parseKey(key)
  if (spec.kind === "map") {
    throw new ConfigError(`Set a named link: config set ${spec.table}.<name> <path>.`)
  }
  const table = spec.kind === "default" ? (config.codex ||= {}) : tableOf(config, spec.table)
  const trimmed = rawValue == null ? "" : String(rawValue).trim()
  if (!trimmed || trimmed === "null") {
    delete table[spec.name]
    return null
  }
  if (spec.kind === "default") {
    if (spec.name === "fast" && !["true", "false"].includes(trimmed)) {
      throw new ConfigError("codex.fast takes true or false.")
    }
    table[spec.name] = spec.name === "fast" ? trimmed === "true" : trimmed
    return table[spec.name]
  }
  if (!looksLikeSettingsPath(trimmed) && !path.isAbsolute(trimmed)) {
    throw new ConfigError(
      `${spec.table}.${spec.name} must be a path, not '${trimmed}'.`
    )
  }
  const value = resolveSettingsPath(trimmed)
  table[spec.name] = value
  return value
}

function requireSettingsFile(file, label, env) {
  if (fs.existsSync(file)) return
  throw new ConfigError(
    `${label} file not found: ${file} (from ${configPath(env)})`
  )
}

/**
 * Resolve `--settings` for Claude only. Omit the flag → leave Claude's own
 * default layers alone. A flag value is either a stored name or a file path.
 * Flags that are already a path are not replaced by config.
 */
export function applyUserConfig(options, env = process.env) {
  const config = loadConfig(env)
  const applied = []
  options.configPath = configPath(env)
  options.configApplied = applied
  if (normalizeCli(options.cli) === "codex") {
    for (const key of ["fast", "effort"]) {
      if (options[key] === undefined && config.codex[key] !== undefined) {
        options[key] = config.codex[key]
        applied.push(`codex.${key}`)
      }
    }
  }
  if (normalizeCli(options.cli) !== "claude") return config

  const requested = options.settings == null ? "" : String(options.settings).trim()
  if (!requested) return config

  const settings = config.claude?.settings || {}
  if (!looksLikeSettingsPath(requested) && isSettingsAlias(requested)) {
    if (!Object.prototype.hasOwnProperty.call(settings, requested)) {
      const known = Object.keys(settings)
      throw new ConfigError(
        known.length
          ? `Unknown settings name '${requested}'. Known: ${known.join(", ")}`
          : `Unknown settings name '${requested}'. Store it first: config set claude.settings.${requested} <path>`
      )
    }
    const file = settings[requested]
    requireSettingsFile(file, `claude.settings.${requested}`, env)
    options.settings = file
    applied.push(`claude.settings.${requested}`)
    return config
  }

  const file = resolveSettingsPath(requested)
  requireSettingsFile(file, "--settings", env)
  options.settings = file
  return config
}

/**
 * `--account <name>`: run the child on another login. Every login has its own
 * folder; the folder is used where it is and never copied, because a vendor
 * revokes a login that two folders renew.
 */
export function accountEnv(cli, account, env = process.env) {
  if (!account) return env
  const variable = ACCOUNT_HOME[cli]
  if (!variable) throw new ConfigError(`--account is for ${Object.keys(ACCOUNT_HOME).join(", ")}, not ${cli}.`)
  const accounts = loadConfig(env)[cli]?.accounts || {}
  const known = Object.keys(accounts)
  if (!Object.hasOwn(accounts, account)) {
    throw new ConfigError(
      known.length
        ? `Unknown account '${account}'. Known: ${known.join(", ")}`
        : `Unknown account '${account}'. Store its folder first: config set ${cli}.accounts.${account} <folder>`
    )
  }
  const folder = accounts[account]
  if (!fs.existsSync(path.join(folder, "auth.json"))) {
    throw new ConfigError(`${cli}.accounts.${account}: no login in ${folder}. Sign in there with ${variable} set to it.`)
  }
  return { ...env, [variable]: folder }
}
