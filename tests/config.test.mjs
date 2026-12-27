import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

import { nestedHostBlocked } from "../skills/cli-delegate/scripts/lib/backends.mjs"
import {
  ConfigError,
  applyUserConfig,
  configPath,
  exampleConfigPath,
  getConfigValue,
  knownConfigKeys,
  loadConfig,
  looksLikeSettingsPath,
  normalizeConfig,
  probeClaudeSettings,
  saveConfig,
  setConfigValue,
} from "../skills/cli-delegate/scripts/lib/config.mjs"

const runner = path.resolve("skills/cli-delegate/scripts/cli-delegate.mjs")

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cli-delegate-config-"))
  const env = { ...process.env, CLI_DELEGATE_HOME: home }
  try {
    return fn(home, env)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
}

test("missing config.json is empty, not an error", () => {
  withHome((_home, env) => {
    const config = loadConfig(env)
    assert.deepEqual(config.claude.settings, {})
    assert.equal(fs.existsSync(configPath(env)), false)
  })
})

test("example config parses as an empty named map", () => {
  const raw = JSON.parse(fs.readFileSync(exampleConfigPath(), "utf8"))
  assert.deepEqual(raw.claude.settings, {})
  assert.ok(raw._keys["claude.settings"])
  const config = normalizeConfig(raw)
  assert.deepEqual(config.claude.settings, {})
  assert.equal("_comment" in config, false)
  assert.deepEqual(knownConfigKeys(config), ["claude.settings", "codex.accounts", "codex.fast", "codex.effort"])
})

test("old single-path claude.settings becomes a named link", () => {
  const file = "C:/tmp/settings_CPA.json"
  const config = normalizeConfig({ claude: { settings: file } })
  assert.equal(config.claude.settings.default.replace(/\\/g, "/"), path.resolve(file).replace(/\\/g, "/"))
})

test("invalid JSON is a ConfigError", () => {
  withHome((_home, env) => {
    fs.writeFileSync(configPath(env), "{nope\n")
    assert.throws(() => loadConfig(env), ConfigError)
  })
})

test("set/get named settings links", () => {
  withHome((home, env) => {
    const cpa = path.join(home, "settings_CPA.json")
    const official = path.join(home, "settings.json")
    fs.writeFileSync(cpa, "{}\n")
    fs.writeFileSync(official, "{}\n")
    const config = loadConfig(env)
    assert.equal(setConfigValue(config, "claude.settings.cpa", cpa), path.resolve(cpa))
    assert.equal(
      setConfigValue(config, "claude.settings.official", official),
      path.resolve(official)
    )
    saveConfig(config, env)
    const loaded = loadConfig(env)
    assert.equal(getConfigValue(loaded, "claude.settings.cpa"), path.resolve(cpa))
    assert.equal(getConfigValue(loaded, "claude.settings.official"), path.resolve(official))
    assert.deepEqual(getConfigValue(loaded, "claude.settings"), {
      cpa: path.resolve(cpa),
      official: path.resolve(official),
    })
  })
})

test("set null removes a named link", () => {
  const config = { claude: { settings: { cpa: "C:/tmp/a.json" } } }
  setConfigValue(config, "claude.settings.cpa", "null")
  assert.equal(getConfigValue(config, "claude.settings.cpa"), null)
  assert.deepEqual(getConfigValue(config, "claude.settings"), {})
})

test("setting the whole map at once is rejected", () => {
  assert.throws(
    () => setConfigValue({ claude: { settings: {} } }, "claude.settings", "C:/tmp/a.json"),
    /named link/
  )
})

test("unknown key is rejected", () => {
  assert.throws(
    () => getConfigValue({ claude: { settings: {} } }, "nope"),
    /Unknown config key/
  )
})

test("omitting --settings leaves Claude on its own default", () => {
  withHome((home, env) => {
    const cpa = path.join(home, "settings_CPA.json")
    fs.writeFileSync(cpa, "{}\n")
    const config = loadConfig(env)
    setConfigValue(config, "claude.settings.cpa", cpa)
    saveConfig(config, env)
    const options = { cli: "claude" }
    applyUserConfig(options, env)
    assert.equal(options.settings, undefined)
    assert.deepEqual(options.configApplied, [])
    assert.equal(nestedHostBlocked("claude", options, { CLAUDECODE: "1" }), true)
  })
})

