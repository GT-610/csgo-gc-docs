// Cross-validation of the MM/1 spec: registry.json <-> markdown.
// Run: node check.mjs
// Exits non-zero on any inconsistency, so CI can gate merges.

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const registry = JSON.parse(readFileSync(join(here, "registry.json"), "utf8"));

const docs = {};
for (const f of readdirSync(here)) {
  if (f.endsWith(".md")) docs[f] = readFileSync(join(here, f), "utf8");
}

const errors = [];
const warnings = [];
const fail = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

const allText = Object.values(docs).join("\n");
const reqRe = /\bMM-[A-Z]+-\d{3}\b/g;

// ---------------------------------------------------------------- messages
// Every registry message type must appear in at least one role doc.
const roleDocs = ["agent.md", "coordinator.md", "server.md", "wire.md", "messages.md", "end-to-end.md"];
for (const msg of registry.messages) {
  const found = roleDocs.some((d) => docs[d]?.includes(msg.type));
  if (!found) fail(`message ${msg.type} (${msg.doc}) never appears in a role doc`);
  if (!msg.doc || !msg.doc.includes("#")) fail(`message ${msg.type} has no doc anchor`);
}

// Every backticked dotted token that looks like a message type must be
// registered. This catches typos like `queue.upsertt`. File references such
// as `server.md` are not message types.
const registeredTypes = new Set(registry.messages.map((m) => m.type));
const typeLike = /`((?:session|queue|proposal|match|lease|server)\.[a-z_]+)`/g;
const seenTypes = new Set();
for (const [name, text] of Object.entries(docs)) {
  for (const m of text.matchAll(typeLike)) {
    const t = m[1];
    if (t.endsWith(".md") || t.endsWith(".json")) continue;
    seenTypes.add(t);
    if (!registeredTypes.has(t)) fail(`${name}: unregistered message type \`${t}\``);
  }
}
const unmentioned = [...registeredTypes].filter((t) => !seenTypes.has(t) && !allText.includes(t));
if (unmentioned.length) warn(`registered but never mentioned: ${unmentioned.join(", ")}`);

// wire.md carries the authoritative type directory. If a registered message is
// absent from it, an implementer reading only the transport chapter will never
// learn the message exists — and a new type can silently be added to the
// registry while the directory rots.
{
  const wireText = docs["wire.md"] ?? "";
  const directory = wireText.split("## 6. 命令与事件清单")[1]?.split("**MM-WIRE-040**")[0] ?? "";
  if (!directory) {
    fail("wire.md: message directory section (## 6) not found");
  } else {
    const missing = registry.messages.filter((m) => !directory.includes("`" + m.type + "`"));
    if (missing.length) {
      fail(`wire.md type directory is missing: ${missing.map((m) => m.type).join(", ")}`);
    }
  }
}

// ---------------------------------------------------------------- errors
const registeredErrors = new Set(registry.errors.map((e) => e.code));
for (const [name, text] of Object.entries(docs)) {
  for (const m of text.matchAll(/`(mm\.[a-z_]+)`/g)) {
    if (!registeredErrors.has(m[1])) fail(`${name}: unregistered error code \`${m[1]}\``);
  }
}
for (const e of registry.errors) {
  if (!allText.includes("`" + e.code + "`")) warn(`error ${e.code} never referenced in docs`);
}

// ---------------------------------------------------------------- caps
const registeredCaps = new Set(registry.capabilities.map((c) => c.name));
for (const [name, text] of Object.entries(docs)) {
  for (const m of text.matchAll(/`(mm\.cap\.[a-z_]+)`/g)) {
    if (!registeredCaps.has(m[1])) fail(`${name}: unregistered capability \`${m[1]}\``);
  }
}
// Every capability must be named in the document that claims to define it.
for (const c of registry.capabilities) {
  const doc = c.doc.split("#")[0];
  if (!docs[doc]) { fail(`capability ${c.name} points at missing doc ${doc}`); continue; }
  if (!docs[doc].includes(c.name)) fail(`capability ${c.name} is not defined in ${doc}`);
}

// ---------------------------------------------------------------- enums
// Enum values must be spelled out in the normative prose so an implementation
// can copy them without guessing.
const enumKeys = [
  "reject_reasons", "reserve_nack_reasons", "abort_reasons",
  "leave_reasons", "entry_states", "slot_group_states", "match_states",
];
const normativeText = ["agent.md", "coordinator.md", "server.md", "wire.md", "messages.md"]
  .map((x) => docs[x] ?? "").join("\n");
