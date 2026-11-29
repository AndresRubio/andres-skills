// The router's rules as pure functions: what an Agent call leaves open, what an
// agent definition fixes, and the text of each refusal. register.ts does the
// file reading and hands the results here.

// What a call or an agent definition can fix about a subagent's run.
export type Setting = 'model' | 'effort'
export const SETTINGS: readonly Setting[] = ['model', 'effort']

// What a definition fixes. A missing key means the run would take the session's.
export type Definition = { model?: string; effort?: string }

// A fork copies its parent's conversation, model and effort, and the Agent tool
// ignores `model` and `effort` on it.
export const FORK = 'fork'
// The type the Agent tool runs when the call names none.
export const DEFAULT_TYPE = 'general-purpose'

// The agent types Claude Code ships, and what each fixes, from the Built-in
// subagents section of https://code.claude.com/docs/en/sub-agents.md as it read
// on 2026-11-24. None of them sets an effort. An agent with one of these names
// in `.claude/agents` or `~/.claude/agents` replaces it, so files are looked up
// first. A Map, so a type named `constructor` finds nothing.
export const BUILT_IN: ReadonlyMap<string, Definition> = new Map([
  ['general-purpose', {}],
  ['Explore', {}],
  ['Plan', {}],
  ['claude', {}],
  ['statusline-setup', { model: 'sonnet' }],
  ['claude-code-guide', { model: 'haiku' }],
  // Haiku, or the session's model where Haiku can't be used.
  ['web-fetch', { model: 'haiku' }],
])

// The levels Claude Code takes as an effort, on a call and in a definition.
export const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

// One of this plugin's own agents, as a refusal lists it: what it fixes and its
// description, which says when to pick it.
export type Route = { agent: string; model: string; effort: string; description: string }

// Cheapest first, the order of the routing table.
const MODEL_ORDER = ['haiku', 'sonnet', 'opus', 'fable']

// What counts as a value for each setting, on a call and in a definition. A
// model is any name but `inherit`, which names the session's model: the choice
// the router is there to stop. Model names can't be listed, since a definition
// may hold a full model id. An effort is one of the five levels.
const SETS: Readonly<Record<Setting, (value: string) => boolean>> = {
  model: value => value !== '' && value !== 'inherit',
  effort: value => EFFORT_LEVELS.includes(value),
}

const isSet = (setting: Setting, value: unknown): value is string => typeof value === 'string' && SETS[setting](value.trim())

// The agent type a call runs: its `subagent_type`, else the default type.
export function typeOf(call: Readonly<Record<string, unknown>>): string {
  const type = call.subagent_type
  return typeof type === 'string' && type.trim() !== '' ? type.trim() : DEFAULT_TYPE
}

export const isFork = (call: Readonly<Record<string, unknown>>): boolean => typeOf(call) === FORK

// The settings the call itself leaves open.
export function openIn(call: Readonly<Record<string, unknown>>): Setting[] {
  return SETTINGS.filter(setting => !isSet(setting, call[setting]))
}

// The settings neither the call nor the definition fixes.
export function gaps(open: readonly Setting[], definition: Definition): Setting[] {
  return open.filter(setting => definition[setting] === undefined)
}

// The top-level `key: value` lines of a file's frontmatter, or undefined when
// the file has none. Values lose their quotes and a trailing comment. Nested
// keys and lists are skipped: the router reads only name, description, model and effort.
export function frontmatter(text: string): Record<string, string> | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return undefined
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) return undefined

  const fields: Record<string, string> = {}
  for (const line of lines.slice(1, end)) {
    const found = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line)
    if (found === null) continue
    const [, key = '', raw = ''] = found
    const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(raw.trim())
    fields[key] = quoted !== null ? (quoted[2] ?? '') : raw.replace(/\s+#.*$/, '').trim()
  }
  return fields
}

// An agent as its file defines it: its name, its description and what it fixes.
export type Agent = { name: string; description: string; definition: Definition }

