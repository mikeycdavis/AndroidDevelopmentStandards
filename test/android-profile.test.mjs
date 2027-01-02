import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyPin, parseIngested, evaluateProfile, evaluateNamespace } from "../experimental/android-profile.mjs";

const pin = JSON.parse(readFileSync(new URL("../profile/core-pin.json", import.meta.url), "utf8"));
// The pinned core checkout is required by the core-dependent tests. Absence fails loudly; it never skips.
const CORE_DIR = resolve(process.env.SWT_CORE_DIR ?? new URL("../../SoftwareTestingStandards", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const schemaPath = join(CORE_DIR, pin.schemaPath);
const needCore = () => assert.ok(verifyPin(pin, schemaPath).ok, "pinned SoftwareTestingStandards core checkout not found or schema hash differs; set SWT_CORE_DIR");
const { evaluate } = await import(pathToFileURL(join(CORE_DIR, "experimental/check-release-evidence.mjs")).href).catch(() => ({ evaluate: () => { throw new Error("core checker unavailable; set SWT_CORE_DIR"); } }));
const NOW = new Date("2026-11-23T00:00:00Z");
const FP = "a".repeat(64);
const good = () => ({
  artifact: { digest: "sha256:aa" }, source: { dirty: false }, tests: [{ id: "t1" }],
  testRuns: [{ testId: "t1", evidenceKind: "automated", artifactDigest: "sha256:aa", command: "gradlew test", exitCode: 0 }],
  signing: { status: "ingested" }, stage: "production",
  android: { coreVersion: "0.1.0", codeSigning: { mode: "self-managed", keystoreFingerprint: FP, keystoreNotAfter: "2027-06-01" },
    ingested: [{ tool: "apksigner", exitCode: 0, output: "Verifies\nVerified using v2 scheme (APK Signature Scheme v2): true" }] },
});
const run = (r, now = NOW) => evaluateProfile(r, evaluate, now);

test("pin records core 0.1.0, source commit and schema hash", () => {
  assert.equal(pin.coreVersion, "0.1.0");
  assert.equal(pin.sourceCommit, "67f0783c1c1d88ae7f9ad7f3992f6d3fad965d0c");
  assert.equal(pin.schemaSha256LfNormalised, "a8be81341477d21507812a59563514e474b1fe89e2a9e0fef7c9cf224594130a");
});
test("criterion 1: the pinned schema matches; a missing file or a differing hash fails", () => {
  needCore();
  const dir = mkdtempSync(join(tmpdir(), "and-pin-"));
  assert.equal(verifyPin(pin, join(dir, "absent.json")).ok, false);
  const p = join(dir, "s.json"); writeFileSync(p, readFileSync(schemaPath, "utf8") + " ");
  assert.match(verifyPin(pin, p).errors[0], /differs from the pin/);
  assert.equal(verifyPin({}, schemaPath).ok, false);
});
test("criterion 1: this repository holds no copy of the core schema", () => {
  const walk = (d) => readdirSync(d).flatMap((n) => { if (n === ".git" || n === "node_modules") return []; const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
  assert.deepEqual(walk(resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))).filter((p) => /release-evidence\.core.*schema/.test(p)), []);
});
test("a valid record passes; the profile only adds fields", () => { needCore(); assert.equal(run(good()).verdict, "pass"); });
test("criterion 2: a profile field that redefines a core field is rejected", () => {
  needCore(); const r = good(); r.android.stage = "internal";
  assert.equal(run(r).verdict, "reject");
  assert.ok(run(r).errors.some((e) => /redefines a core field/.test(e)));
});
test("criterion 4: absence is never a pass", () => {
  needCore();
  const a = good(); delete a.android; assert.equal(run(a).verdict, "not-evaluated");
  const b = good(); delete b.android.ingested; assert.equal(run(b).verdict, "not-evaluated");
  assert.equal(run(good(), null).verdict, "not-evaluated"); // no clock, expiry not evaluated
  const c = good(); delete c.android.codeSigning; assert.equal(run(c).verdict, "not-evaluated");
});
test("criterion 4: failed ingested results reject; unrecognised output is not-evaluated", () => {
  needCore();
  const f = good(); f.android.ingested = [{ tool: "apksigner", exitCode: 1, output: "DOES NOT VERIFY ERROR: JAR signer" }];
  assert.equal(run(f).verdict, "reject");
  const u = good(); u.android.ingested = [{ tool: "apksigner", exitCode: 0, output: "something else" }];
  assert.equal(run(u).verdict, "not-evaluated");
  const l = good(); l.android.ingested = [{ tool: "apksigner", exitCode: 0, output: "Verifies", claimedStatus: "failed" }];
  assert.ok(run(l).errors.some((e) => /contradicts/.test(e)));
});
test("criterion 4: core signing.status failed rejects", () => { needCore(); const r = good(); r.signing.status = "failed"; assert.equal(run(r).verdict, "reject"); });
test("criterion 3: ingestion parsers", () => {
  assert.equal(parseIngested({ tool: "apksigner", exitCode: 0, output: "Verifies" }).status, "ok");
  assert.equal(parseIngested({ tool: "apksigner", exitCode: 1, output: "DOES NOT VERIFY" }).status, "failed");
  assert.equal(parseIngested({ tool: "apksigner", exitCode: 0, output: "" }).status, "not-evaluated");
  assert.equal(parseIngested({ tool: "bundletool", exitCode: 0, output: "The App Bundle is valid" }).status, "ok");
  assert.equal(parseIngested({ tool: "bundletool", exitCode: 1, output: "ERROR: bad" }).status, "failed");
  assert.equal(parseIngested({ tool: "bundletool", exitCode: 0, output: "hmm" }).status, "not-evaluated");
  assert.equal(parseIngested({ tool: "lint", exitCode: 0, output: "No issues found." }).status, "ok");
  assert.equal(parseIngested({ tool: "lint", exitCode: 1, output: "2 errors, 1 warnings" }).status, "failed");
  assert.equal(parseIngested({ tool: "lint", exitCode: 0, output: "weird" }).status, "not-evaluated");
  assert.equal(parseIngested({ tool: "mystery", exitCode: 0, output: "ok" }).status, "not-evaluated");
  assert.equal(parseIngested({ tool: "apksigner", exitCode: "0", output: "Verifies" }).status, "not-evaluated");
  assert.equal(parseIngested(null).status, "not-evaluated");
});
test("criterion 6: expired certificates, bad fingerprints and unknown fields reject", () => {
  const e = (mut) => { const r = good(); mut(r.android); return evaluateNamespace(r, NOW).errors; };
  assert.ok(e((a) => { a.codeSigning.keystoreNotAfter = "2025-01-01"; }).some((x) => /expired/.test(x)));
  assert.ok(e((a) => { a.codeSigning.keystoreFingerprint = "zz"; }).length > 0);
  assert.ok(e((a) => { a.extra = 1; }).some((x) => /unknown android field/.test(x)));
  assert.ok(e((a) => { a.coreVersion = "0.2.0"; }).length > 0);
});
test("criterion 6: secret material in evidence is rejected without being echoed", () => {
  needCore();
  const r = good(); r.android.ingested[0].output = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
  const v = run(r);
  assert.equal(v.verdict, "reject");
  assert.ok(!JSON.stringify(v).includes("MIIEvQ"));
});
test("a hostile record is not read by the profile: accessors are never invoked", () => {
  needCore(); let calls = 0; const r = good();
  Object.defineProperty(r.android, "codeSigning", { enumerable: true, get() { calls++; return {}; } });
  assert.equal(run(r).verdict, "reject"); assert.equal(calls, 0);
});

// #27: ingestion parser for test output (frozen #4 criterion 3 names "test outputs"). Reads supplied text only.
const T = (output, exitCode = 0) => parseIngested({ tool: "test", exitCode, output });
const JU_OK = '<?xml version="1.0"?><testsuite name="a.B" tests="3" skipped="0" failures="0" errors="0"><testcase name="x"/><testcase name="y"/><testcase name="z"/></testsuite>';
test("#27 positive: JUnit XML with tests run and no failures is ok", () => {
  assert.equal(T(JU_OK).status, "ok");
  assert.equal(T('<testsuites><testsuite tests="2" failures="0" errors="0"><testcase name="a"/><testcase name="b"/></testsuite><testsuite tests="1" failures="0" errors="0"><testcase name="c"/></testsuite></testsuites>').status, "ok");
});
test("#27 positive: failures or errors, or a non-zero exit code, are failed", () => {
  assert.equal(T('<testsuite tests="3" failures="1" errors="0"/>').status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="2"/>').status, "failed");
  assert.equal(T(JU_OK, 1).status, "failed");
  assert.equal(T("5 tests completed, 2 failed\nFAILURE: Build failed with an exception.", 1).status, "failed");
});
test("#27 malformed: zero tests, bad counts and truncated XML are never ok", () => {
  assert.equal(T('<testsuite tests="0" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="x" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="3" failures="0"').status, "not-evaluated");
  assert.equal(T("").status, "not-evaluated");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"><testcase name="a"/><testcase name="b"/><testcase name="c"/></testsuite><testsuite tests="1" failures="1" errors="0"/>').status, "failed");
});
test("#27 unsupported: BUILD SUCCESSFUL without test counts and other formats are not-evaluated", () => {
  assert.equal(T("BUILD SUCCESSFUL in 5s").status, "not-evaluated");
  assert.equal(T('{"tests":3,"failures":0}').status, "not-evaluated");
  assert.equal(parseIngested({ tool: "test", exitCode: "0", output: JU_OK }).status, "not-evaluated");
});
test("#27 the profile rejects a failed test result and does not echo the output", () => {
  needCore();
  const r = good(); r.android.ingested.push({ tool: "test", exitCode: 1, output: '<testsuite tests="3" failures="1" errors="0"/>' });
  const v = run(r); assert.equal(v.verdict, "reject"); assert.ok(v.errors.some((e) => /failed test result/.test(e)));
  const u = good(); u.android.ingested.push({ tool: "test", exitCode: 0, output: "BUILD SUCCESSFUL" });
  assert.equal(run(u).verdict, "not-evaluated");
});

// Criterion 5 (fixture-only): core 0.1.0 identity and execution-evidence rules still bind when the profile is present.
test("criterion 5: missing or empty tests[] never passes", () => {
  needCore();
  const a = good(); delete a.tests; assert.equal(run(a).verdict, "reject");
  const b = good(); b.tests = []; assert.equal(run(b).verdict, "reject");
});
test("criterion 5: a required test with no testRuns[] entry, or a run for an unknown test, never passes", () => {
  needCore();
  const a = good(); a.testRuns = []; assert.equal(run(a).verdict, "reject");
  const b = good(); b.tests.push({ id: "t2" }); assert.equal(run(b).verdict, "reject");
  const c = good(); c.testRuns[0].testId = "unknown"; assert.equal(run(c).verdict, "reject");
});
test("criterion 5: duplicate or blank test ids and a non-array testRuns never pass", () => {
  needCore();
  const a = good(); a.tests = [{ id: "t1" }, { id: "t1" }]; assert.equal(run(a).verdict, "reject");
  const b = good(); b.tests = [{ id: " " }]; assert.equal(run(b).verdict, "reject");
  const c = good(); c.testRuns = "x"; assert.equal(run(c).verdict, "reject");
});

// #27 review hardening (independent review of b9628a8): incomplete or contradictory evidence is never ok.
test("#27 hardening: all-skipped suites, comments, CDATA and truncation after a complete tag are not ok", () => {
  assert.equal(T('<testsuite tests="3" skipped="3" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<!-- <testsuite tests="5" failures="0" errors="0"> -->').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><![CDATA[x]]></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuites><testsuite tests="3" failures="0" errors="0"><testcase name="a"/>').status, "not-evaluated");
});
test("#27 hardening: failure or error elements and mixed Gradle failures win over a clean suite", () => {
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"><failure/></testcase></testsuite>').status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"/>\n5 tests completed, 2 failed').status, "failed");
  assert.equal(T('<testsuite x-tests="9" failures="0" errors="0"/>').status, "not-evaluated");
});
test("#27 hardening: oversized or adversarial output is bounded and not-evaluated", () => {
  const t0 = Date.now();
  assert.equal(T("<testsuite ".repeat(60000)).status, "not-evaluated");
  assert.equal(T("1".repeat(100000)).status, "not-evaluated");
  assert.ok(Date.now() - t0 < 2000);
});

// #27 second review (3a8923c): decoy attributes and later Gradle summary lines.
test("#27 hardening 2: a single-quoted decoy attribute and a later Gradle failure line are not ok", () => {
  assert.equal(T(`<testsuite name='x failures="0" errors="0" tests="3"' tests="3" failures="2" errors="0"></testsuite>`).status, "not-evaluated");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"/>\n1 tests completed, 0 failed\n3 tests completed, 2 failed').status, "failed");
  assert.equal(T("5 tests completed, 0 failed\n3 tests completed, 2 failed").status, "failed");
});

// #27 third review (b54fac4, subagent + Codex): structural strictness.
test("#27 hardening 3: structurally invalid or contradictory XML and Gradle markers are never ok", () => {
  const S = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(`<testsuites>${S}<testsuite tests="2" failures="1"`).status, "not-evaluated"); // truncated after a complete suite
  assert.equal(T('<testsuite tests="3" skipped = "3" failures="0" errors="0"/>').status, "not-evaluated"); // spaced attribute still counts
  assert.equal(T('<testsuite tests="1" failures="0" failures="1" errors="0"/>').status, "not-evaluated"); // duplicate attribute
  assert.equal(T(`${S}\n3 tests completed, 1000000000 failed`).status, "failed"); // ten digit count
  assert.equal(T(`${S}\n> Task :app:test FAILED`).status, "failed");
  assert.equal(T(`${S}\nThere were failing tests. See the report`).status, "failed");
  assert.equal(T('<testsuite tests="1" skipped="0" failures="0" errors="0"><testcase name="a"><skipped/></testcase></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite name="</testsuite>" tests="1" failures="0" errors="0"><testcase name="a"/>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"><flakyFailure/></testcase></testsuite>').status, "not-evaluated");
});
test("#27 hardening 3: positive controls still ok", () => {
  assert.equal(T('<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="a" tests="2" skipped="1" failures="0" errors="0"><testcase name="x"/><testcase name="y"><skipped/></testcase><system-out>a &lt; b > c</system-out></testsuite>').status, "ok");
  assert.equal(T('<testsuites><testsuite tests="2" failures="0" errors="0"><testcase name="a"/><testcase name="b"/></testsuite></testsuites>').status, "ok");
});

// #27 fourth review (6d4a57f, Codex): text outside tags and per-suite skip/testcase reconciliation.
test("#27 hardening 4: stray text outside the document and contradictory testcase counts are never ok", () => {
  const S = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(`${S}\ntestsuite tests="1" failures="1"`).status, "not-evaluated");
  assert.equal(T(`noise ${S}`).status, "not-evaluated");
  assert.equal(T('<testsuite tests="2" skipped="1" failures="0" errors="0"><testcase name="a"/><testcase name="b"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"><testcase name="a"/></testsuite>').status, "not-evaluated"); // declared 3, one case
  // discrepancies in separate suites do not cancel
  assert.equal(T('<testsuites><testsuite tests="2" skipped="1" failures="0" errors="0"><testcase name="a"/><testcase name="b"/></testsuite><testsuite tests="2" skipped="0" failures="0" errors="0"><testcase name="c"><skipped/></testcase><testcase name="d"/></testsuite></testsuites>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"><skipped/></testcase></testsuite>').status, "not-evaluated");
});

// #27 fifth review (6d4a57f subagent): root counts, prefixed elements, per-test Gradle lines, XML whitespace, inherited keys.
test("#27 hardening 5: root testsuites counts, prefixed failures, per-test FAILED lines and non-XML whitespace", () => {
  const C = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(`<testsuites tests="3" failures="2" errors="0">${C}</testsuites>`).status, "failed");
  assert.equal(T(`<testsuites tests="3" failures="0" errors="1">${C}</testsuites>`).status, "failed");
  assert.equal(T(`<testsuites tests="1" failures="x">${C}</testsuites>`).status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"><x:failure/></testcase></testsuite>').status, "not-evaluated");
  assert.equal(T(`${C}\nFooTest > bar FAILED`).status, "failed");
  assert.equal(T('<testsuite\u00a0tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0" constructor="1" toString="2"><testcase name="a"/></testsuite>').status, "ok");
  assert.equal(T(`<testsuites tests="1" failures="0" errors="0">${C}</testsuites>`).status, "ok");
});

// #27 sixth review (70257af, Codex): aggregate counts, impossible skipped counts, closing-tag attributes.
test("#27 hardening 6: aggregate mismatch, skipped over tests and closing-tag attributes are never ok", () => {
  const C = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(`<testsuites tests="10" failures="0" errors="0">${C}</testsuites>`).status, "not-evaluated");
  assert.equal(T(`<testsuites tests="2" failures="0" errors="0">${C}${C}</testsuites>`).status, "ok");
  assert.equal(T(`${C}<testsuite tests="1" skipped="2" failures="0" errors="0"/>`).status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite failures="1">').status, "not-evaluated");
});

// #27 seventh review (70257af subagent): nested suite declarations and deep nesting cost.
test("#27 hardening 7: contradictory nested suites and deep nesting are never ok and stay fast", () => {
  assert.equal(T('<testsuites><testsuite tests="5" failures="0" errors="0"><testsuite tests="1" failures="0" errors="0" skipped="1"><testcase name="a"><skipped/></testcase></testsuite></testsuite></testsuites>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite></testsuite>').status, "ok");
  const t0 = Date.now();
  assert.equal(T('<testsuite tests="1" failures="0" errors="0">' + "<a>".repeat(300000)).status, "not-evaluated");
  assert.ok(Date.now() - t0 < 2000);
});

// #27 eighth review (Codex): unsupported structures are not-evaluated rather than reconciled.
test("#27 hardening 8: nested or self-closing testsuites and suites mixing testcases with child suites are not ok", () => {
  const S = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(`<testsuites>${S}<testsuites tests="10" skipped="20"/></testsuites>`).status, "not-evaluated");
  assert.equal(T(`<testsuites tests="1"><testsuites tests="1">${S}</testsuites></testsuites>`).status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><testsuite tests="5" failures="0" errors="0"/></testsuite>').status, "not-evaluated");
});

test("#27 hardening 9: more than one root element is not ok", () => {
  const C = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T(C + C).status, "not-evaluated");
  assert.equal(T(`<testsuites tests="99" failures="0"/>${C}`).status, "not-evaluated");
  assert.equal(T(C).status, "ok");
});

// #27 ninth review (Codex): structural placement of suites, testcases and skip markers.
test("#27 hardening 10: misplaced suites, testcases and duplicate or misplaced skip markers are not ok", () => {
  assert.equal(T('<testsuites tests="0" skipped="0"><wrapper><testsuite tests="1" failures="0" errors="0"/></wrapper></testsuites>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="3" skipped="2" failures="0" errors="0"><testcase name="a"><skipped/><skipped/></testcase><testcase name="b"/><testcase name="c"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" skipped="1" failures="0" errors="0"><skipped/><testcase name="a"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><w><testcase name="a"/></w></testsuite>').status, "not-evaluated");
});

test("#27 hardening 11: an XML declaration is accepted only once, at the start", () => {
  const C = '<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>';
  assert.equal(T('<?xml version="1.0"?>' + C).status, "ok");
  assert.equal(T('<?xml version="1.0"?><?xml version="1.0"?>' + C).status, "not-evaluated");
  assert.equal(T(C + '<?xml version="1.0"?>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><?xml version="1.0"?><testcase name="a"/></testsuite>').status, "not-evaluated");
});

// Coordinator decision (reversible): CDATA is inert text only inside system-out and system-err; elsewhere it stays not-evaluated.
test("#27 CDATA: inert inside system-out/system-err, not-evaluated elsewhere or when unterminated", () => {
  const W = (inner, tag = "system-out") => `<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><${tag}>${inner}</${tag}></testsuite>`;
  assert.equal(T(W("<![CDATA[]]>")).status, "ok"); // Gradle's empty block
  assert.equal(T(W("<![CDATA[<failure/> <testsuite tests=\"9\" failures=\"9\">]]>", "system-err")).status, "ok"); // failure-like markup is inert text
  assert.equal(T(W("<![CDATA[never closed")).status, "not-evaluated"); // unterminated
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"><![CDATA[x]]></testcase></testsuite>').status, "not-evaluated"); // elsewhere
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><![CDATA[x]]></testsuite>').status, "not-evaluated");
  assert.equal(T('<![CDATA[x]]><testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>').status, "not-evaluated");
});
test("#27 CDATA: a Gradle-shaped TEST-*.xml report is ok", () => {
  const g = '<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="com.x.FooTest" tests="2" skipped="0" failures="0" errors="0" timestamp="2026-12-31T00:00:00" hostname="h" time="0.01">\n  <properties/>\n  <testcase name="a" classname="com.x.FooTest" time="0.005"/>\n  <testcase name="b" classname="com.x.FooTest" time="0.005"/>\n  <system-out><![CDATA[]]></system-out>\n  <system-err><![CDATA[]]></system-err>\n</testsuite>\n';
  assert.equal(T(g).status, "ok");
});

// Codex at f6c3c5e: entity and declaration syntax.
test("#27 hardening 12: bare ampersands, stray ]]> and malformed declarations are not ok; valid entities are", () => {
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a & b"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><system-out>x & y</system-out></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><system-out>a]]>b</system-out></testsuite>').status, "not-evaluated");
  assert.equal(T('<?xml nonsense?><testsuite tests="1" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a &amp; b &#38; &lt;"/><system-out>x &gt; y &amp; z</system-out></testsuite>').status, "ok");
  assert.equal(T('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite>').status, "ok");
});

test("#27 hardening 13: illegal XML characters and numeric references are not ok", () => {
  const W = (n) => `<testsuite tests="1" failures="0" errors="0"><testcase name="${n}"/></testsuite>`;
  for (const bad of ["a&#0;b", "a&#x110000;b", "a&#xD800;b", "a&#8;b", "a\u0000b", "a\u0001b"]) assert.equal(T(W(bad)).status, "not-evaluated", bad);
  for (const good of ["a&#9;b", "a&#x41;b", "a&#x10FFFF;b"]) assert.equal(T(W(good)).status, "ok", good);
});

test("#27 hardening 14: illegal characters inside CDATA and attribute names starting with a digit are not ok", () => {
  const W = (inner) => `<testsuite tests="1" failures="0" errors="0"><testcase name="a"/><system-out>${inner}</system-out></testsuite>`;
  assert.equal(T(W("<![CDATA[a\u0000b]]>")).status, "not-evaluated");
  assert.equal(T(W("<![CDATA[a\u0001b]]>")).status, "not-evaluated");
  assert.equal(T(W("<![CDATA[a\tb\r\n<failure/>]]>")).status, "ok");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0" 1="x"><testcase name="a"/></testsuite>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0" -a="x"><testcase name="a"/></testsuite>').status, "not-evaluated");
});

// Owner decision 2027-01-01: suites that declare counts without testcase evidence are not-evaluated.
test("summary-only suites are not-evaluated, failures still win", () => {
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<testsuites><testsuite tests="2" failures="0" errors="0"/></testsuites>').status, "not-evaluated");
  assert.equal(T('<testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite><testsuite tests="3" failures="0" errors="0"/>').status, "not-evaluated");
  assert.equal(T('<testsuites><testsuite tests="1" failures="0" errors="0"><testcase name="a"/></testsuite><testsuite tests="3" failures="0" errors="0"/></testsuites>').status, "not-evaluated");
  assert.equal(T('<testsuites><testsuite tests="3" failures="0" errors="0"/><testsuite tests="1" failures="1" errors="0"/></testsuites>').status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"/>', 1).status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"/>\n2 tests completed, 1 failed').status, "failed");
  assert.equal(T(JU_OK).status, "ok"); // testcase evidence still ok
});

// Owner-requested (2027-01-01): a failure inside an otherwise summary-only suite still fails.
test("failure inside an otherwise summary-only suite is failed", () => {
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"><failure message="x"/></testsuite>').status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"><error message="x"/></testsuite>').status, "failed");
  assert.equal(T('<testsuites><testsuite tests="3" failures="0" errors="0"/><testsuite tests="2" failures="0" errors="0"><failure message="x"/></testsuite></testsuites>').status, "failed");
  assert.equal(T('<testsuites><testsuite tests="2" failures="0" errors="0"><error message="x"/></testsuite><testsuite tests="3" failures="0" errors="0"/></testsuites>').status, "failed");
  assert.equal(T('<testsuite tests="3" failures="0" errors="0"><skipped/></testsuite>').status, "not-evaluated");
});

// Reviewer findings A1 and A2 (2027-01-02): regression tests, written before the fix.
test("A1: empty ingested evidence never passes, including at production", () => {
  needCore();
  for (const stage of ["internal", "test", "staged", "production"]) {
    const r = good(); r.stage = stage; r.android.ingested = [];
    const v = run(r);
    assert.notEqual(v.verdict, "pass", "stage " + stage);
    assert.ok(v.notEvaluated.some((m) => /android\.ingested is empty/.test(m)) || v.verdict === "reject", "stage " + stage);
  }
  const o = good(); o.android.ingested = [{ tool: "lint", exitCode: 0, output: "" }];
  assert.notEqual(run(o).verdict, "pass"); // an entry with empty output is also not evidence
  assert.equal(run(good()).verdict, "pass"); // control: real evidence still passes
});
test("A2: any reported lint error overrides an earlier success summary, even with exit code 0", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  assert.equal(L("No issues found.\n5 errors, 2 warnings"), "failed");
  assert.equal(L("0 errors, 2 warnings\n3 errors, 1 warnings"), "failed");
  assert.equal(L("3 errors, 1 warnings\nNo issues found."), "failed");
  assert.equal(L("0 errors, 0 warnings\n0 errors, 1 warnings\n1 error, 0 warnings"), "failed");
  assert.equal(L("No issues found."), "ok"); // controls
  assert.equal(L("0 errors, 2 warnings"), "ok");
  assert.equal(L("0 errors, 2 warnings\n0 errors, 1 warnings"), "ok");
  assert.equal(L("weird"), "not-evaluated");
  const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: "No issues found.\n5 errors, 2 warnings" });
  needCore(); assert.equal(run(r).verdict, "reject");
});

