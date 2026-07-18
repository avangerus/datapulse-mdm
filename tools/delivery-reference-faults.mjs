// P3-I3-S3a-C2 — committed evidence for the reference consumer's start-window fault surface (Blocker
// 4C). Deterministic unit checks of the EXPORTED, side-effect-free guard functions (no HTTP, no DB, no
// docker): the 899/900/901 boundary, a missing / unparseable retention deadline (fail-closed), and the
// env-override floor that can only RAISE the threshold. Committed so the fault surface is a first-class,
// reproducible artifact rather than ad-hoc reviewer evidence.
//
// Usage: node tools/delivery-reference-faults.mjs
import {
  effectiveStartWindow, windowRemainingSeconds, startWindowSatisfied,
  START_WINDOW_SECONDS, START_WINDOW_FLOOR_SECONDS,
} from "./delivery-reference-consumer.mjs";

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok }); process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}\n      ${detail}\n`); };

// The guard proceeds ONLY when a valid deadline leaves STRICTLY MORE than the threshold (900s floor).
check("start-window boundary: 899s does NOT start, 900s does NOT start, 901s starts (strict > threshold)",
  startWindowSatisfied(899) === false && startWindowSatisfied(900) === false && startWindowSatisfied(901) === true && START_WINDOW_SECONDS === 900,
  `threshold=${START_WINDOW_SECONDS}; satisfied(899)=${startWindowSatisfied(899)} satisfied(900)=${startWindowSatisfied(900)} satisfied(901)=${startWindowSatisfied(901)}`);

// A missing / empty / unparseable deadline yields null (fail-closed: the consumer starts NOTHING).
const missing = windowRemainingSeconds({});
const nullField = windowRemainingSeconds({ retainedAtLeastUntil: null });
const empty = windowRemainingSeconds({ retainedAtLeastUntil: "" });
const invalid = windowRemainingSeconds({ retainedAtLeastUntil: "not-a-timestamp" });
check("missing / null / empty / invalid retention deadline -> null (fail-closed, guard refuses)",
  missing === null && nullField === null && empty === null && invalid === null
    && startWindowSatisfied(missing) === false && startWindowSatisfied(invalid) === false,
  `remaining: missing=${missing} null=${nullField} empty=${empty} invalid=${invalid}; satisfied(null)=${startWindowSatisfied(null)}`);

// A valid future deadline is parsed to the seconds remaining and clears/does-not-clear correctly.
const future = windowRemainingSeconds({ retainedAtLeastUntil: new Date(Date.now() + 3600 * 1000).toISOString() });
const past = windowRemainingSeconds({ retainedAtLeastUntil: new Date(Date.now() - 60 * 1000).toISOString() });
check("valid deadline: a 1h-future window clears the guard; a past window does not",
  future > START_WINDOW_SECONDS && startWindowSatisfied(future) === true && past < 0 && startWindowSatisfied(past) === false,
  `remaining: future≈${Math.round(future)}s (starts) past≈${Math.round(past)}s (refused)`);

// The env override may only RAISE the floor: a smaller / non-numeric / missing value pins to 900.
check("env floor: DELIVERY_START_WINDOW_SECONDS can only RAISE the 900s floor, never lower it",
  effectiveStartWindow("100") === START_WINDOW_FLOOR_SECONDS && effectiveStartWindow("abc") === START_WINDOW_FLOOR_SECONDS
    && effectiveStartWindow(undefined) === START_WINDOW_FLOOR_SECONDS && effectiveStartWindow("1800") === 1800
    && START_WINDOW_FLOOR_SECONDS === 900,
  `floor=${START_WINDOW_FLOOR_SECONDS}; effective(100)=${effectiveStartWindow("100")} effective(abc)=${effectiveStartWindow("abc")} effective(1800)=${effectiveStartWindow("1800")}`);

const passed = results.filter((r) => r.ok).length;
process.stdout.write(`\n${passed}/${results.length} reference start-window fault checks passed\n`);
process.exit(passed === results.length && results.length > 0 ? 0 : 1);
