// Checks statemachine.json against state-machines.md, and checks the table is
// internally complete.
//
// The risk this guards against: two sources of truth for the same matrix. If
// the prose and the JSON drift, an implementer following one fails the other.

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sm = JSON.parse(readFileSync(join(here, "statemachine.json"), "utf8"));
const md = readFileSync(join(here, "state-machines.md"), "utf8");
const registry = JSON.parse(readFileSync(join(here, "registry.json"), "utf8"));

const errors = [];
const warnings = [];
const fail = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

// ---------------------------------------------------------------- completeness
// Every (state, event) pair the role can receive must have a row. A missing row
// means implementations must invent behaviour.
const agentEvents = [
  "client.matchmaking_start", "client.matchmaking_stop", "proposal",
  "match.commit", "match.abort", "match.live", "match.expiring", "queue.state",
];
const entryEvents = [
  "queue.upsert_same", "queue.upsert_members", "queue.leave",
  "proposal.accept", "proposal.reject", "lease.release",
];
// The match role has two orthogonal dimensions: reactions to server events
// (the 2.3 matrix) and internal advances (the 2.4 transition table). They are
// separate tables because they answer different questions: "what do I do when
// the server says X" vs "how does a match move forward".
const matchReactionEvents = [
  "reserve_ack_ok", "reserve_ack_nack", "roster_joined", "server_result", "heartbeat_timeout",
];
const matchAdvanceEvents = sm.roles.coordinator_match.advance_events ?? [];
const groupEvents = ["reserve_new", "reserve_renew", "roster_joined", "server_result"];

const required = {
  agent: agentEvents,
  coordinator_entry: entryEvents,
  coordinator_match: matchReactionEvents,
  server_slot_group: groupEvents,
};

// Terminal states legitimately have no outgoing transitions.
const terminalOnly = {
  coordinator_entry: sm.roles.coordinator_entry.terminals,
  coordinator_match: sm.roles.coordinator_match.terminals,
  server_slot_group: [],
  agent: [],
};

for (const [role, evts] of Object.entries(required)) {
  for (const state of sm.roles[role].states) {
    const isTerminal = (terminalOnly[role] ?? []).includes(state);
    for (const ev of evts) {
      const row = sm.transitions[role].find((t) => t.state === state && t.on === ev);
      if (!row) {
        if (isTerminal) continue;
        fail(`${role}: ${state} has no row for ${ev}`);
        continue;
      }
      // A terminal state that is not declared terminal but has no escape is a
      // trap; a terminal state with an outward edge that is not a re-entry is
      // suspicious.
      if (row.action === "handle" && row.to) {
        const targets = sm.roles[role].states;
        if (!targets.includes(row.to)) fail(`${role}: ${state} -> ${row.to} targets an undeclared state`);
      }
    }
  }
}

// ---------------------------------------------------------------- closure
// A state reachable only via a "handle" edge whose target is unreachable from
// the initial state means the table has an orphan.
// Reachability uses reactions, advances and timeout edges together: a state may
// be entered either by an external message or by the machine's own progress.
function edgesFor(role) {
  const own = sm.transitions[role] ?? [];
  const advances = role === "coordinator_match" ? (sm.transitions.coordinator_match_advance ?? []) : [];
  const timeouts = (sm.transitions.agent ?? []).filter((t) => (sm.roles.agent.timeout_events ?? []).includes(t.on));
  return [...own, ...advances, ...timeouts];
}

for (const [role, def] of Object.entries(sm.roles)) {
  const edges = edgesFor(role);
  const reachable = new Set([def.initial]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of edges) {
      if (!reachable.has(t.state)) continue;
      if (t.action === "handle" && t.to && !reachable.has(t.to)) {
        reachable.add(t.to);
        changed = true;
      }
    }
  }
  for (const s of def.states) {
    if (!reachable.has(s)) fail(`${role}: state ${s} is unreachable from ${def.initial}`);
  }
}

// ---------------------------------------------------------------- requirements
// Every transition must cite a requirement that exists in the documents.
const docs = ["README.md", "agent.md", "coordinator.md", "server.md", "wire.md", "messages.md", "state-machines.md"]
  .map((f) => readFileSync(join(here, f), "utf8")).join("\n");