// Oracle finding O1 (2027-01-02): every wording of a reported lint error must override a success summary. Written before the fix.
test("O1: lint errors in any common wording override a success summary, even with exit code 0", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  const ERR_LINE = "src/a.xml:3: Error: Hardcoded string [HardcodedText]";
  const bad = [
    "No issues found.\n3 errors",
    "3 errors\nNo issues found.",
    "No issues found.\n5 errors and 2 warnings",
    "No issues found.\n" + ERR_LINE,
    ERR_LINE + "\nNo issues found.",
    "0 errors, 0 warnings\n" + ERR_LINE,
    "0 errors, 2 warnings\nLint found errors in the project; aborting build.",
    "Lint found errors in the project; aborting build.\n0 errors, 2 warnings",
    "1,000 errors, 2 warnings",
    "No issues found.\n1,000 errors",
    "No issues found.\n1 error",
    "No issues found.\nLint found 3 errors, 2 warnings",
    "No issues found.\nsrc/B.java:10:5: Fatal: Missing permission [MissingPermission]",
    "No issues found.\nFatal: crash in detector",
    "0 errors, 1 warnings\nErrors: 3",
    "No issues found.\nExecution failed for task ':app:lintDebug'.",
    "No issues found.\n[lint] 2 ERRORS",
    "No issues found.\nError count: 2",
    "No issues found.\n[Error] a.xml",
    "No issues found.\nLint failed",
    "No issues found.\nBUILD FAILED in 3s",
    "No issues found.\n2 fatal errors",
    "No issues found.\n2 lint errors",
    "No issues found.\nerror(s): 2",
  ];
  for (const o of bad) assert.equal(L(o), "failed", JSON.stringify(o));
  // controls: these must not become failed
  assert.equal(L("No issues found."), "ok");
  assert.equal(L("0 errors, 2 warnings"), "ok");
  assert.equal(L("0 errors, 2 warnings\nsrc/a.xml:3: Warning: Unused error handler [UnusedResources]"), "ok");
  assert.equal(L("No issues found.\nNote: error handling is documented"), "not-evaluated"); // a non-Warning line that mentions an error is unclear
  assert.equal(L("No errors or warnings"), "not-evaluated");
  assert.equal(L("warning: the word error appears here"), "not-evaluated");
  assert.equal(L("2 warnings, 0 errors"), "not-evaluated");
  assert.equal(L("No issues found.\nNo fatal errors"), "ok");
  assert.equal(L("No issues found.\n0 fatal errors, 0 lint errors"), "ok");
  assert.equal(L("weird"), "not-evaluated");
  assert.equal(L("0 errors, 0 warnings\n00 errors, 0 warnings"), "ok");
  for (const o of ["No issues found.\n3 errors", "No issues found.\n" + ERR_LINE]) {
    const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: o });
    needCore(); assert.equal(run(r).verdict, "reject", JSON.stringify(o));
  }
});