// What the frontmatter fixes. A value that is no value for its setting fixes nothing.
function fixedBy(fields: Readonly<Record<string, string>>): Definition {
  const definition: Definition = {}
  for (const setting of SETTINGS) {
    const value = fields[setting]
    if (isSet(setting, value)) definition[setting] = value
  }
  return definition
}

// The agent in a file of a plugin's `agents` folder. Claude Code loads it
// whatever its frontmatter holds, under the file's name when it gives none.
export function pluginAgentOf(text: string, fileName: string): Agent {
  const fields = frontmatter(text) ?? {}
  const name = fields.name !== undefined && fields.name !== '' ? fields.name : fileName.replace(/\.md$/, '')
  return { name, description: fields.description ?? '', definition: fixedBy(fields) }
}

// The longest name Claude Code takes for an agent.
const MAX_NAME = 256

// The agent in a file of a project's or the user's `.claude/agents`, or
// undefined for a file Claude Code skips: one with no name or no description
// is documentation kept beside the agents, and a name that starts with `-`,
// holds a `:` or is longer than 256 characters is refused. Claude Code also
// skips a file whose YAML doesn't parse, which this reader can't tell.
export function standaloneAgentOf(text: string): Agent | undefined {
  const fields = frontmatter(text) ?? {}
  const { name = '', description = '' } = fields
  if (name === '' || description === '') return undefined
  if (name.startsWith('-') || name.includes(':') || name.length > MAX_NAME) return undefined
  return { name, description, definition: fixedBy(fields) }
}

// The agents a refusal offers, from this plugin's own agent files: the ones
// that fix both settings, cheapest model first.
export function routesOf(agents: readonly Agent[]): Route[] {
  const tier = (model: string): number => {
    const at = MODEL_ORDER.indexOf(model)
    return at === -1 ? MODEL_ORDER.length : at
  }
  return agents
    .flatMap(({ name, description, definition: { model, effort } }) =>
      model !== undefined && effort !== undefined ? [{ agent: name, model, effort, description }] : [],
    )
    .sort((a, b) => tier(a.model) - tier(b.model) || a.agent.localeCompare(b.agent))
}

// A plugin's agent type, `<plugin>:<folder>:...:<name>`, taken apart. Undefined
// for a type with no colon, which is a project, user or built-in agent.
export function pluginType(type: string): { plugin: string; folders: string[]; name: string } | undefined {
  const parts = type.split(':')
  const [plugin, ...rest] = parts
  const name = rest.pop()
  if (plugin === undefined || name === undefined || parts.some(part => part === '')) return undefined
  return { plugin, folders: rest, name }
}

// Where the session folder is in its repository, as git reports it: the
// repository's root, and the folders from the root down to the session folder.
// git resolves symbolic links in both, so they hold however the session's own
// path is spelled.
export type Repo = { root: string; below: string[] }

// The repository in what `git rev-parse --show-toplevel --show-prefix` printed:
// the root on the first line, and on the second the session folder's path below
// it with a closing slash, which is an empty line at the root. Throws on output
// with no root.
export function repoOf(stdout: string): Repo {
  const [root = '', prefix = ''] = stdout.split('\n')
  if (root === '') throw new Error('git printed no repository root')
  return { root, below: prefix.split('/').filter(part => part !== '') }
}

// Whether a git that exited with an error said the folder is outside any
// repository, from what it printed on stderr. Any other error leaves the check
// unable to tell where the session is.
export const isOutsideRepo = (stderr: string): boolean => /not a git repository/i.test(stderr)

// The folders whose `.claude/agents` Claude Code reads for a session in `cwd`:
// each one from the session folder up to the repository's root, nearest first.
// Outside a repository, `cwd` alone.
export function projectDirs(cwd: string, repo: Repo | undefined): string[] {
  const trimmed = (path: string): string => path.replace(/\/+$/, '')
  if (repo === undefined) return [trimmed(cwd) || '/']
  const root = trimmed(repo.root)
  const dirs = repo.below.map((_, index) => [root, ...repo.below.slice(0, repo.below.length - index)].join('/'))
  return [...dirs, root || '/']
}

