// DRAFT Android release-evidence profile (AND-B06). The profile schema is NOT frozen; field names here are draft.
// It pins SoftwareTestingStandards core 0.1.0 (profile/core-pin.json), copies no core schema, and never executes a tool
// or touches an account or key: it reads supplied output only. Per the frozen criteria, for v1 criteria 3 and 5 are
// validated by fixture evidence only; real tool-output validation is outstanding and tracked separately.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const NS = "android";
const HEX64 = /^[0-9A-Fa-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Criterion 1: the pinned core schema must exist and match the pinned sha256 (LF-normalised). Never absent-is-ok.
export function verifyPin(pin, schemaPath) {
  const errors = [];
  if (!isObj(pin) || typeof pin.schemaSha256LfNormalised !== "string") return { ok: false, errors: ["pin file is malformed"] };
  let text;
  try { text = readFileSync(schemaPath, "utf8"); } catch { return { ok: false, errors: ["pinned core schema file is missing: " + schemaPath] }; }
  const sha = createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
  if (sha !== pin.schemaSha256LfNormalised) errors.push("core schema hash differs from the pin: " + sha);
  return { ok: errors.length === 0, errors };
}

// Criterion 3: parsers read supplied output {tool, exitCode, output}. Unrecognised output is not-evaluated, never ok.
// Documented trade-offs (fixture-only, #27): summary-only suites (tests=N, no testcases) are not-evaluated (owner decision 2027-01-01); comments, CDATA outside system-out/system-err (inside them it is inert text; reversible coordinator decision) and attribute values over 4000 characters are not-evaluated; failure text such as BUILD FAILED or a
// trailing FAILED line anywhere in the supplied text fails conservatively; flaky/rerun elements need an owner decision.
// Strict JUnit XML reader over supplied text: every "<" must open a well-formed tag (no comments, CDATA or DTD), attributes are
// double-quoted and unique, and elements must balance; anything else is not-evaluated (never ok).
function junit(out) {
  const NE = (why) => ({ status: "not-evaluated", why });
  const TAG = /<(\/?)([A-Za-z][\w.-]*)((?:[ \t\r\n]+[A-Za-z_][\w.:-]*[ \t\r\n]*=[ \t\r\n]*"[^"<>]{0,4000}")*)[ \t\r\n]*(\/?)>/y;
  const PROLOG = /<\?xml[ \t\r\n]+version="1\.[0-9]"(?:[ \t\r\n]+encoding="[A-Za-z][\w.-]{0,40}")?(?:[ \t\r\n]+standalone="(?:yes|no)")?[ \t\r\n]*\?>/y;
  const BADREF = /&(?!(?:amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});)|\]\]>|[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
  const CTRL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
  const legal = (c) => c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);
  const BADTEXT = { test: (t) => BADREF.test(t) || [...t.matchAll(/&#(x[0-9A-Fa-f]{1,6}|[0-9]{1,7});/g)].some((m) => !legal(m[1][0] === "x" ? parseInt(m[1].slice(1), 16) : Number(m[1]))) };
  const stack = []; // open elements: { name, suite? }
  let ran = 0, suites = 0, roots = 0, multiRoot = false, summaryOnly = false, prolog = false, i = 0;
  const closeSuite = (r) => { // reconcile one suite's declared counts with its own direct testcase evidence
    if (r.cases > 0 && r.kids > 0) return NE("suite mixes testcases with child suites");
    if (r.cases > 0) {
      if (r.tests !== r.cases || r.skip !== r.skips) return NE("declared counts disagree with testcase evidence");
      ran += r.cases - r.skips;
    } else {
      if (r.skips > 0) return NE("declared counts disagree with testcase evidence");
      if (r.kids > 0) { if (r.tests !== r.sum_tests || r.skip !== r.sum_skipped) return NE("declared counts disagree with child suites"); }
      else if (r.tests > 0) summaryOnly = true; // not-evaluated, but a failure found later still wins
    }
    return null;
  };
  const addAgg = (su) => { const par = stack[stack.length - 1]; const t = par && (par.agg || par.suite); if (t) { t.sum_tests += su.tests; t.sum_skipped += su.skip; t.kids++; } };
  const cur = () => (stack.length ? stack[stack.length - 1].owner : null);
  while (true) {
    const lt = out.indexOf("<", i);
    const text = out.slice(i, lt === -1 ? out.length : lt);
    if (stack.length === 0 && text.trim() !== "") return NE("test output has text outside the XML document");
    if (BADTEXT.test(text)) return NE("test output has invalid XML text");
    if (lt === -1) break;
    i = lt;
    if (out.startsWith("<![CDATA[", i)) { // inert text, allowed only directly inside system-out or system-err
      const top = stack[stack.length - 1];
      const end = out.indexOf("]]>", i + 9);
      if (!top || (top.name !== "system-out" && top.name !== "system-err") || end === -1) return NE("CDATA is only accepted, terminated, inside system-out or system-err");
      if (CTRL.test(out.slice(i + 9, end))) return NE("CDATA contains illegal XML characters");
      i = end + 3; continue;
    }
    PROLOG.lastIndex = i; if (PROLOG.test(out)) { if (prolog || stack.length || roots || out.slice(0, i).replace(/^\uFEFF/, "").trim() !== "") return NE("misplaced XML declaration"); prolog = true; i = PROLOG.lastIndex; continue; }
    TAG.lastIndex = i; const m = TAG.exec(out);
    if (!m) return NE("test output is not well-formed XML");
    i = TAG.lastIndex;
    const [, close, name, attrs, self] = m;
    if (BADTEXT.test(attrs)) return NE("test output has invalid XML attribute text");
    if (!close && stack.length === 0 && ++roots > 1) multiRoot = true; // a failure later in the text still wins; otherwise not-evaluated
    if (close) {
      const top = stack.pop();
      if (self || attrs.trim() !== "" || !top || top.name !== name) return NE("test output is not well-formed XML");
      if (top.suite) { const e = closeSuite(top.suite); if (e) return e; addAgg(top.suite); }
      if (top.agg) { for (const k of ["tests", "skipped"]) if (top.agg[k] !== null && top.agg[k] !== top.agg["sum_" + k]) return NE("aggregate counts disagree with child suites"); }
      continue;
    }
    if (name === "failure" || name === "error") return { status: "failed" };
    if (name === "flakyFailure" || name === "rerunFailure" || name === "flakyError" || name === "rerunError") return NE("flaky or rerun results need an owner decision");
    const at = Object.create(null);
    for (const a of attrs.matchAll(/([A-Za-z_][\w.:-]*)[ \t\r\n]*=[ \t\r\n]*"([^"]*)"/g)) { if (a[1] in at) return NE("duplicate attribute"); at[a[1]] = a[2]; }
    let suite = null, agg = null;
    if (name === "testsuites") {
      if (stack.length > 0 || self) return NE("unsupported testsuites structure");
      const cnt = (k) => (k in at ? (/^\d{1,9}$/.test(at[k]) ? Number(at[k]) : NaN) : null);
      agg = { tests: cnt("tests"), skipped: cnt("skipped"), sum_tests: 0, sum_skipped: 0, kids: 0 };
      if (Number.isNaN(agg.tests) || Number.isNaN(agg.skipped)) return NE("test output has malformed counts");
      for (const k of ["failures", "errors"]) if (k in at) { if (!/^\d{1,9}$/.test(at[k])) return NE("test output has malformed counts"); if (Number(at[k]) > 0) return { status: "failed" }; }
    }
    if (name === "testsuite") {
      suites++;
      const n = (k) => (k in at ? (/^\d{1,9}$/.test(at[k]) ? Number(at[k]) : NaN) : null);
      const tests = n("tests"), fail = n("failures"), err = n("errors"), skip = n("skipped") ?? 0;
      if (tests === null || fail === null || err === null || [tests, fail, err, skip].some(Number.isNaN)) return NE("test output has malformed counts");
      if (fail > 0 || err > 0) return { status: "failed" };
      if (skip > tests) return NE("skipped exceeds tests");
      suite = { tests, skip, cases: 0, skips: 0, sum_tests: 0, sum_skipped: 0, kids: 0 };
    }
    const owner = cur();
    const top2 = stack[stack.length - 1];
    if (name === "testsuite" && top2 && top2.name !== "testsuites" && top2.name !== "testsuite") return NE("suite is not a child of testsuites or testsuite");
    if (name === "testcase") { if (!top2 || top2.name !== "testsuite") return NE("testcase is not a direct child of a testsuite"); owner.cases++; }
    if (name === "skipped") { if (!top2 || top2.name !== "testcase" || top2.skipSeen) return NE("misplaced or duplicate skipped marker"); top2.skipSeen = true; owner.skips++; }
    if (self) { if (suite) { const e = closeSuite(suite); if (e) return e; addAgg(suite); } }
    else { if (stack.length >= 200) return NE("test output is nested too deeply"); stack.push({ name, suite, agg, owner: suite ?? owner }); }
  }
  if (stack.length) return NE("test output is truncated");
  if (summaryOnly) return NE("summary-only suite: counts declared without testcase evidence");
  if (multiRoot) return NE("test output has more than one root element");
  if (!suites) return NE("test output not recognised");
  return ran > 0 ? { status: "ok" } : NE("test output reports no executed tests");
}

// Lint scan, line by line. The rule: after a success summary, a line that mentions an error is ok only if (a) the WHOLE
// line is a clean statement (zero counts, "no errors", "error-free", "without errors", optionally with warning counts), or
// (b) it is a lint warning issue line "<location>: Warning: <message> [IssueId]". Any other line that mentions an error is
// failed (Error/Fatal severity, a positive count, a build abort) or unclear (never ok, only not-evaluated). Nothing is
// stripped out of a longer line. Lines that do not mention an error (or a lint failure, crash or issue) are ignored.
const NUM = "(\\d{1,30}(?:[ ,.'\u2019\u00a0\u202f\u2009]\\d{3}){0,10})";
const ZERO = "(?:no|zero|0{1,30})\\s+(?:(?:fatal|lint|more|other|new)\\s+)?errors?(?:\\s+(?:found|detected))?";
const CLAUSE = "(?:" + ZERO + "|(?:(?:fatal|lint)\\s+)?errors?(?:\\s+(?:count|found|total))?\\s*[:=]\\s*0{1,30}|error-free(?:\\s+(?:build|run|result|lint|project|module))?|without\\s+(?:any\\s+)?errors?|no\\s+warnings?|\\d{1,9}\\s+warnings?)(?:\\s+in\\s+(?:module\\s+)?[\\w:.-]{1,60})?";
const CLEAN_LINE = new RegExp("^\\s*(?:(?:information|info)\\s*:\\s*|lint\\s+(?:finished|completed|reported|found|result)\\s+(?:with\\s+)?|found\\s+)?" + CLAUSE + "(?:\\s*(?:,|;|\\band\\b)\\s*" + CLAUSE + "){0,8}\\s*[.!]?\\s*$", "i");
const SEVERITY_MARK = /\b(?:error|fatal)\s*:|\[(?:error|fatal)\]/i;
const SEVERITY_TEXT = /severity\s*[:=]\s*(?:error|fatal)/i; // a Warning line claiming an error severity is not a plain warning issue line
const WARNING_ISSUE = /^\s*(?:\S[^:\n]{0,300}:(?:\d+:)?\s*)?warning:\s.{1,500}\[[A-Za-z]\w{0,60}\]\s*$/i; // "<location>: Warning: message [IssueId]"
const LINT_COUNT = new RegExp(NUM + "\\s+(?:\\w+\\s+)?errors?\\b|\\berror(?:s|\\(s\\))?(?:\\s+(?:count|found|total))?\\s*[:=]\\s*" + NUM + "|\\berrors?\\s+(?:count|total)\\s+" + NUM + "|^\\s*errors?\\s+" + NUM + "\\s*$", "gim");
const LINT_ABORT = /Lint found (?:fatal )?errors|aborting build|Lint failed|Execution failed for task \S*lint|> Task \S+ FAILED|BUILD FAILED|Build failed with an exception/i;
const LINT_MENTION = /error|\berrs?\b|\bERR_|\(s\)|\bfatal\b|^\s*E:\s|\bcritical\b|\bcrash|exception|\b(?:found|reported|detected)\s+[a-z]*\s*(?:issues|problems|violations)\b|\b(?:issues?|problems?|violations?)\s*[:=]\s*\d/i;
function lintScan(out) {
  const pos = (t) => Number(String(t).replace(/\D/g, "")) > 0;
  let unclear = false;
  for (const line of out.split(/\r?\n/)) {
    if (LINT_ABORT.test(line)) return "failed";
    if (!LINT_MENTION.test(line)) continue;
    if (CLEAN_LINE.test(line)) continue;
    if (WARNING_ISSUE.test(line) && !SEVERITY_MARK.test(line) && !SEVERITY_TEXT.test(line) && !/\bfatal\b/i.test(line)) continue;
    if (SEVERITY_MARK.test(line) || /\bfatal\b/i.test(line)) return "failed";
    for (const m of line.matchAll(LINT_COUNT)) if (pos(m[1] ?? m[2] ?? m[3] ?? m[4])) return "failed";
    unclear = true;
  }
  return unclear ? "unclear" : "clean";
}

export function parseIngested(e) {
  if (!isObj(e) || typeof e.output !== "string" || !Number.isInteger(e.exitCode)) return { status: "not-evaluated", why: "ingested entry needs tool, integer exitCode and string output" };
  const out = e.output;
  if (e.tool === "apksigner") {
    if (e.exitCode !== 0 || /DOES NOT VERIFY/i.test(out)) return { status: "failed" };
    return /^Verifies\b/m.test(out) ? { status: "ok" } : { status: "not-evaluated", why: "apksigner output not recognised" };
  }
  if (e.tool === "bundletool") {
    if (e.exitCode !== 0 || /\bERROR\b|INVALID_BUNDLE/i.test(out)) return { status: "failed" };
    return /The App Bundle is valid/i.test(out) ? { status: "ok" } : { status: "not-evaluated", why: "bundletool output not recognised" };
  }
  if (e.tool === "lint") {
    // Every summary is read: any reported error wins over an earlier or later success line, even with exit code 0.
    const ms = [...out.matchAll(/(\d{1,30}) errors?, (\d{1,30}) warnings?/gi)];
    const scan = lintScan(out);
    if (ms.some((m) => Number(m[1]) > 0) || scan === "failed") return { status: "failed" };
    // An issue count above the reported warnings contradicts a success summary: the issues may only be warnings, so not-evaluated, never ok.
    const issues = [...out.matchAll(new RegExp(NUM + "\\s+(?:[a-z]+\\s+)?(?:issues?|problems?|violations?)\\b", "gi"))].reduce((a, m) => a + Number(m[1].replace(/\D/g, "")), 0);
    const warns = ms.reduce((a, m) => a + Number(m[2]), 0);
    const contradicted = issues > warns || scan === "unclear"; // an issue count above the warnings, or an error mentioned in unrecognised wording
    if (/No issues found/i.test(out) && e.exitCode === 0) return contradicted ? { status: "not-evaluated", why: "lint output contradicts itself: success summary and an issue count" } : { status: "ok" };
    if (ms.length) return e.exitCode !== 0 ? { status: "failed" } : contradicted ? { status: "not-evaluated", why: "lint issue count exceeds the reported warnings" } : { status: "ok" };
    return e.exitCode !== 0 ? { status: "failed" } : { status: "not-evaluated", why: "lint output not recognised" };
  }
  if (e.tool === "test") {
    // JUnit XML <testsuite tests= failures= errors=> (supplied file text) or a Gradle "N tests completed, M failed" line.
    if (e.exitCode !== 0) return { status: "failed" };
    if (out.length > 1048576) return { status: "not-evaluated", why: "test output exceeds the size limit" };
    // Any reported failure marker wins over a clean-looking suite; the contradiction is never ok.
    const gs = [...out.matchAll(/(\d{1,30}) tests? completed, (\d{1,30}) failed/gi)];
    if (gs.some((m) => Number(m[2]) > 0)) return { status: "failed" };
    if (/> Task \S+ FAILED|There were failing tests|BUILD FAILED|(^|[ \t])FAILED[ \t]*$/m.test(out)) return { status: "failed" };
    if (out.includes("<testsuite")) return junit(out);
    if (gs.length) return { status: "not-evaluated", why: "gradle summary lists no failures but no per-suite counts" };
    return { status: "not-evaluated", why: "test output not recognised" };
  }
  return { status: "not-evaluated", why: "unknown tool " + String(e.tool) };
}

const SIGNING = { mode: ["play-app-signing", "self-managed"] };
const KEYS = { [NS]: ["coreVersion", "codeSigning", "storeDistribution", "ingested"], codeSigning: ["mode", "keystoreFingerprint", "keystoreNotAfter"], storeDistribution: ["track", "versionCode"], entry: ["tool", "exitCode", "output", "claimedStatus"] };
const unknownKeys = (o, allowed, path, errors) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push("unknown " + path + " field: " + k); };

// Evaluates only the Android namespace. Core rules are judged by the pinned core evaluator (see evaluateProfile).
export function evaluateNamespace(record, now) {
  const errors = [], notEvaluated = [];
  const p = record[NS];
  if (p === undefined) return { errors, notEvaluated: ["android profile absent"] };
  if (!isObj(p)) return { errors: ["android must be an object"], notEvaluated };
  unknownKeys(p, KEYS[NS], "android", errors);
  if (p.coreVersion !== "0.1.0") errors.push("android.coreVersion must equal the pinned core version 0.1.0");
  const s = p.codeSigning;
  if (s === undefined) notEvaluated.push("android.codeSigning absent");
  else if (!isObj(s)) errors.push("android.codeSigning must be an object");
  else {
    unknownKeys(s, KEYS.codeSigning, "android.codeSigning", errors);
    if (!SIGNING.mode.includes(s.mode)) errors.push("android.codeSigning.mode must be play-app-signing or self-managed");
    if (s.keystoreFingerprint !== undefined && !(typeof s.keystoreFingerprint === "string" && HEX64.test(s.keystoreFingerprint))) errors.push("android.codeSigning.keystoreFingerprint must be a sha256 hex fingerprint");
    for (const f of ["keystoreNotAfter"]) {
      if (s[f] === undefined) { notEvaluated.push("android.codeSigning." + f + " absent"); continue; }
      if (typeof s[f] !== "string" || !DATE.test(s[f]) || Number.isNaN(Date.parse(s[f]))) { errors.push("android.codeSigning." + f + " must be an ISO date"); continue; }
      if (!(now instanceof Date)) notEvaluated.push("android.codeSigning." + f + " expiry not evaluated: no clock supplied");
      else if (Date.parse(s[f]) <= now.getTime()) errors.push("android.codeSigning." + f + " is expired");
    }
  }
  if (p.storeDistribution !== undefined) { if (!isObj(p.storeDistribution)) errors.push("android.storeDistribution must be an object"); else unknownKeys(p.storeDistribution, KEYS.storeDistribution, "android.storeDistribution", errors); }
  if (p.ingested === undefined) notEvaluated.push("android.ingested absent");
  else if (!Array.isArray(p.ingested)) errors.push("android.ingested must be an array");
  else if (p.ingested.length === 0) notEvaluated.push("android.ingested is empty: no tool evidence supplied");
  else for (const [i, e] of p.ingested.entries()) {
    if (isObj(e)) unknownKeys(e, KEYS.entry, "android.ingested[" + i + "]", errors);
    const r = parseIngested(e);
    if (r.status === "failed") errors.push("android.ingested[" + i + "] reports a failed " + e.tool + " result");
    else if (r.status === "not-evaluated") notEvaluated.push("android.ingested[" + i + "]: " + r.why);
    if (isObj(e) && e.claimedStatus !== undefined && e.claimedStatus !== r.status) errors.push("android.ingested[" + i + "] claimedStatus contradicts the parsed output");
  }
  return { errors, notEvaluated };
}

// Criterion 5: the core verdict comes from the pinned core evaluator (injected, never reimplemented here). The profile
// can only make the outcome stricter; a core reject or not-evaluated is never upgraded.
export function evaluateProfile(record, coreEvaluate, now) {
  const core = coreEvaluate(record);
  if (core.verdict === "reject") return core; // never read a record the core refused (it may be hostile, e.g. accessors)
  const own = evaluateNamespace(record && typeof record === "object" ? record : {}, now);
  const errors = [...core.errors, ...own.errors.map((e) => "android: " + e)];
  const notEvaluated = [...core.notEvaluated, ...own.notEvaluated.map((e) => "android: " + e)];
  const verdict = errors.length ? "reject" : notEvaluated.length ? "not-evaluated" : "pass";
  return { verdict, errors, notEvaluated };
}