// Coordinator follow-up to O1 (2027-01-02): remaining wordings. Written before the fix.
test("O1b: bare Errors N and a count-less fatal error fail; contradictory N issues found is not-evaluated", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  for (const o of ["No issues found.\nErrors 2", "No issues found.\nerrors 1", "0 errors, 2 warnings\nErrors 1,000", "No issues found.\nlint: fatal error", "No issues found.\nFatal error in detector", "0 errors, 0 warnings\nFatal errors occurred"]) assert.equal(L(o), "failed", JSON.stringify(o));
  for (const o of ["No issues found.\n3 issues found", "No issues found.\n1 issue found", "No issues found.\nLint found 3 issues", "0 errors, 0 warnings\n3 issues found"]) assert.equal(L(o), "not-evaluated", JSON.stringify(o));
  // controls keep their results
  assert.equal(L("No issues found."), "ok");
  assert.equal(L("0 errors, 2 warnings"), "ok");
  assert.equal(L("0 errors 2 warnings"), "not-evaluated");
  assert.equal(L("0 errors, 2 warnings\n2 issues found"), "ok");
  assert.equal(L("No issues found.\n0 issues found"), "ok");
  assert.equal(L("No issues found.\nNo fatal errors"), "ok");
  assert.equal(L("No issues found.\n0 fatal errors"), "ok");
  assert.equal(L("No errors or warnings"), "not-evaluated");
  assert.equal(L("0 errors, 2 warnings\nsrc/a.xml:3: Warning: Unused error handler [UnusedResources]"), "ok");
  const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: "No issues found.\nErrors 2" });
  needCore(); assert.equal(run(r).verdict, "reject");
});