// The install folders of a plugin, from the text of Claude Code's
// installed_plugins.json: every `installPath` under a `<plugin>@<marketplace>`
// key. Empty when the plugin is not there. Throws on text that is not that file.
export function installPaths(json: string, plugin: string): string[] {
  let file: unknown
  try {
    file = JSON.parse(json)
  } catch {
    throw new Error('installed_plugins.json is not JSON')
  }
  const plugins = fieldOf(file, 'plugins')
  if (typeof plugins !== 'object' || plugins === null) throw new Error('installed_plugins.json has no "plugins" object')
  const paths: string[] = []
  for (const [key, installs] of Object.entries(plugins)) {
    if (!key.startsWith(`${plugin}@`) || !Array.isArray(installs)) continue
    for (const install of installs) {
      const path = fieldOf(install, 'installPath')
      if (typeof path === 'string' && path !== '' && !paths.includes(path)) paths.push(path)
    }
  }
  return paths
}

// What a plugin's agent fixes when the plugin is installed in several folders.
// The check doesn't work out which folder this session loaded, so a setting
// counts only when the agent fixes it in every folder that has it. Undefined
// when no folder has the agent.
export function fixedByAll(definitions: readonly Definition[]): Definition | undefined {
  const [first] = definitions
  if (first === undefined) return undefined
  const fixed: Definition = {}
  for (const setting of SETTINGS) {
    const value = first[setting]
    if (value !== undefined && definitions.every(definition => definition[setting] !== undefined)) fixed[setting] = value
  }
  return fixed
}

function fieldOf(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined
  // TypeScript can't narrow parsed JSON to "an object with this key", so the cast reads it.
  return (value as Record<string, unknown>)[key]
}

const named = (settings: readonly Setting[]): string => settings.map(setting => `\`${setting}\``).join(' and ')
const plain = (settings: readonly Setting[]): string => settings.join(' and no ')

function routeLines(plugin: string, routes: readonly Route[]): string {
  return routes.map(route => `- \`${plugin}:${route.agent}\` (${route.model}, ${route.effort}): ${route.description}`).join('\n')
}

const EFFORTS =
  `An effort is one of ${EFFORT_LEVELS.join(', ')}: "medium" for ordinary work, "high" for bug fixes and edge-case-heavy work, ` +
  `"low" for a batch a script can check.`

// The refusal for a call whose agent type was found and leaves `missing` open.
export function denyMissing(plugin: string, type: string, missing: readonly Setting[], routes: readonly Route[]): string {
  const head =
    `${plugin}: this Agent call sets no ${plain(missing)}, and neither does its agent type \`${type}\`, ` +
    `so the subagent would take the session's.`
  if (!missing.includes('model')) return `${head} Call it again with \`effort\` on the call. ${EFFORTS}`
  return (
    `${head} Choose by the task and call it again, with one of these agents as \`subagent_type\` ` +
    `or with ${named(missing)} on the call:\n\n${routeLines(plugin, routes)}\n\n` +
    `\`model\` and \`effort\` on the call win over the agent's own, so a harder task can keep its agent ` +
    `and raise one of them. ${EFFORTS} A call with \`subagent_type: "fork"\` is not checked.`
  )
}

// The refusal for a call whose agent type has no definition the router can read.
export function denyUnknown(plugin: string, type: string, open: readonly Setting[], routes: readonly Route[]): string {
  return (
    `${plugin}: this Agent call sets no ${plain(open)}, and the definition of its agent type \`${type}\` could not be ` +
    `found, so the check can't tell whether the type sets its own. The type may come from \`--agents\`, managed ` +
    `settings or a plugin loaded from a folder. Call it again with ${named(open)} on the call. If the type has its ` +
    `own, repeat those values. Otherwise choose by the task:\n\n${routeLines(plugin, routes)}`
  )
}

// The refusal when the check itself failed.
export function denyFailed(plugin: string, reason: string | undefined): string {
  return (
    `${plugin}: the check of this Agent call's model and effort failed (${reason ?? 'no reason given'}), so the call ` +
    `was stopped. Call it again with \`model\` and \`effort\` on the call, which needs no lookup.`
  )
}