for (const [role, rows] of Object.entries(sm.transitions)) {
  for (const t of rows) {
    if (!t.req) fail(`${role}: ${t.state}/${t.on} cites no requirement`);
    else if (!docs.includes(t.req)) fail(`${role}: ${t.state}/${t.on} cites unknown ${t.req}`);
  }
}

// ---------------------------------------------------------------- reason enums
// Reject reasons used by the table must be registered.
// Reject reasons come from two vocabularies: wire-level proposal rejects and
// mm.state_conflict detail.reason values (both registered).
const knownReasons = new Set([
  ...registry.reject_reasons,
  ...registry.reserve_nack_reasons,
  ...(registry.state_conflict_reasons ?? []),
]);
for (const [role, rows] of Object.entries(sm.transitions)) {
  for (const t of rows) {
    if (t.reason && !knownReasons.has(t.reason)) {
      fail(`${role}: ${t.state}/${t.on} uses unregistered reason "${t.reason}"`);
    }
  }
}

// ---------------------------------------------------------------- prose agreement
// Each matrix row in state-machines.md must have a JSON counterpart with the
// same action. We compare action verbs, not full wording.
function proseRows(sectionStart, sectionEnd, nameCol = 0) {
  const start = md.indexOf(sectionStart);
  const end = md.indexOf(sectionEnd, start + 1);
  if (start < 0 || end < 0) return [];
  return md.slice(start, end).split("\n").filter((l) => l.startsWith("| `"));
}

function actionOf(cell) {
  if (cell.includes("**新建条目**") || cell === "新建条目") return "new_entry";
  if (cell.includes("**执行**") || cell === "执行") return "handle";
  if (cell.includes("**拒绝**") || cell === "拒绝") return "reject";
  if (cell.includes("**不可能**")) return "impossible";
  if (cell.includes("忽略")) return "ignore";
  return null;
}

/** Compare one prose matrix against one JSON transition table. */
function compareMatrix(role, sectionStart, sectionEnd, cols, cellsFrom) {
  const rows = proseRows(sectionStart, sectionEnd);
  for (const line of rows) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < cols.length + 1) continue;
    const state = cells[0].replace(/`/g, "");
    const mapped = cellsFrom(cells);
    for (let i = 0; i < cols.length; i++) {
      const prose = actionOf(mapped[i] ?? "");
      const row = sm.transitions[role].find((t) => t.state === state && t.on === cols[i]);
      if (!row) { fail(`${role} ${state}/${cols[i]}: prose has a row but json does not`); continue; }
      if (prose && prose !== row.action) {
        fail(`${role} ${state}/${cols[i]}: prose says ${prose}, json says ${row.action}`);
      }
    }
  }
}

// Agent 1.3 matrix: proposal / commit / abort / live / expiring / queue.state
{
  const cols = ["proposal", "match.commit", "match.abort", "match.live", "match.expiring", "queue.state"];
  const rows = proseRows("### 1.3 矩阵：Coordinator 事件", "## 2. Coordinator");
  for (const line of rows) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 7) continue;
    const state = cells[0].replace(/`/g, "");
    for (let i = 0; i < cols.length; i++) {
      const prose = actionOf(cells[i + 1]);
      const row = sm.transitions.agent.find((t) => t.state === state && t.on === cols[i]);
      if (!row) { fail(`agent ${state}/${cols[i]}: prose has a row but statemachine.json does not`); continue; }
      if (prose && prose !== row.action) {
        fail(`agent ${state}/${cols[i]}: prose says ${prose}, json says ${row.action}`);
      }
    }
  }
}