// Oracle R1 (2027-01-02, head c62cb50): settle the general rule, not another wording. Written before the fix.
test("R1: a line that mentions an error is failed when clear, not-evaluated when unclear, and never ok", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  const LOC = "app/src/main/res: Error: Missing folder [SomeId]";
  const fails = [LOC, "src/main/AndroidManifest.xml: Error: Missing label [MissingLabel]", "build.gradle: Fatal: cannot parse [ParseError]",
    "0 errors in module a, 2 errors in module b", "0 errors in module a, 2 ERRORS in module b", "res/values: ERROR: duplicate [DuplicateIds]",
    "Module app: error: 3 problems", "totals: 0 errors, 1 error", "Fatal problem in the detector", "errors: 0, errors: 4"];
  for (const e of fails) for (const head of ["No issues found.\n", "0 errors, 0 warnings\n"]) assert.equal(L(head + e), "failed", JSON.stringify(head + e));
  // unrecognised wording that still mentions an error is never ok
  for (const e of ["Problem severity=Error id=X", "errors were found", "There were errors", "Found errors while scanning", "Errors - see report", "An error occurred in detector",
    "Lint reported ERRORS in :app", "Err: Missing id", "ErrorProne found problems", "errors detected in 3 files", "severity: error", "The following errors occurred:"])
    for (const head of ["No issues found.\n", "0 errors, 0 warnings\n"]) assert.equal(L(head + e), "not-evaluated", JSON.stringify(head + e));
  // genuine clean output still passes
  for (const o of ["No issues found.", "0 errors, 2 warnings", "0 errors, 0 warnings", "No issues found.\nNo errors", "No issues found.\nzero errors detected", "No issues found.\nerror-free build",
    "0 errors in module a, 0 errors in module b\n0 errors, 0 warnings", "No issues found.\nres/layout.xml: Warning: Unused error handler [UnusedResources]",
    "No issues found.\nInformation: no errors detected", "No issues found.\n0 fatal errors, 0 lint errors", "No issues found.\nNo fatal errors"]) assert.equal(L(o), "ok", JSON.stringify(o));
  assert.equal(L("No errors or warnings"), "not-evaluated");
  // the same through evaluateProfile
  needCore();
  for (const o of ["No issues found.\n" + LOC, "0 errors, 0 warnings\nbuild.gradle: Fatal: cannot parse [ParseError]"]) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: o }); assert.equal(run(r).verdict, "reject", o); }
  for (const o of ["No issues found.\nerrors were found", "0 errors, 0 warnings\nProblem severity=Error id=X"]) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: o }); assert.notEqual(run(r).verdict, "pass", o); }
  const c = good(); c.android.ingested.push({ tool: "lint", exitCode: 0, output: "0 errors in module a, 0 errors in module b\n0 errors, 0 warnings" }); assert.equal(run(c).verdict, "pass");
});

