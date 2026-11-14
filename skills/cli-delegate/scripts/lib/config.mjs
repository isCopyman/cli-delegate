import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { normalizeCli } from "./backends.mjs"
import { win32FromHostPath } from "./paths.mjs"
import { homeDir } from "./state.mjs"

export class ConfigError extends Error {}

const ALIAS_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/

export function emptyConfig() {
  return { claude: { settings: {} } }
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

function resolveSettingsPath(raw) {
  return path.resolve(win32FromHostPath(String(raw).trim()))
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

function normalizeSettingsMap(raw) {
  const settings = {}
  if (typeof raw === "string" && raw.trim()) {
    // Old single-path shape: keep the file findable under a name.
    settings.default = resolveSettingsPath(raw)
    return settings
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return settings
  for (const [name, item] of Object.entries(raw)) {
    if (name.startsWith("_")) continue
    if (!isSettingsAlias(name)) continue
    if (item == null || item === "" || item === "null") continue
    if (typeof item === "string" && item.trim()) {
      settings[name] = resolveSettingsPath(item)
    }
  }
  return settings
}

export function normalizeConfig(raw) {
  const src = stripComments(raw && typeof raw === "object" ? raw : {})
  return { claude: { settings: normalizeSettingsMap(src.claude?.settings) } }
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
  return normalizeConfig(parsed)
}

export function saveConfig(config, env = process.env) {
  const file = configPath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const normalized = normalizeConfig(config)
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
  if (raw === "claude.settings") return { kind: "map" }
  const match = raw.match(/^claude\.settings\.([^.]+)$/)
  if (match) {
    assertAlias(match[1])
    return { kind: "alias", name: match[1] }
  }
  throw new ConfigError(
    `Unknown config key '${key}'. Use claude.settings or claude.settings.<name>.`
  )
}

export function getConfigValue(config, key) {
  const spec = parseKey(key)
  const settings = config.claude?.settings || {}
  if (spec.kind === "map") return settings
  return settings[spec.name] ?? null
}

export function setConfigValue(config, key, rawValue) {
  const spec = parseKey(key)
  if (!config.claude) config.claude = { settings: {} }
  if (!config.claude.settings || typeof config.claude.settings !== "object") {
    config.claude.settings = {}
  }
  if (spec.kind === "map") {
    throw new ConfigError(
      "Set a named link: config set claude.settings.cpa <path> (or another name)."
    )
  }
  const trimmed = rawValue == null ? "" : String(rawValue).trim()
  if (!trimmed || trimmed === "null") {
    delete config.claude.settings[spec.name]
    return null
  }
  if (!looksLikeSettingsPath(trimmed) && !path.isAbsolute(trimmed)) {
    throw new ConfigError(
      `claude.settings.${spec.name} must be a JSON file path, not '${trimmed}'.`
    )
  }
  const value = resolveSettingsPath(trimmed)
  config.claude.settings[spec.name] = value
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