// Agent 1.2 matrix: matchmaking_start / stop
{
  const rows = proseRows("### 1.2 矩阵", "### 1.3");
  for (const line of rows) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 3) continue;
    const state = cells[0].replace(/`/g, "");
    const pairs = [["client.matchmaking_start", cells[1]], ["client.matchmaking_stop", cells[2]]];
    for (const [ev, cell] of pairs) {
      const prose = actionOf(cell);
      const row = sm.transitions.agent.find((t) => t.state === state && t.on === ev);
      if (!row) { fail(`agent ${state}/${ev}: prose has a row but json does not`); continue; }
      if (prose && prose !== row.action) {
        fail(`agent ${state}/${ev}: prose says ${prose}, json says ${row.action}`);
      }
    }
  }
}

// Coordinator entry 2.2 matrix: six command columns.
compareMatrix(
  "coordinator_entry",
  "### 2.2 矩阵：Agent 命令对条目的影响",
  "### 2.3",
  ["queue.upsert_same", "queue.upsert_members", "queue.leave", "proposal.accept", "proposal.reject", "lease.release", "match.ended"],
  (cells) => cells.slice(1, 8),
);

// Coordinator match 2.3 matrix: five server-event columns. Prose merges the
// three terminal states into one row; expand it so each JSON row is compared.
{
  const cols = ["reserve_ack_ok", "reserve_ack_nack", "roster_joined", "server_result", "heartbeat_timeout"];
  const rows = proseRows("### 2.3 矩阵：服务器事件对 match 的影响", "### 2.4");
  for (const line of rows) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 6) continue;
    const label = cells[0].replace(/`/g, "");
    const states = label.includes("ended") ? ["ended", "aborted"] : [label];
    for (const state of states) {
      for (let i = 0; i < cols.length; i++) {
        const prose = actionOf(cells[i + 1] ?? "");
        const row = sm.transitions.coordinator_match.find((t) => t.state === state && t.on === cols[i]);
        if (!row) { fail(`coordinator_match ${state}/${cols[i]}: prose has a row but json does not`); continue; }
        if (prose && prose !== row.action) {
          fail(`coordinator_match ${state}/${cols[i]}: prose says ${prose}, json says ${row.action}`);
        }
      }
    }
  }
}

// Server slot_group 3.1 matrix: four command columns.
compareMatrix(
  "server_slot_group",
  "### 3.1 矩阵：slot_group × 收到的命令",
  "### 3.2",
  ["reserve_new", "reserve_renew", "roster_joined", "server_result"],
  (cells) => cells.slice(1, 5),
);

// Server slot_group 3.3 matrix: release / TTL expiry. These are not agent
// commands, so they live in their own table — but they are just as normative,
// and an unencoded edge here is what pins a slot group in `reserved` forever.
compareMatrix(
  "server_slot_group",
  "### 3.3 矩阵：释放与租约过期",
  "### 4",
  ["server_release", "lease_expired"],
  (cells) => cells.slice(1, 3),
);

// ---------------------------------------------------------------- uniqueness
// A duplicated (state, on) pair is a silent bug: `step()` uses `find`, so the
// second row is dead code that nonetheless inflates the transition count and
// makes a later edit update only one of the two copies. The advance table shares
// its namespace with `coordinator_match` (both feed the same state machine), so
// a row present in both is a duplicate too.
{
  const seen = new Map();
  for (const [tableKey, rows] of Object.entries(sm.transitions)) {
    const role = tableKey === "coordinator_match_advance" ? "coordinator_match" : tableKey;
    for (const t of rows) {
      const key = `${role}|${t.state}|${t.on}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  for (const [key, n] of seen) {
    if (n > 1) fail(`${key} is declared ${n} times`);
  }
}

// ---------------------------------------------------------------- action vocabulary
const allowedActions = new Set(["handle", "reject", "ignore", "impossible", "new_entry"]);
for (const [role, rows] of Object.entries(sm.transitions)) {
  for (const t of rows) {
    if (!allowedActions.has(t.action)) fail(`${role}: ${t.state}/${t.on} uses unknown action "${t.action}"`);
  }
}

// ---------------------------------------------------------------- report
const total = Object.values(sm.transitions).reduce((n, r) => n + r.length, 0);
console.log(`roles:       ${Object.keys(sm.roles).length}`);
console.log(`transitions: ${total}`);
console.log("");

if (warnings.length) {
  console.log(`WARNINGS (${warnings.length}):`);
  for (const w of warnings) console.log("  ~ " + w);
  console.log("");
}
if (errors.length) {
  console.log(`ERRORS (${errors.length}):`);
  for (const e of errors.slice(0, 40)) console.log("  ! " + e);
  if (errors.length > 40) console.log(`  ... and ${errors.length - 40} more`);
  process.exit(1);
}
console.log("OK: statemachine.json is complete and agrees with state-machines.md.");