// Oracle R3/R4 (2027-01-02, head f3216f9): an Error or Fatal issue line is never harmless, whatever its message says. Written before the fix.
test("R3/R4: error-severity lines fail whatever their message says; odd counts and unclear text are never ok", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  const heads = ["No issues found.\n", "0 errors, 0 warnings\n"];
  const fails = ["res/values/dimens.xml:4: Error: 0 is not a valid size [CustomSize]", "res/values/dimens.xml: Error: 0 is not a valid size [CustomSize]",
    "a.xml:1: Error: no errors expected here [X]", "a.xml:1: Error: error-free builds are required [X]", "a.xml:1: Error: 0 errors is not allowed [X]",
    "a.xml:1: Fatal: 0 [X]", "Error: 0 files found", "a.xml:3: Error: we cannot continue without errors", "[Error] 0 is wrong", "x: FATAL: zero errors reached [Y]",
    "a.xml:2: error: No errors\u2026 just kidding", "Found 1 000 errors", "Found 1.000 errors", "Found 1\u00a0000 errors", "1 000 errors, 2 warnings", "1,000 errors"];
  for (const e of fails) for (const h of heads) assert.equal(L(h + e), "failed", JSON.stringify(h + e));
  const unclear = ["Lint cannot finish without fixing errors", "info: errors were found", "Information: errors were found", "a.xml:4: Error 0 is invalid", "Note: no errors but an error in the config", "Errors 0 found later"];
  for (const e of unclear) for (const h of heads) assert.equal(L(h + e), "not-evaluated", JSON.stringify(h + e));
  const oks = ["No issues found.", "0 errors, 2 warnings", "No issues found.\nErrors: 0", "No issues found.\nerrors=0", "No issues found.\nError count: 0", "No issues found.\nFatal errors: 0",
    "No issues found.\n0 errors in module a, 0 errors in module b", "No issues found.\nres/layout.xml: Warning: Unused error handler [UnusedResources]", "No issues found.\nInformation: no errors detected",
    "No issues found.\nWarning: 0 is not a valid size [CustomSize]", "No issues found.\nNo fatal errors", "No issues found.\n0 fatal errors, 0 lint errors"];
  for (const o of oks) assert.equal(L(o), "ok", JSON.stringify(o));
  needCore();
  for (const o of ["No issues found.\nres/values/dimens.xml:4: Error: 0 is not a valid size [CustomSize]", "0 errors, 0 warnings\nFound 1 000 errors"]) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: o }); assert.equal(run(r).verdict, "reject", o); }
  for (const o of ["No issues found.\nLint cannot finish without fixing errors", "No issues found.\ninfo: errors were found"]) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: o }); assert.notEqual(run(r).verdict, "pass", o); }
  const k = good(); k.android.ingested.push({ tool: "lint", exitCode: 0, output: "No issues found.\nErrors: 0\n0 errors in module a" }); assert.equal(run(k).verdict, "pass");
});

