/**
 * i18n terminology policy + validation, the single source of truth for the whole project.
 *   - keepVerbatim: words kept in English across all languages (brand/product/technical anchor terms).
 *   - translateAs: mandatory per-language translations (e.g. "Quota" => "点数").
 *
 * Pure stdlib so `--selftest` runs without dependencies installed.
 * CLI: --fill-en / --list-empty / --check / --selftest (see the sections at the end of the file).
 */
import fs from 'node:fs'

export const glossary = {
  // Injected into the translation prompt. Brand terms are kept by the model ~100% of the time; what the verbatim guardrail really enforces is
  // technical anchor terms (free translation loses recognizability).
  keepVerbatim: [
    // Brand / product / general
    'Chatbox',
    'AI',
    'MCP',
    'Deep Link',
    'ID',
    // Technical anchor terms (kept in English for every language)
    'API',
    'URL',
    'OCR',
    'LaTeX',
    'Token',
    'Embedding',
    'Rerank',
    'Copilot',
  ],

  // Mandatory per-language terms. Injected into the prompt and enforced by the guardrail. 'Agent' lists only languages that localize it;
  // languages treating "Agent" as a local word (de/fr/sv/nb-NO) are omitted so the model naturally keeps English.
  // License and License Key are treated as one concept, both mapped to 许可证/許可證 (without 密钥/金鑰);
  // The 'License Key' entry comes first so the model takes the whole phrase; otherwise translating License alone leaves 'key' behind.
  translateAs: {
    ar: { Agent: 'الوكيل' },
    es: { Agent: 'Agente' },
    'it-IT': { Agent: 'Agente' },
    ja: { Agent: 'エージェント' },
    ko: { Agent: '에이전트' },
    'pt-PT': { Agent: 'Agente' },
    ru: { Agent: 'агент' },
    'zh-Hans': { Quota: '点数', Agent: '智能体', 'License Key': '许可证', License: '许可证' },
    'zh-Hant': { Quota: '點數', Agent: '智能體', 'License Key': '許可證', License: '許可證' },
  },
}

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Stem matching: only a leading word boundary is required, so 'Token' also matches 'Tokens'/'Token数', and 'Rerank' matches
// 'Reranking', tolerating plurals/suffixes across languages.
const stemRe = (t) => new RegExp(`\\b${escapeRe(t)}`)

// Verbatim preservation is enforced only for long, unambiguous single tokens; short words (AI/ID/MCP) or multi-word terms (Deep Link) would false-positive.
const verbatimGuardTerms = glossary.keepVerbatim.filter((t) => /^[A-Za-z][A-Za-z0-9]{4,}$/.test(t))

/** The `Do not translate these words: ...` line in the prompt (for Path A). */
export function doNotTranslateLine() {
  return `Do not translate these words: ${glossary.keepVerbatim.map((t) => `"${t}"`).join(', ')}.`
}

/** Mandatory terminology instruction list for a language (for Path A). */
export function translateAsRules(locale) {
  const map = glossary.translateAs[locale] || {}
  return Object.entries(map).map(([term, forced]) => `Translate "${term}" as "${forced}"`)
}

/**
 * Glossary violations for one translation (empty array = compliant):
 * - a mandatory term appears in the source but the translation doesn't use the prescribed form
 * - a guardrail-able verbatim word appears in the source but the translation dropped it
 */
export function glossaryIssues(source, translation, locale) {
  const issues = []
  for (const [term, forced] of Object.entries(glossary.translateAs[locale] || {})) {
    // Case-insensitive on both sides: the source may be 'license'/'License', and Latin mandatory terms may be lowercase mid-sentence
    // ('agentmodus'). CJK has no case, so toLowerCase is a no-op.
    const inSource = new RegExp(`\\b${escapeRe(term)}\\b`, 'i').test(source)
    if (inSource && !translation.toLowerCase().includes(forced.toLowerCase()))
      issues.push(`missing forced term ${term}=>${forced}`)
  }
  for (const t of verbatimGuardTerms) {
    if (stemRe(t).test(source) && !stemRe(t).test(translation)) issues.push(`dropped verbatim term ${t}`)
  }
  return issues
}

/** The {{placeholders}} and <tags> a translation must preserve verbatim, compared as a sorted multiset. */
function protectedTokens(s) {
  return ((s || '').match(/{{[^}]+}}|<\/?[A-Za-z0-9]+>/g) || []).sort()
}

/** All violations for one translation (empty array = compliant): placeholder/tag conservation + glossary policy. */
function entryIssues(source, translation, locale) {
  const issues = glossaryIssues(source, translation, locale)
  const a = protectedTokens(source)
  const b = protectedTokens(translation)
  if (a.length !== b.length || !a.every((t, i) => t === b[i])) issues.unshift('placeholder/tag mismatch')
  return issues
}

// --- Shared CLI utilities ---
const DIR = 'packages/chatbox-i18n/src/locales'
const readLocale = (locale) => JSON.parse(fs.readFileSync(`${DIR}/${locale}/translation.json`, 'utf8'))
// Positional arguments after the flag specify languages; if none given, all languages except en.
function localeArgs(flag) {
  const named = process.argv.slice(process.argv.indexOf(flag) + 1).filter((a) => !a.startsWith('-'))
  if (named.length) return named
  return fs.readdirSync(DIR).filter((d) => d !== 'en' && fs.existsSync(`${DIR}/${d}/translation.json`))
}

