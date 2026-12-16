// The library behind `cn build`: scan sources, subset the config, compile the
// tables, and write the module. The CLI in bin/cn.mjs parses arguments and
// prints; everything else lives here so bundler plugins can call it directly.
//
// Subsetting contract (same as Tailwind's content scanning): every class that
// appears in the scanned sources merges byte-identically to the full tables;
// classes never seen in your sources may instead pass through unmerged. They
// have no CSS in your build anyway. Don't build class names by string
// concatenation, or add them to the safelist if you must.
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { compileToSource, mergeConfigs, subsetConfig } from "./compiler"
import { defaultConfig } from "./config"
import { isTailwindCss, themeFromCss } from "./theme-css"
import type { CnConfig, ConfigExtension } from "./compiler"

const DEFAULT_CONTENT = ["**/*.{js,jsx,ts,tsx,html,vue,svelte,astro,mdx}"]
const DEFAULT_OUT = "cn-tables.mjs"
const CSS_GLOBS = ["**/*.css"]
const MAX_TOKEN_LENGTH = 8192

const realpathOrNull = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

// ---- mini-glob: pattern → regex; recursive walk, no deps --------------------
const globToRegex = (pattern: string) => {
  let re = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // '**' (+ optional '/') matches any depth including none.
        re += "(?:.*)"
        i++
        if (pattern[i + 1] === "/") {
          re += "/?"
          i++
        }
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else if (c === "{") {
      const end = pattern.indexOf("}", i)
      if (end === -1) throw new Error("unclosed { in glob: " + pattern)
      re +=
        "(?:" +
        pattern
          .slice(i + 1, end)
          .split(",")
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|") +
        ")"
      i = end
    } else if (".+^$()|[]\\".includes(c)) re += "\\" + c
    else re += c
  }
  return new RegExp("^" + re + "$")
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "out",
  "coverage",
  ".svelte-kit",
  ".astro",
  ".vercel",
  ".output",
])

// Literal leading path of a glob: the segments before the first one that
// contains a glob character. "src/**/*.ts" → "src"; "**/*.ts" → "".
const literalPrefix = (pattern: string) => {
  const segs = pattern.split("/")
  const keep = []
  for (const s of segs) {
    if (/[*?{]/.test(s)) break
    keep.push(s)
  }
  return keep.join("/")
}

// Walk `dir` (relative path `rel` from cwd), appending relative file paths.
// `optIn` holds literal prefixes from the patterns; a normally-pruned
// directory is entered when some prefix equals or descends into it.
// Symlinks are followed via statSync; `ancestors` holds the real paths of
// dir's own ancestors in the current recursion branch (added before, and
// removed after, walking a directory's children), so a symlink pointing
// back at one of its ancestors is caught as a cycle without also blocking
// a legitimate second visit to the same real directory from an unrelated
// branch (e.g. a symlink next to the directory it targets).
const walk = (
  dir: string,
  rel: string,
  out: string[],
  optIn: string[],
  ancestors: Set<string>,
  state: { skippedUnreadable: number }
) => {
  let real
  try {
    real = realpathSync(dir)
  } catch {
    state.skippedUnreadable++
    return
  }
  if (ancestors.has(real)) return
  ancestors.add(real)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    state.skippedUnreadable++
    ancestors.delete(real)
    return
  }
  for (const e of entries) {
    const childRel = rel ? rel + "/" + e.name : e.name
    const childAbs = join(dir, e.name)
    let isDir = e.isDirectory()
    let isFile = e.isFile()
    if (e.isSymbolicLink()) {
      try {
        const st = statSync(childAbs)
        isDir = st.isDirectory()
        isFile = st.isFile()
      } catch {
        continue
      }
    }
    if (isDir) {
      if (e.name === ".git") continue
      const pruned = IGNORED_DIRS.has(e.name) || e.name.startsWith(".")
      if (
        pruned &&
        !optIn.some((p) => p === childRel || p.startsWith(childRel + "/"))
      )
        continue
      walk(childAbs, childRel, out, optIn, ancestors, state)
    } else if (isFile) {
      out.push(childRel)
    }
  }
  ancestors.delete(real)
}