test("R6: after a success summary a line that mentions an error is ok only as a whole clean statement or a lint warning issue line", () => {
  const L = (output, exitCode = 0) => parseIngested({ tool: "lint", exitCode, output }).status;
  const heads = ["No issues found.\n", "0 errors, 0 warnings\n"];
  const bad = ["12:30:00 ERROR Missing id", "2027-01-02 12:30:00 errors were found", "a.xml:4:0 error Missing id", "phase0 errors were found", "exit code 0 errors were found",
    "1_000 errors", "1\u2009000 errors", "1  000 errors", "1\t000 errors",
    "Errors: 0 new, 3 existing", "0 new errors, 3 existing", "Errors: 0/3 fixed", "0 errors fixed, 3 remaining", "Errors = 0 in app, 3 in lib",
    "Lint did not finish without errors", "The build is not error-free", "Missing label, no other errors", "Not zero errors",
    "Warning: lint reported errors in :app", "[warning] errors were found", "Warning: severity=Error id=X"];
  for (const e of bad) for (const h of heads) assert.notEqual(L(h + e), "ok", JSON.stringify(h + e));
  needCore();
  for (const e of bad) for (const h of heads) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: h + e }); assert.notEqual(run(r).verdict, "pass", JSON.stringify(h + e)); }
  const oks = ["0 errors", "No errors", "Errors: 0", "errors=0", "Error count: 0", "Fatal errors: 0", "No fatal errors", "0 fatal errors, 0 lint errors", "without any errors", "Lint finished with 0 errors",
    "Information: no errors detected", "0 errors in module a, 0 errors in module b", "res/layout.xml: Warning: Unused error handler [UnusedResources]", "a.xml:3: Warning: Error handling is unused [UnusedResources]"];
  for (const e of oks) for (const h of heads) assert.equal(L(h + e), "ok", JSON.stringify(h + e));
});