// --- Fill en: `node script/i18n-glossary.mjs --fill-en` ---
// The en 'translation' is the English source = the key itself. After i18next extraction, new keys are empty in all languages;
// this step fills en's empty values with the key (otherwise the English UI renders blank).
if (process.argv.includes('--fill-en')) {
  const file = `${DIR}/en/translation.json`
  const json = JSON.parse(fs.readFileSync(file, 'utf8'))
  let filled = 0
  for (const k of Object.keys(json))
    if (!json[k]) {
      json[k] = k
      filled++
    }
  if (filled) fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
  console.log(`en: filled ${filled} key(s)`)
  process.exit(0)
}

// --- List untranslated: `node script/i18n-glossary.mjs --list-empty [locale ...]` ---
// Prints `locale<TAB>key` for each empty (untranslated) value. Without languages specified, checks all non-en languages.
if (process.argv.includes('--list-empty')) {
  for (const locale of localeArgs('--list-empty')) {
    const json = readLocale(locale)
    for (const k of Object.keys(json)) if (!json[k]) console.log(`${locale}\t${k}`)
  }
  process.exit(0)
}

// --- Validation gate: `node script/i18n-glossary.mjs --check [locale ...]` ---
// Validates each translation against the English source + glossary; exits 1 on violations (for skill / CI gating).
if (process.argv.includes('--check')) {
  const en = readLocale('en')
  const source = (k) => en[k] || k
  let total = 0
  for (const locale of localeArgs('--check')) {
    const json = readLocale(locale)
    let empty = 0
    const problems = []
    for (const k of Object.keys(json)) {
      if (!json[k]) {
        empty++
        continue
      }
      const issues = entryIssues(source(k), json[k], locale)
      if (issues.length) problems.push({ k, issues })
    }
    total += problems.length
    const emptyNote = empty ? `, ${empty} empty` : ''
    if (problems.length) {
      console.log(`✗ ${locale}: ${problems.length} violation(s)${emptyNote}`)
      for (const { k, issues } of problems) console.log(`    ${JSON.stringify(k.slice(0, 60))}: ${issues.join('; ')}`)
    } else {
      console.log(`✓ ${locale}: clean${emptyNote}`)
    }
  }
  process.exit(total ? 1 : 0)
}

// --- Self-test: `node script/i18n-glossary.mjs --selftest` (run after editing this file) ---
if (process.argv.includes('--selftest')) {
  const assert = await import('node:assert/strict').then((m) => m.default)

  assert.ok(doNotTranslateLine().includes('"Chatbox"'), 'verbatim line lists Chatbox')
  assert.ok(translateAsRules('zh-Hans').includes('Translate "Quota" as "点数"'), 'zh-Hans Quota rule')
  assert.deepEqual(translateAsRules('en'), [], 'no rules for en')

  // Mandatory term: zh-Hans must use 点数 for Quota
  assert.ok(glossaryIssues('You have Quota left', '你还有额度', 'zh-Hans').some((s) => s.includes('Quota')), 'forced miss')
  assert.equal(glossaryIssues('You have Quota left', '你还有点数', 'zh-Hans').length, 0, 'forced ok')

  // Verbatim: Chatbox must be kept; the short word AI should not be guarded
  assert.ok(glossaryIssues('Open Chatbox now', '立即打开聊天框', 'ja').some((s) => s.includes('Chatbox')), 'verbatim drop')
  assert.equal(glossaryIssues('Open Chatbox now', '立即打开 Chatbox', 'ja').length, 0, 'verbatim ok')
  assert.equal(glossaryIssues('Use AI here', '在这里使用人工智能', 'ja').length, 0, 'short term not guarded')

  // Stem matching tolerates plurals/suffixes: source 'Tokens' counts as preserved if the translation uses 'Token'
  assert.equal(glossaryIssues('Max Output Tokens', '最大出力Token数', 'ja').length, 0, 'plural->singular ok')
  assert.equal(glossaryIssues('Estimated Token Usage', 'Estimation des Tokens', 'fr').length, 0, 'singular->plural ok')
  assert.ok(glossaryIssues('Default Rerank Model', '默认重排模型', 'zh-Hans').some((s) => s.includes('Rerank')), 'rerank dropped')

  // Mandatory terms are case-insensitive (Romance languages may lowercase 'Agente')
  assert.equal(glossaryIssues('Agent Mode', 'usa modo agente', 'es').length, 0, 'forced term case-insensitive')

  // Multi-word + lowercase source: 'license key' must be taken as 许可证
  assert.ok(
    glossaryIssues('check your license key', '检查您的 license key', 'zh-Hans').some((s) => s.includes('License Key')),
    'license key forced (lowercase source)'
  )
  assert.equal(glossaryIssues('check your license key', '检查您的许可证', 'zh-Hans').length, 0, 'license key ok')
  assert.ok(glossaryIssues('Agent Mode', '使用代理模式', 'zh-Hant').some((s) => s.includes('Agent')), 'zh-Hant Agent forced')
  // Languages treating Agent as a local word are not enforced
  assert.equal(glossaryIssues('Agent Mode', 'Agenten-Modus', 'de').length, 0, 'de Agent not forced')

  // entryIssues = placeholder/tag conservation + glossary
  assert.equal(entryIssues('Hi {{name}}', '你好 {{name}}', 'zh-Hans').length, 0, 'entry ok')
  assert.ok(entryIssues('Hi {{name}}', '你好', 'zh-Hans').some((s) => s.includes('placeholder')), 'entry dropped placeholder')
  assert.ok(entryIssues('Use <0>License</0>', '使用 <0>授权</0>', 'zh-Hans').some((s) => s.includes('License')), 'entry glossary')

  console.log('i18n-glossary selftest OK')
  process.exit(0)
}