/**
 * Expand content globs to absolute file paths. Patterns support `**`, `?`,
 * and `{a,b}`; a pattern without glob characters is a literal file or
 * directory. Ignored directories such as `node_modules` and dot-directories
 * are entered only when a pattern names them.
 */
export const expandGlobs = (
  patterns: readonly string[],
  cwd: string,
  state = { skippedUnreadable: 0 }
) => {
  const files = new Set<string>()
  let allFiles: string[] | null = null
  const optIn = patterns
    .map((raw) => literalPrefix(raw.replace(/\\/g, "/").replace(/^\.\//, "")))
    .filter(Boolean)
  for (const raw of patterns) {
    const pattern = raw.replace(/\\/g, "/").replace(/^\.\//, "")
    if (!/[*?{]/.test(pattern)) {
      // Literal path: file or directory.
      const p = resolve(cwd, pattern)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isFile()) files.add(p)
      else if (st.isDirectory()) {
        const sub: string[] = []
        walk(p, "", sub, [], new Set(), state)
        for (const f of sub) files.add(join(p, f.split("/").join(sep)))
      }
      continue
    }
    if (allFiles === null) {
      allFiles = []
      walk(cwd, "", allFiles, optIn, new Set(), state)
    }
    const re = globToRegex(pattern)
    for (const f of allFiles)
      if (re.test(f)) files.add(resolve(cwd, f.split("/").join(sep)))
  }
  return [...files]
}

/**
 * Build a predicate that tells whether an absolute path would be scanned by
 * `expandGlobs` with the same patterns: it applies the same literal-path,
 * glob, and ignored-directory rules without touching the filesystem.
 */
export const createContentMatcher = (
  patterns: readonly string[],
  cwd: string
) => {
  const normalized = patterns.map((raw) =>
    raw.replace(/\\/g, "/").replace(/^\.\//, "")
  )
  const optIn = normalized.map(literalPrefix).filter(Boolean)
  const literals = normalized.filter((p) => !/[*?{]/.test(p))
  const regexes = normalized.filter((p) => /[*?{]/.test(p)).map(globToRegex)
  const isPruned = (rel: string) => {
    const segs = rel.split("/")
    let path = ""
    for (let i = 0; i < segs.length - 1; i++) {
      const name = segs[i]
      path = path ? path + "/" + name : name
      if (name === ".git") return true
      if (IGNORED_DIRS.has(name) || name.startsWith(".")) {
        const dir = path
        if (!optIn.some((p) => p === dir || p.startsWith(dir + "/")))
          return true
      }
    }
    return false
  }
  return (file: string) => {
    const rel = relative(cwd, file).split(sep).join("/")
    if (!rel || rel.startsWith("../") || rel === "..") return false
    for (const lit of literals) {
      if (rel === lit || rel.startsWith(lit + "/")) return true
    }
    if (isPruned(rel)) return false
    return regexes.some((re) => re.test(rel))
  }
}

// ---- candidate extraction (over-approximation is safe: unknown tokens only
// classify as "not a Tailwind class"; missing tokens are the danger) ---------
const CANDIDATE_RE = /[^\s"'`<>]+/g

const isWhitespaceOrBacktick = (code: number) =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  code === 96 ||
  (code >= 160 && /\s/.test(String.fromCharCode(code)))

const isQuoteValuePrefix = (text: string, i: number, inCssValue: boolean) => {
  const prev = text.charCodeAt(i - 1)
  if (prev === 61 || prev === 58 || prev === 95) return true
  if (prev === 44 || prev === 40) return inCssValue
  if (prev === 91) return i >= 2 && text.charCodeAt(i - 2) === 45
  return false
}

const isBracketPrefix = (code: number) =>
  code === 45 ||
  code === 58 ||
  code === 47 ||
  code === 33 ||
  code === 42 ||
  code === 64

/**
 * Add every class-name candidate in `text` to `into`. Returns the number of
 * candidates skipped for exceeding the length cap.
 */
export const extractTokens = (text: string, into: Set<string>) => {
  let skippedLong = 0
  CANDIDATE_RE.lastIndex = 0
  for (let m = CANDIDATE_RE.exec(text); m; m = CANDIDATE_RE.exec(text)) {
    let tok = m[0]
    while (tok.endsWith(":")) tok = tok.slice(0, -1)
    if (!tok) continue
    if (tok.length > MAX_TOKEN_LENGTH) {
      skippedLong++
      continue
    }
    into.add(tok)
  }

  // Pass 2: add candidates that contain quoted segments inside `[...]`
  // (e.g. `data-[state='open']:p-2`, `[[data-state='open']_&]:px-4`,
  // `before:content-['>']`), which `CANDIDATE_RE` splits at quotes/angles.
  if (!text.includes("[")) return skippedLong

  const n = text.length
  let i = 0
  while (i < n) {
    let code = text.charCodeAt(i)
    if (
      code === 34 ||
      code === 39 ||
      code === 60 ||
      code === 62 ||
      isWhitespaceOrBacktick(code)
    ) {
      i++
      continue
    }
    const start = i
    let depth = 0
    let startedAfterPrefix = false
    let hasBracketColon = false
    let quote = 0
    let hasQuotedBracket = false
    while (i < n) {
      code = text.charCodeAt(i)
      if (isWhitespaceOrBacktick(code)) break
      if (depth === 0) {
        if (code === 34 || code === 39 || code === 60 || code === 62) break
        if (
          code === 91 &&
          ((i === start &&
            text.charCodeAt(i + 1) !== 34 &&
            text.charCodeAt(i + 1) !== 39 &&
            text.charCodeAt(i + 1) !== 123) ||
            (i > start && isBracketPrefix(text.charCodeAt(i - 1))))
        ) {
          depth = 1
          startedAfterPrefix = i > start && text.charCodeAt(i - 1) === 45
          hasBracketColon = false
        }
        i++
      } else if (code === 92) {
        const next = text.charCodeAt(i + 1)
        if (i + 1 < n && !isWhitespaceOrBacktick(next)) {
          if (next === 34 || next === 39) hasQuotedBracket = true
          i += 2
        } else {
          i++
        }
      } else if (quote !== 0) {
        if (code === quote) quote = 0
        i++
      } else if (code === 34 || code === 39) {
        if (
          !isQuoteValuePrefix(text, i, hasBracketColon || startedAfterPrefix)
        ) {
          break
        }
        quote = code
        hasQuotedBracket = true
        i++
      } else {
        if (code === 123 || code === 125 || code === 63) break
        if (code === 58) hasBracketColon = true
        if (code === 91) depth++
        else if (code === 93) depth--
        i++
      }
    }
    if (hasQuotedBracket && depth === 0 && quote === 0) {
      let end = i
      while (end > start && text.charCodeAt(end - 1) === 58) end--
      const len = end - start
      if (len > MAX_TOKEN_LENGTH) {
        skippedLong++
      } else if (len > 0) {
        into.add(text.slice(start, end))
      }
    }
  }
  return skippedLong
}

const readText = (path: string, what: string, shown: string) => {
  try {
    return readFileSync(path, "utf8")
  } catch (err) {
    throw new Error(`cannot read ${what} ${shown}: ${(err as Error).message}`, {
      cause: err,
    })
  }
}

const addWords = (text: string, into: Set<string>) => {
  for (const t of text.split(/\s+/)) {
    if (t) into.add(t)
  }
}

const loadConfig = async (cwd: string, file: string) => {
  let mod
  try {
    mod = await import(pathToFileURL(resolve(cwd, file)).href)
  } catch (err) {
    throw new Error(`cannot load config ${file}: ${(err as Error).message}`, {
      cause: err,
    })
  }
  const ext = mod.default ?? mod.config
  if (!ext) throw new Error(`config file ${file} has no default export`)
  return ext as ConfigExtension | ((config: CnConfig) => CnConfig)
}

// Stylesheets under `cwd` that import Tailwind or declare a theme, found
// with the content scan's walk so the same directories are ignored.
const findTailwindCss = (cwd: string) =>
  expandGlobs(CSS_GLOBS, cwd).filter((file) => {
    try {
      return isTailwindCss(readFileSync(file, "utf8"))
    } catch {
      return false
    }
  })

/**
 * Compile project-fitted merge tables and write them to `out`. This is what
 * `cn build` runs. Throws on bad input with the same messages the CLI prints;
 * non-fatal problems come back in `warnings`.
 */
export const build = async (
  options: {
    /** Base directory for every other path. Default: `process.cwd()`. */
    cwd?: string
    /** Source globs to scan. Default: `**\/*.{js,jsx,ts,tsx,html,vue,svelte,astro,mdx}`. */
    content?: readonly string[]
    /** Output module path. A `.ts` extension emits TypeScript. Default: `cn-tables.mjs`. */
    out?: string
    /** File of extra class names, whitespace-separated. */
    safelist?: string
    /** Config extension module: default export `{ extend, override, prefix }` or `(config) => config`. */
    config?: string
    /** File of pre-extracted tokens; skips scanning. */
    tokens?: string
    /** Keep every class group instead of subsetting to the scanned tokens. */
    full?: boolean
    /**
     * Stylesheet whose `@theme` scales are registered. Default: every `.css`
     * file under `cwd` that imports Tailwind or declares a theme. `false`
     * registers nothing.
     */
    css?: string | false
  } = {}
) => {
  const cwd = options.cwd ?? process.cwd()
  const out = options.out ?? DEFAULT_OUT
  const outPath = resolve(cwd, out)
  const warnings: string[] = []

  let config = defaultConfig()
  let cssFiles: string[] = []
  if (options.css !== false) {
    const entries =
      options.css === undefined
        ? findTailwindCss(cwd)
        : [resolve(cwd, options.css)]
    const theme = themeFromCss(entries)
    config = mergeConfigs(config, theme.extension)
    cssFiles = theme.files
  }
  if (options.config) {
    const ext = await loadConfig(cwd, options.config)
    config = typeof ext === "function" ? ext(config) : mergeConfigs(config, ext)
  }

  const tokens = new Set<string>()
  let scannedFiles = 0
  if (!options.full) {
    if (options.tokens) {
      addWords(
        readText(resolve(cwd, options.tokens), "tokens file", options.tokens),
        tokens
      )
    } else {
      const patterns = options.content?.length
        ? options.content
        : DEFAULT_CONTENT
      const state = { skippedUnreadable: 0 }
      let skippedLong = 0
      // A previous output can also appear through a symlink in the content tree.
      const outRealPath = realpathOrNull(outPath)
      const files = expandGlobs(patterns, cwd, state).filter(
        (file) =>
          file !== outPath &&
          (outRealPath === null || realpathOrNull(file) !== outRealPath)
      )
      if (files.length === 0)
        throw new Error(
          "no files matched the content globs; pass --content or use --full"
        )
      for (const f of files) {
        try {
          skippedLong += extractTokens(readFileSync(f, "utf8"), tokens)
          scannedFiles++
        } catch {
          state.skippedUnreadable++
        }
      }
      if (state.skippedUnreadable > 0)
        warnings.push(`skipped ${state.skippedUnreadable} unreadable path(s)`)
      if (skippedLong > 0)
        warnings.push(
          `skipped ${skippedLong} candidate token(s) longer than ${MAX_TOKEN_LENGTH} chars`
        )
    }
    if (options.safelist) {
      addWords(
        readText(resolve(cwd, options.safelist), "safelist", options.safelist),
        tokens
      )
    }
  }

  const fullConfig = config
  let usedGroups: number | null = null
  let totalGroups: number | null = null
  if (!options.full) {
    const r = subsetConfig(config, tokens)
    config = r.config
    usedGroups = r.usedGroups
    totalGroups = r.totalGroups
  }

  const lang = outPath.endsWith(".ts") ? "ts" : "js"
  const banner = `// GENERATED by \`cn build\` — do not edit.
// Pair with createCn from "cn/engine":
//   import tables from "./${basename(outPath)}"
//   import { createCn } from "cn/engine"
//   export const cn = createCn(tables)`
  const source = compileToSource(config, { lang, banner })
  // Leave an identical module untouched so watchers and caches keyed on the
  // file don't fire for a no-op rebuild.
  let changed
  try {
    changed = readFileSync(outPath, "utf8") !== source
  } catch {
    changed = true
  }
  if (changed) {
    try {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, source)
    } catch (err) {
      throw new Error(`cannot write ${out}: ${(err as Error).message}`, {
        cause: err,
      })
    }
  }

  return {
    /** Absolute path of the written module. */
    outPath,
    /** The emitted module source. */
    source,
    /** False when the file already held this exact source and was left alone. */
    changed,
    /** Candidate tokens the subset was fitted to. Empty with `full`. */
    tokens,
    /** The config the tables were compiled from, after subsetting. */
    config,
    /** The config before subsetting, with any extension applied. */
    fullConfig,
    /** Files read during the scan. Zero with `tokens` or `full`. */
    scannedFiles,
    /** Stylesheets read for `css`, the entry first. */
    cssFiles,
    /** Class groups kept, or null with `full`. */
    usedGroups,
    /** Class groups in the config, or null with `full`. */
    totalGroups,
    /** Non-fatal problems, in the words the CLI prints. */
    warnings,
  }
}

/**
 * A `build()` that knows when to run again. `run()` builds, coalescing
 * concurrent calls into one in-flight build plus at most one follow-up.
 * `changed(file)` is for watchers: it rebuilds only when the file is inside
 * the content globs and uses a class group the last build dropped.
 * Deleted files never need a rebuild, since a subset fitted to more classes
 * is still correct. A stylesheet that feeds the theme always rebuilds. With
 * `full` or `tokens` the tables don't depend on sources, so nothing else does.
 */
export const createBuilder = (options: Parameters<typeof build>[0] = {}) => {
  const cwd = options.cwd ?? process.cwd()
  const matches = createContentMatcher(
    options.content?.length ? options.content : DEFAULT_CONTENT,
    cwd
  )
  let last: Awaited<ReturnType<typeof build>> | null = null
  let running: Promise<Awaited<ReturnType<typeof build>>> | null = null
  let queued = false

  const run = (): Promise<Awaited<ReturnType<typeof build>>> => {
    if (running) {
      queued = true
      return running
    }
    running = build(options).then(
      (result) => {
        last = result
        running = null
        if (queued) {
          queued = false
          return run()
        }
        return result
      },
      (err) => {
        running = null
        queued = false
        throw err
      }
    )
    return running
  }

  const matchesCss = createContentMatcher(CSS_GLOBS, cwd)
  // A stylesheet the last build read, or a new one the default discovery
  // would pick up, changes the theme.
  const isThemeSource = (abs: string) => {
    if (last!.cssFiles.includes(abs)) return true
    if (options.css !== undefined || !matchesCss(abs)) return false
    try {
      return isTailwindCss(readFileSync(abs, "utf8"))
    } catch {
      return false
    }
  }

  const changed = async (file: string) => {
    if (!last) return run()
    const abs = resolve(cwd, file)
    if (isThemeSource(abs)) return run()
    if (options.full || options.tokens) return last
    if (abs === last.outPath || !matches(abs)) return last
    let text
    try {
      text = readFileSync(abs, "utf8")
    } catch {
      return last
    }
    const fresh = new Set<string>()
    extractTokens(text, fresh)
    for (const t of last.tokens) fresh.delete(t)
    if (fresh.size === 0) return last
    // Classify only the unseen candidates. A class whose group the tables
    // kept already merges correctly; one that reaches a dropped group means
    // the subset no longer covers the sources.
    const reached = subsetConfig(last.fullConfig, fresh).config.classGroups
    for (const group in reached) {
      if (!(group in last.config.classGroups)) return run()
    }
    return last
  }

  return {
    run,
    changed,
    /** Result of the most recent completed build, or null before the first. */
    get last() {
      return last
    },
  }
}