for (const key of enumKeys) {
  const values = registry[key];
  if (!values) { fail(`registry missing enum ${key}`); continue; }
  const absent = values.filter((v) => !normativeText.includes(v));
  if (absent.length) fail(`enum ${key} values never defined in normative docs: ${absent.join(", ")}`);
}

// ---------------------------------------------------------------- req ids
// Requirement definitions live outside conformance.md/coverage.md; those two
// only cite them (plus their own MM-CONF-*/MM-COV-*/MM-CAP-* families).
const confText = docs["conformance.md"] ?? "";
const covText = docs["coverage.md"] ?? "";
if (!covText) fail("coverage.md missing: cannot verify testability classification");

const definedElsewhere = new Set();
for (const [name, text] of Object.entries(docs)) {
  if (name === "conformance.md" || name === "coverage.md") continue;
  for (const m of text.matchAll(reqRe)) definedElsewhere.add(m[0]);
}
for (const m of confText.matchAll(reqRe)) {
  if (!definedElsewhere.has(m[0]) && !m[0].startsWith("MM-CONF-")) {
    fail(`conformance.md cites undefined requirement ${m[0]}`);
  }
}

// ---------------------------------------------------------------- coverage
// coverage.md lists numeric ranges under per-domain headings, so the domain is
// inherited from the nearest preceding "## " or "### " heading.
const coverageDomains = new Map();
{
  let current = null;
  for (const line of covText.split("\n")) {
    const h = line.match(/^#{2,3}\s+\d+(?:\.\d+)*\.?\s*([A-Z][A-Z/ ]*)/);
    if (h) current = h[1].split("/").map((s) => s.trim()).filter(Boolean);
    const row = line.match(/^\|\s*(\d{3})(?:[–-](\d{3}))?\s*\|\s*([TCAD])\s*\|/);
    if (row && current) {
      const lo = Number(row[1]);
      const hi = row[2] ? Number(row[2]) : lo;
      for (const dom of current) {
        if (!/^[A-Z]+$/.test(dom)) continue;
        for (let n = lo; n <= hi; n++) {
          coverageDomains.set(`${dom}-${String(n).padStart(3, "0")}`, row[3]);
        }
      }
    }
  }
}

const unclassified = [...definedElsewhere].filter((id) => {
  if (confText.includes(id)) return false;
  if (covText.includes(id)) return false;
  return !coverageDomains.has(id.replace(/^MM-/, ""));
});
if (unclassified.length) {
  warn(`${unclassified.length} requirement(s) neither tested nor classified: ${unclassified.sort().join(", ")}`);
}

// The reverse direction matters too: a coverage row implying an id that no
// document defines makes the spec look better covered than it is.
const phantom = [...coverageDomains.keys()]
  .map((k) => `MM-${k}`)
  .filter((id) => !definedElsewhere.has(id));
if (phantom.length) {
  fail(`coverage.md classifies requirement(s) that do not exist: ${phantom.sort().join(", ")}`);
}

// Class totals are quoted in prose; recompute them so the numbers cannot rot.
const classTotals = { T: 0, C: 0, A: 0, D: 0 };
for (const k of coverageDomains.values()) classTotals[k]++;
const totalClassified = Object.values(classTotals).reduce((a, b) => a + b, 0);
if (totalClassified !== definedElsewhere.size) {
  fail(`coverage.md classifies ${totalClassified} requirement(s) but ${definedElsewhere.size} exist`);
}

// coverage.md also quotes the per-class totals in a summary table. Those are the
// numbers a reader trusts, and nothing used to compare them with the rows above,
// so they silently drifted (T said 403 while the rows said 412).
for (const [cls, label] of [["T", "T\\*\\* 可测"], ["C", "C\\*\\* 可交叉检验"], ["A", "A\\*\\* 可审计"]]) {
  const re = new RegExp("\\|\\s*\\*\\*" + label + "\\s*\\|\\s*(\\d+)");
  const m = (docs["coverage.md"] ?? "").match(re);
  if (!m) {
    fail(`coverage.md: summary table has no row for class ${cls}`);
    continue;
  }
  if (Number(m[1]) !== classTotals[cls]) {
    fail(`coverage.md: summary says ${m[1]} class-${cls} requirements but the table has ${classTotals[cls]}`);
  }
}

// ---------------------------------------------------------------- fences
// A fence must be balanced, and a fence holding an HTTP request line must be
// labelled `http`. Marking it `json` tells every editor and every reader that
// the block is parseable JSON, which it is not — and it hides the fact that the
// example never shows the headers the protocol actually requires.
for (const [name, text] of Object.entries(docs)) {
  const lines = text.split("\n");
  const fences = lines.filter((l) => l.startsWith("```")).length;
  if (fences % 2 !== 0) fail(`${name}: unbalanced code fences (${fences})`);

  let open = false;
  let lang = "";
  let openedAt = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^```(\w*)/);
    if (m) {
      if (!open) { open = true; lang = m[1]; openedAt = i + 1; }
      else { open = false; lang = ""; }
      continue;
    }
    if (open && /^(POST|GET|PUT|DELETE|PATCH|HEAD)\s/i.test(lines[i]) && lang !== "http" && lang !== "") {
      fail(`${name}:${openedAt}: fence labelled ${lang} holds an HTTP request line`);
    }
  }
}

// ---------------------------------------------------------------- timeouts
// The deadline ladder is a normative invariant (ADR-023). If the registry
// defaults violate it, implementations following the spec break at runtime.
const d = registry.defaults;
if (d.arbitration_ms + 500 > d.proposal_ttl_ms) {
  fail(`arbitration_ms (${d.arbitration_ms}) + 500 exceeds proposal_ttl_ms (${d.proposal_ttl_ms}); a candidate would expire mid-window (MM-AGENT-033)`);
}
if (d.lease_committed_ttl_ms < d.join_deadline_ms) {
  fail(`lease_committed_ttl_ms (${d.lease_committed_ttl_ms}) must cover join_deadline_ms (${d.join_deadline_ms}) (MM-LEASE-024)`);
}
// The arbitration lease has to outlive the whole window a party spends between
// reserve_ack and commit. If it does not, the slot frees up while the
// Coordinator is still collecting accepts, a second Coordinator takes it, and
// INV-2/INV-3 are violated at runtime while every document still looks right.
if (typeof d.lease_initial_ttl_ms === "number"
  && d.lease_initial_ttl_ms < d.proposal_ttl_ms + d.commit_timeout_ms) {
  fail(`lease_initial_ttl_ms (${d.lease_initial_ttl_ms}) < proposal_ttl_ms + commit_timeout_ms `
    + `(${d.proposal_ttl_ms + d.commit_timeout_ms}); the lease would expire mid-arbitration (MM-CRD-021)`);
}
if (d.proposal_ttl_ms < d.proposal_ttl_min_ms || d.proposal_ttl_ms > d.proposal_ttl_max_ms) {
  fail("proposal_ttl_ms outside [proposal_ttl_min_ms, proposal_ttl_max_ms]");
}
if (d.arbitration_ms > 2000) fail("arbitration_ms exceeds the documented 0..2000 range (MM-AGENT-030)");
if (d.join_deadline_ms + 60000 > 300000) {
  warn("join_deadline_ms leaves little headroom under the 300000 ms field cap (MM-MSG-043)");
}

// The reserve request must be able to ask for a lease that covers the join
// window, otherwise MM-MSG-054 rejects every usable request and no lease can
// ever be established (a spec-internal deadlock).
if (typeof d.reserve_ttl_max_ms === "number" && d.reserve_ttl_max_ms < d.join_deadline_ms) {
  fail(`reserve_ttl_max_ms (${d.reserve_ttl_max_ms}) < join_deadline_ms (${d.join_deadline_ms}); no lease could ever cover the join window`);
}
// Remaining ladder invariants (ADR-023). Each one encodes a runtime
// requirement; violating it produces a spec that cannot be implemented.
const ladderChecks = [
  // The proposal window must cover the whole serial chain a party goes through:
  // arbitration first, then the wait for a commit. Comparing commit_timeout to
  // proposal_ttl in parallel (as an earlier draft did) lets a party's window
  // expire while it is still legitimately waiting after accepting.
  [
    "proposal_ttl_ms >= arbitration_ms + commit_timeout_ms",
    d.proposal_ttl_ms >= d.arbitration_ms + d.commit_timeout_ms,
  ],
  ["commit_timeout_ms <= proposal_ttl_ms", d.commit_timeout_ms <= d.proposal_ttl_ms],
  ["reserve_ttl_max_ms >= lease_committed_ttl_ms", d.reserve_ttl_max_ms >= d.lease_committed_ttl_ms],
  ["lease_initial_ttl_ms <= reserve_ttl_max_ms", d.lease_initial_ttl_ms <= d.reserve_ttl_max_ms],
  ["queue_ttl_ms > 2 * heartbeat_interval_ms", d.queue_ttl_ms > d.heartbeat_interval_ms * 2],
  ["fallback_after_ms > 0", d.fallback_after_ms > 0],
  ["handoff_grace_ms > 0", d.handoff_grace_ms > 0],
];
for (const [name, ok] of ladderChecks) {
  if (!ok) fail(`timing ladder violated: ${name} (ADR-023)`);
}

// The worked examples quote concrete TTL values. If they fall below the ladder
// floor they teach readers to write a proposal that expires mid-arbitration.
{
  const floor = d.arbitration_ms + d.commit_timeout_ms;
  for (const name of ["end-to-end.md", "coordinator.md"]) {
    const text = docs[name] ?? "";
    // Only the proposal's expires_in_ms matters here; match.commit legitimately
    // uses a much larger whole-match value.
    for (const m of text.matchAll(/"type":\s*"proposal"[\s\S]{0,400}?"expires_in_ms":\s*(\d+)/g)) {
      const v = Number(m[1]);
      if (v < floor) {
        fail(`${name}: proposal expires_in_ms ${v} is below the ADR-023 floor ${floor} (arbitration + commit wait)`);
      }
    }
  }
}
// ---------------------------------------------------------------- prose numbers
// Prose that states "N 条决策" must match the actual ADR headings, otherwise
// reviewers trust a number that has silently rotted.
const adrCount = (docs["decisions.md"].match(/^## ADR-/gm) ?? []).length;
for (const [name, text] of Object.entries(docs)) {
  for (const [i, line] of text.split("\n").entries()) {
    // Version-history rows record how many decisions existed at that release and
    // are correct history, not stale prose. Skip them.
    if (/^\|\s*\d+\.\d+\.\d+/.test(line)) continue;
    for (const m of line.matchAll(/(\d+)\s*条决策/g)) {
      if (Number(m[1]) !== adrCount) {
        fail(`${name}:${i + 1}: says ${m[1]} decisions but decisions.md defines ${adrCount}`);
      }
    }
  }
}

// ---------------------------------------------------------------- worked example
// The end-to-end walkthrough is the spec's only fully-worked match. It must obey
// the spec's own TTL rules, or the canonical example is unrunnable: a commit that
// says expires_in_ms=120000 while the match lasts 35 minutes gets aborted by
// MM-COMMIT-034 two minutes in.
{
  const e2e = docs["end-to-end.md"] ?? "";
  // Locate the match.commit payload block specifically. Taking the maximum of
  // every expires_in_ms in the file let an unrelated (larger) lease value mask a
  // too-small commit TTL, and skipped the check entirely if the field was gone.
  const commitBlock = e2e.split(/"type":\s*"match.commit"/)[1]?.split("\`\`\`")[0] ?? "";
  const ttlMatch = commitBlock.match(/"expires_in_ms"\s*:\s*(\d+)/);
  const durMatch = e2e.match(/"duration_ms"\s*:\s*(\d+)/);
  const jdMatch = commitBlock.match(/"join_deadline_ms"\s*:\s*(\d+)/) ?? e2e.match(/"join_deadline_ms"\s*:\s*(\d+)/);

  if (!commitBlock.trim()) {
    fail("end-to-end.md: no match.commit payload block found for the TTL cross-check");
  } else if (!ttlMatch || !durMatch || !jdMatch) {
    const missing = !ttlMatch
      ? "match.commit.expires_in_ms"
      : !durMatch
        ? "server.result.duration_ms"
        : "join_deadline_ms";
    fail(`end-to-end.md: TTL cross-check could not locate ${missing}`);
  } else {
    const matchTtl = Number(ttlMatch[1]);
    const dur = Number(durMatch[1]);
    const jd = Number(jdMatch[1]);
    if (matchTtl < dur + jd) {
      fail(
        `end-to-end.md: match.commit.expires_in_ms (${matchTtl}) is smaller than duration_ms (${dur}) + join_deadline_ms (${jd}); MM-COMMIT-034 would abort the worked example mid-match`,
      );
    }
    if (typeof d.match_expires_ms === "number" && d.match_expires_ms < dur + jd) {
      fail(`registry match_expires_ms (${d.match_expires_ms}) cannot cover the documented match (${dur} + ${jd})`);
    }
  }
  if (typeof d.match_expires_ms === "number" && d.match_expires_ms < d.join_deadline_ms + 60000) {
    fail(`match_expires_ms (${d.match_expires_ms}) violates MM-MSG-043 floor`);
  }
}

// ---------------------------------------------------------------- unique ids
// Each requirement number must be defined exactly once. A silent duplicate is
// invisible to every other check: the total count still matches, both clauses
// validate, and only a reader notices that MM-MSG-062 means two different
// things. This bit twice during drafting, so it is checked mechanically.
//
// A definition is the bold id followed by a colon (prose) or standing alone in a
// table cell. "**MM-AGENT-010** 就是 INV-1 的实现形式。" is emphasis on a
// reference and must not count.
{
  const proseDef = /\*\*(MM-[A-Z]+-\d{3})\*\*\s*[：:]/g;
  const tableDef = /^\|\s*\*\*(MM-[A-Z]+-\d{3})\*\*\s*\|/gm;
  const seen = new Map();
  for (const [name, text] of Object.entries(docs)) {
    if (name === "coverage.md" || name === "conformance.md") continue;
    for (const re of [proseDef, tableDef]) {
      for (const m of text.matchAll(re)) {
        const id = m[1];
        if (!seen.has(id)) seen.set(id, new Set());
        seen.get(id).add(name);
      }
    }
  }
  for (const [id, files] of seen) {
    if (files.size > 1) fail(`${id} is defined in more than one document: ${[...files].join(", ")}`);
  }
  // Within one document, count occurrences (the Set above collapses them).
  for (const [name, text] of Object.entries(docs)) {
    if (name === "coverage.md" || name === "conformance.md") continue;
    const counts = new Map();
    for (const re of [proseDef, tableDef]) {
      for (const m of text.matchAll(re)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
    }
    for (const [id, n] of counts) {
      if (n > 1) fail(`${name}: ${id} is defined ${n} times`);
    }
  }
}

// ---------------------------------------------------------------- endpoints
// The transport chapter is the only place that enumerates routes. An endpoint
// used by another chapter but absent from that route table is invisible to an
// implementer who reads wire.md first — which is how /matches/{id} and
// /session/challenge both came to be relied on while never being a route.
//
// Only table rows count as declarations: a path mentioned in wire.md prose
// still leaves the route table incomplete. The check is limited to v1 routes
// (/mm/1/... plus the unversioned /mm/versions); /mm/2 is future work and a
// bare /mm/1 is a prefix, not a route.
{
  const pathsIn = (text) => {
    const out = new Set();
    for (const m of text.matchAll(/\/mm\/(?:versions|1\/[A-Za-z0-9_\/{}.-]+)/g)) {
      out.add(m[0].replace(/\/+$/, ""));
    }
    return out;
  };
  const routeRows = (docs["wire.md"] ?? "")
    .split("\n")
    .filter((l) => /^\|\s*`(GET|POST|PUT|DELETE)`/.test(l))
    .join("\n");
  if (!routeRows.trim()) fail("wire.md: no route table rows found");
  const declared = pathsIn(routeRows);

  const usedBy = new Map();
  for (const [name, text] of Object.entries(docs)) {
    for (const path of pathsIn(text)) {
      if (!usedBy.has(path)) usedBy.set(path, new Set());
      usedBy.get(path).add(name);
    }
  }
  for (const [path, files] of usedBy) {
    if (!declared.has(path)) {
      fail(`endpoint ${path} appears in ${[...files].sort().join(", ")} but not in the wire.md route table`);
    }
  }
}

// ---------------------------------------------------------------- quoted counts
// Docs quote how many transitions exist. That number rots the moment a row is
// added, and a reader trusts it. Recompute it here instead of trusting prose.
{
  const smJson = JSON.parse(readFileSync(join(here, "statemachine.json"), "utf8"));
  const transitions = Object.values(smJson.transitions).reduce((a, b) => a + b.length, 0);
  for (const [name, text] of Object.entries(docs)) {
    for (const [i, line] of text.split("\n").entries()) {
      for (const m of line.matchAll(/(\d+)\s*条状态转移/g)) {
        if (Number(m[1]) !== transitions) {
          fail(`${name}:${i + 1}: says ${m[1]} transitions but statemachine.json has ${transitions}`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------- invariant clauses
// An invariant's enforcing clause must actually talk about the thing it claims
// to enforce. INV-7 promises "every rejection carries a stable reason code", so
// every clause it cites must mention a reason.
{
  const invSection = (docs["README.md"] ?? "").split("下面九条")[1]?.split("**INV-4 的推论")[0] ?? "";
  const invRow = [...invSection.matchAll(/^\| \*\*INV-(\d)\*\* \|(.+)$/gm)].find((r) => r[1] === "7");
  if (invRow) {
    const refs = [...invRow[2].matchAll(/MM-[A-Z]+-\d{3}/g)].map((m) => m[0]);
    const body = Object.entries(docs)
      .filter(([n]) => n !== "conformance.md" && n !== "coverage.md")
      .map(([, t]) => t)
      .join("\n");
    for (const r of new Set(refs)) {
      const line = body.split("\n").find((l) => l.includes(r)) ?? "";
      if (!/reason|原因/.test(line)) {
        fail(`INV-7 cites ${r} but that clause never mentions a reason code`);
      }
    }
  }
}

// ---------------------------------------------------------------- state matrices
// Every state in the registry enums must appear in the corresponding matrix in
// state-machines.md. A state with no row means implementations must guess.
const smText = docs["state-machines.md"] ?? "";
if (!smText) {
  fail("state-machines.md missing");
} else {
  const sections = {
    entry_states: smText.split("### 2.2")[1]?.split("### 2.3")[0] ?? "",
    match_states: smText.split("### 2.3")[1]?.split("### 2.4")[0] ?? "",
    slot_group_states: smText.split("### 3.1")[1]?.split("### 3.2")[0] ?? "",
  };
  for (const [key, section] of Object.entries(sections)) {
    if (!section) { fail(`state-machines.md: missing matrix for ${key}`); continue; }
    const missing = (registry[key] ?? []).filter((s) => !section.includes(s));
    if (missing.length) {
      fail(`state-machines.md: ${key} matrix has no row for: ${missing.join(", ")}`);
    }
  }
}
// ---------------------------------------------------------------- invariants
// Every invariant must name at least one requirement that enforces it, and
// every named requirement must actually exist. An invariant with no clause is
// a promise the spec does not keep.
const invSection = (docs["README.md"] ?? "").split("下面九条")[1]?.split("**INV-4 的推论")[0] ?? "";
if (!invSection) {
  fail("README.md: invariant table not found");
} else {
  const invRows = [...invSection.matchAll(/^\| \*\*INV-(\d)\*\* \|(.+)$/gm)];
  if (invRows.length !== 9) fail(`README.md: expected 9 invariants, found ${invRows.length}`);
  for (const row of invRows) {
    const refs = [...row[2].matchAll(/MM-[A-Z]+-\d{3}/g)].map((m) => m[0]);
    if (!refs.length) { fail(`INV-${row[1]} names no enforcing requirement`); continue; }
    for (const r of new Set(refs)) {
      if (!definedElsewhere.has(r)) fail(`INV-${row[1]} cites requirement ${r} which is not defined`);
    }
  }
}
// ---------------------------------------------------------------- report
console.log(`messages: ${registry.messages.length}`);
console.log(`errors:   ${registry.errors.length}`);
console.log(`caps:     ${registry.capabilities.length}`);
console.log(`reqs:     ${definedElsewhere.size}`);
console.log(`docs:     ${Object.keys(docs).length}`);
console.log(`classes:  T=${classTotals.T} C=${classTotals.C} A=${classTotals.A}`);
console.log("");

if (warnings.length) {
  console.log(`WARNINGS (${warnings.length}):`);
  for (const w of warnings) console.log("  ~ " + w);
  console.log("");
}

if (errors.length) {
  console.log(`ERRORS (${errors.length}):`);
  for (const e of errors) console.log("  ! " + e);
  process.exit(1);
}

console.log("OK: registry and docs are consistent.");