test("R8: a very long number cannot become ok and the scan stays fast", () => {
  const L = (output) => parseIngested({ tool: "lint", exitCode: 0, output }).status;
  const t0 = Date.now();
  for (const o of ["0 errors, 0 warnings\n" + "1" + "0".repeat(40) + " errors", "0 errors, 0 warnings\n" + "9".repeat(200000) + " errors", "0 errors, 0 warnings\n" + "1 ".repeat(100000) + "errors", "No issues found.\n" + "1 000".repeat(50000) + " errors", "No issues found.\n" + "0".repeat(100000) + " errors"]) assert.notEqual(L(o), "ok");
  assert.ok(Date.now() - t0 < 5000, "lint scan took " + (Date.now() - t0) + " ms");
});

test("R7: lint lines that never say error are never ok after a success summary", () => {
  const L = (output) => parseIngested({ tool: "lint", exitCode: 0, output }).status;
  const lines = ["ERR_LINT Missing id", "Errs: 2", "E: Missing id", "Issues: 3", "3 lint issues", "1 000 issues found", "1.000 issues found", "Lint found issues", "3 problems found", "Lint found 3 violations", "Severity: critical", "Lint crashed: java.lang.NullPointerException"];
  for (const e of lines) for (const h of ["No issues found.\n", "0 errors, 0 warnings\n"]) assert.notEqual(L(h + e), "ok", JSON.stringify(h + e));
  needCore();
  for (const e of lines) { const r = good(); r.android.ingested.push({ tool: "lint", exitCode: 0, output: "No issues found.\n" + e }); assert.notEqual(run(r).verdict, "pass", e); }
});