test("applyUserConfig resolves --settings <name> for Claude", () => {
  withHome((home, env) => {
    const cpa = path.join(home, "settings_CPA.json")
    fs.writeFileSync(cpa, "{}\n")
    const config = loadConfig(env)
    setConfigValue(config, "claude.settings.cpa", cpa)
    saveConfig(config, env)
    const options = { cli: "claude", settings: "cpa" }
    applyUserConfig(options, env)
    assert.equal(options.settings, path.resolve(cpa))
    assert.deepEqual(options.configApplied, ["claude.settings.cpa"])
    assert.equal(nestedHostBlocked("claude", options, { CLAUDECODE: "1" }), false)
  })
})

test("applyUserConfig keeps a --settings path and does not pick a stored name", () => {
  withHome((home, env) => {
    const stored = path.join(home, "stored.json")
    const passed = path.join(home, "passed.json")
    fs.writeFileSync(stored, "{}\n")
    fs.writeFileSync(passed, "{}\n")
    const config = loadConfig(env)
    setConfigValue(config, "claude.settings.cpa", stored)
    saveConfig(config, env)
    const options = { cli: "claude", settings: passed }
    applyUserConfig(options, env)
    assert.equal(options.settings, path.resolve(passed))
    assert.deepEqual(options.configApplied, [])
  })
})

test("unknown settings name fails with the stored names", () => {
  withHome((home, env) => {
    const cpa = path.join(home, "settings_CPA.json")
    fs.writeFileSync(cpa, "{}\n")
    const config = loadConfig(env)
    setConfigValue(config, "claude.settings.cpa", cpa)
    saveConfig(config, env)
    assert.throws(
      () => applyUserConfig({ cli: "claude", settings: "nope" }, env),
      /Unknown settings name 'nope'/
    )
  })
})

test("Claude --settings fails when the file is missing; grok does not care", () => {
  withHome((home, env) => {
    const missing = path.join(home, "missing.json")
    const config = loadConfig(env)
    setConfigValue(config, "claude.settings.cpa", missing)
    saveConfig(config, env)
    assert.throws(
      () => applyUserConfig({ cli: "claude", settings: "cpa" }, env),
      /not found/
    )
    const grok = { cli: "grok", settings: "cpa" }
    applyUserConfig(grok, env)
    assert.equal(grok.settings, "cpa")
  })
})

test("set records a missing path; probe reports exists false", () => {
  withHome((home, env) => {
    const missing = path.join(home, "later.json")
    const config = loadConfig(env)
    const value = setConfigValue(config, "claude.settings.cpa", missing)
    assert.equal(value, path.resolve(missing))
    saveConfig(config, env)
    const probe = probeClaudeSettings(loadConfig(env))
    assert.equal(probe.cpa.exists, false)
  })
})

test("looksLikeSettingsPath treats aliases as names", () => {
  assert.equal(looksLikeSettingsPath("cpa"), false)
  assert.equal(looksLikeSettingsPath("official"), false)
  assert.equal(looksLikeSettingsPath("C:/tmp/settings.json"), true)
  assert.equal(looksLikeSettingsPath("settings_CPA.json"), true)
})

test("config CLI show/get/set named links", () => {
  withHome((home, env) => {
    const cpa = path.join(home, "settings_CPA.json")
    fs.writeFileSync(cpa, "{}\n")
    const show = spawnSync(process.execPath, [runner, "config"], {
      encoding: "utf8",
      env,
    })
    assert.equal(show.status, 0, show.stderr || show.stdout)
    const shown = JSON.parse(show.stdout)
    assert.equal(shown.exists, false)
    assert.deepEqual(shown.config.claude.settings, {})
    assert.ok(shown.keys.includes("claude.settings"))

    const set = spawnSync(
      process.execPath,
      [runner, "config", "set", "claude.settings.cpa", cpa],
      { encoding: "utf8", env }
    )
    assert.equal(set.status, 0, set.stderr || set.stdout)
    const saved = JSON.parse(set.stdout)
    assert.equal(saved.key, "claude.settings.cpa")
    assert.equal(path.resolve(saved.value), path.resolve(cpa))
    assert.equal(saved.exists, true)

    const get = spawnSync(
      process.execPath,
      [runner, "config", "get", "claude.settings.cpa"],
      { encoding: "utf8", env }
    )
    assert.equal(get.status, 0, get.stderr || get.stdout)
    const got = JSON.parse(get.stdout)
    assert.equal(path.resolve(got.value), path.resolve(cpa))
    assert.equal(got.exists, true)

    const map = spawnSync(
      process.execPath,
      [runner, "config", "get", "claude.settings"],
      { encoding: "utf8", env }
    )
    const names = Object.keys(JSON.parse(map.stdout).value)
    assert.deepEqual(names, ["cpa"])
  })
})
