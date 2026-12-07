---
layout: post.njk
title: "JCrucible: Seven Layers of Verification for LLM-Ported C# → Java Code"
date: 2026-12-07
permalink: /blog/jcrucible-verifying-csharp-to-java-ports/
---

*When an LLM rewrites your C# in Java, the code compiles. The tests pass. The rounding is wrong by design. Here is how to find that before it ships.*

> **Code**: The source for this project is at [akkeshavan/jcrucible](https://github.com/akkeshavan/jcrucible).

> **Context**: This is a sibling tool to [Crucible](../crucible-an-eight-layer-verification-pipeline/), which verifies C++ → Rust ports. JCrucible applies the same multi-layer philosophy to the C# → Java migration path.

---

Here is a scenario that will be familiar to any engineer working on a Java migration in 2026.

You have a C# financial library. It rounds half-to-even — the standard for financial calculations, the mode that C# uses when you call `Math.Round(2.5)` and get back `2`, not `3`. You ask an LLM to port it to Java. The LLM writes `Math.round(2.5)`, which returns `3`. Java's `Math.round` rounds half-up. It has always rounded half-up. The LLM knows this, in the sense that it can explain it perfectly if you ask. But when writing the port, it used the most natural-looking Java equivalent, and the most natural-looking Java equivalent has different semantics.

The result compiles. The tests pass, because your tests check `round(1.0)`, `round(2.0)`, and `round(-3.5)` — not midpoint values. The divergence is invisible until it hits a live financial calculation, at which point it has been silently corrupting half-way values for however long the library has been running.

This is the class of bug I built **JCrucible** to catch.

---

## Why C# → Java Is Harder Than It Looks

The C# and Java ecosystems are close enough to create a specific kind of complacency. The syntax is similar. The standard library APIs have analogous names. An LLM producing a Java port of C# code will, in almost every case, produce something that looks right to a human reviewer who reads Java fluently.

The traps are in the semantics that look identical but are not:

**`==` on strings.** In C#, `==` on `string` is value equality — it compares the contents. In Java, `==` on `String` is reference equality — it compares object identity. Two separately constructed `String` objects containing `"hello"` are `==` in C# and not `==` in Java. An LLM porting `if (s == "")` to Java produces code that randomly fails depending on whether the runtime has interned the string.

**Rounding at the midpoint.** C#'s `Math.Round` uses banker's rounding (MidpointRounding.ToEven) by default. Java's `Math.round` uses half-up. For inputs like `2.5`, `1.5`, `−0.5` — exact midpoints — they disagree. Financial code hits these constantly.

**`BigDecimal` construction.** Even if you catch the rounding mode and use `BigDecimal.setScale(..., RoundingMode.HALF_EVEN)`, there is a second trap: `new BigDecimal(0.1)` does not construct the decimal `0.1`. It constructs the exact binary floating-point value of `0.1`, which is `0.1000000000000000055511151231257827021181583404541015625`. Use `BigDecimal.valueOf(0.1)` instead — it goes through `Double.toString` and round-trips correctly. The LLM often gets this wrong too.

**Units and constants.** The Apache Lucene family splits into Lucene (Java) and Lucene.NET (C#). These are parallel implementations that share algorithms but make independent choices about constants. `SloppyMath.haversinMeters` in Java returns metres. `SloppyMath.Haversin` in Lucene.NET returns kilometres. If you port the Java version to C# (or vice versa), both sides of the port compile cleanly and return a plausible-looking number. The number is wrong by a factor of 1000.

None of these bugs will be caught by a Java compiler. Most will not be caught by a code review. They require comparing both implementations on the same input and asking whether they agree.

---

## The Pipeline

JCrucible runs seven verification layers, cheapest first. The philosophy is the same as Crucible: fail fast, surface the right evidence for a human decision, never let the LLM commit code on its own.

### Layer 1 — Static Analysis

Roslyn analyzes the C# source; the Java side runs `javac` with Error Prone. This catches missing nullability annotations, integer overflow patterns, and compilation-level issues before anything else runs. It is fast — usually under five seconds — and eliminates the most obviously broken ports before spending time on them.

### Layer 2 — Differential Execution

This is the workhorse layer. For each function pair, an LLM generates a typed JSON test harness that runs both implementations on the same inputs and compares the outputs. The harness is containerized: C# runs in a dotnet SDK container, Java runs in a javac + Gson container, and the results are compared at the JSON boundary.

The inputs are not random. The LLM generates *pitfall inputs* — values chosen specifically to trigger the differences in the two runtimes: exact midpoints, `Long.MIN_VALUE`, empty strings, `NaN`, zero, `−1`. These are the inputs that test suites almost never include, because they are only pitfalls if you know the semantics differ.

The `rounding_bankers` finding is a direct output of this layer:

```
LAYER 2 — Differential Execution
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 1 finding(s) recorded
  [error]  fn=RoundBankers  Output divergence: RoundBankers(2.5, 0)
  C#   → 2
  Java → 3.0

LLM: The C# Math.Round defaults to banker's rounding (MidpointRounding.ToEven),
where exact midpoints round to the nearest even digit. Java's Math.round always
rounds half-up. This isn't just 2.5 — every midpoint value will diverge.
```

The LLM explanation appears in the terminal alongside the finding. The pipeline pauses for a human decision. In CI mode, the finding is written to a SARIF report and posted as a PR comment.

### Layer 3 — Bounded Model Checking (JBMC)

[JBMC](https://github.com/diffblue/cbmc) is a bounded model checker for Java bytecode. It compiles the Java class to bytecode, unrolls loops up to a configured bound, and uses a SAT solver to check whether any execution within that bound can violate an assertion. For the standard case where JBMC is asked to verify that a function does not throw unexpected exceptions, produce a null result, or access an array out of bounds, it produces a clean UNSAT for well-written code. It produces a concrete counterexample — with the exact input and stack trace — when it finds a violation.

For the functions in our test suite, JBMC passes cleanly. That is not surprising: the bugs we care about are semantic (the C# and Java disagree on the *value*) rather than the safety properties JBMC checks (the Java throws an exception). JBMC is most useful when the port introduces a new code path that could NPE or overflow.

### Layer 4 — Contract Proofs (OpenJML)

[OpenJML](https://www.openjml.org/) is a Java verification framework that uses JML (Java Modeling Language) annotations — `//@ requires`, `//@ ensures` — to specify a function's contract, then sends the annotated code to Z3 to prove that the implementation satisfies the contract.

The novel part of this layer is that JCrucible generates the JML annotations automatically. An LLM reads the C# source and derives pre/postconditions from the semantic intent of the original. The generated JML is injected as comments before the Java method definition and OpenJML verifies it.

This is the layer where the HUMAN REVIEW flag is mandatory. A `//@ ensures` clause written by an LLM is only as strong as the LLM's understanding of the original. `//@ ensures \result >= 0` is technically provable for most functions and catches nothing. The human's job is to glance at the generated spec and confirm it actually captures the semantic intent before trusting the green checkmark.

For `clamp`, the generated spec looks like this:

```java
//@ requires min <= max;
//@ ensures \result >= min && \result <= max;
//@ ensures (value < min ==> \result == min);
//@ ensures (value > max ==> \result == max);
//@ ensures ((value >= min && value <= max) ==> \result == value);
```

OpenJML verifies this passes with no findings. That is a real guarantee: for every input satisfying `min <= max`, the Java implementation returns a value in `[min, max]` and clamps correctly at both ends. Not tested — proven.

### Layer 5 — Migration Patterns (Semgrep)

Ten inline Semgrep rules pattern-match the Java output for the specific anti-patterns that appear when C# is naively ported to Java. The most important:

- `cs-java-string-literal-equality`: catches `x == "some string"` (reference equality against a literal)
- `cs-java-string-variable-equality`: catches method signatures like `boolean areEqual(String a, String b) { ... return a == b; }` — the structural pattern of a string comparison method with reference equality
- `cs-java-bigdecimal-double-constructor`: catches `new BigDecimal(doubleVal)` where `BigDecimal.valueOf(doubleVal)` was intended
- `cs-java-math-round-halfup`: flags `Math.round` on paths where banker's rounding was likely intended

The `string_equal` pair fires both string rules and L2 at the same time:

```
LAYER 5 — Migration Patterns (Semgrep)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 2 finding(s) recorded
  [error]  fn=areEqual  String == String uses reference equality in Java
    return a == b;         (line 14)
  [error]  fn=areEqual  Comparing against a String literal with == uses reference equality
    if (s == "")           (line 28)
```

L5 and L2 agree independently. That convergence — the differential execution catches the wrong output at runtime, Semgrep flags the root cause in the source — is the signal that tells you this is a real, exploitable bug rather than a theoretical one.

### Layer 6 — Concurrency (Lincheck)

[Lincheck](https://github.com/JetBrains/lincheck) stress-tests the Java implementation under concurrent access, checking for data races and linearizability violations. For the pure utility functions in our test suite, it correctly detects that no concurrency primitives are present and skips. This layer is most valuable for ported classes that hold shared mutable state — thread-safe collections, caches, counter objects — where C#'s `Interlocked` APIs have different semantics from Java's `java.util.concurrent` equivalents.

### Layer 7 — Formal Verification (Dafny)

[Dafny](https://dafny.org/) is a programming language and verifier from Microsoft Research. Unlike OpenJML (which verifies existing Java against a spec), Dafny is used here as an *independent reference implementation*: an LLM writes a Dafny method with pre/postconditions from the C# source, Dafny proves the spec correct, and the proof becomes an independent witness to the semantic intent of the original.

The Dafny findings are the most interesting part of the pipeline — and the most honest. Because the specs are LLM-generated, every finding is tagged `[HUMAN REVIEW: LLM-generated Dafny spec]`. The LLM-generated spec for `Gcd` has a `decreases` clause that Dafny cannot prove terminates. That is not evidence the Java `gcd` is wrong. It is evidence that the LLM's Dafny spec needs a better termination argument. These are spec quality issues that must be triaged by a human before they mean anything about the code.

This is the honest version of formal verification. The pipeline tells you which layer produced a finding, what the evidence is, and whether it was LLM-authored (and therefore requires human confirmation) or machine-checked (and can be trusted directly).

---

## Running It

The pipeline runs with a single command against a TOML manifest:

```bash
python jcrucible.py scan case_studies.toml --ci --verbose
```

```
JCrucible scan — 10 pair(s) | provider: deepseek

════════════════════════════════════════════════════════════
PAIR: rounding_bankers
════════════════════════════════════════════════════════════

LAYER 1 — Static Analysis (Roslyn + Error Prone)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓  PASS

LAYER 2 — Differential Execution
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 1 finding(s)
  [error]  fn=RoundBankers  Output divergence: RoundBankers(2.5, 0)
  C#   → 2
  Java → 3.0

LAYER 3 — Bounded Safety (JBMC)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓  PASS

LAYER 4 — Contract Proofs (OpenJML)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓  PASS
  [info]  fn=roundBankers  OpenJML produced no findings  [HUMAN REVIEW: LLM-generated spec]

LAYER 5 — Migration Patterns (Semgrep)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 2 finding(s)
  [warning]  fn=roundBankers  BigDecimal(double) captures binary representation
  [info]     fn=roundBankers  String.format null behavior differs from C#
```

After the scan completes, one more command generates a full LLM-interpreted report:

```bash
python jcrucible.py report
```

The report interprets the raw findings — distinguishing confirmed behavioral divergences from spec quality issues, explaining the root cause in plain English, and prioritizing what to fix first. It is the difference between "here are 23 findings across 10 pairs" and "here are 3 bugs to fix today and 5 specs to review next week."

---

## What the Real Scan Found

Running the full pipeline across ten case studies — a mix of synthetic bugs and real Apache Lucene function pairs — produces this table:

| Pair | Verdict | Layer | What Was Found |
|------|---------|-------|----------------|
| `math_clamp` | ✅ PASS | — | Verified correct across all 7 layers |
| `lucene_acosh` | ✅ PASS | — | Verified correct across all 7 layers |
| `string_equal` | ❌ FAIL | L2 + L5 | `==` is reference equality; `areEqual("","")` returns false |
| `sloppymath_haversin` | ❌ FAIL | L2 | C# → 111.21 km, Java → 111,089 m — units diverge ~1000× |
| `rounding_bankers` | ❌ FAIL | L2 + L5 | `Math.round(2.5)` → 3; should be 2 (banker's rounding) |
| `lucene_gcd` et al. | ⚠️ REVIEW | L7 | LLM Dafny spec issues — not code bugs |

The two clean PASSes are meaningful. `math_clamp` and `lucene_acosh` pass L1 through L7, including OpenJML contract verification and Dafny formal proof. That is a real guarantee: not just "no test failures" but "a theorem prover checked the postconditions and Z3 found no violations within the analysis scope."

The three real bugs — `string_equal`, `sloppymath_haversin`, `rounding_bankers` — are caught at L2, before any of the heavier tools run. This is the pipeline working as designed: fast differential execution finds the behavioral divergences early, the later layers add depth of assurance for the cases that pass.

The five Lucene pairs that show L7 Dafny "failures" illustrate the honest tradeoff in LLM-generated formal specs. `lucene_log_int` fails because the generated Dafny spec uses `Pow` without defining it — that is a spec generator bug, not a code bug. `lucene_gcd` fails because the LLM's termination argument is imprecise. These findings are tagged `[HUMAN REVIEW]` and the LLM report correctly identifies them as spec quality issues to route to the spec generator, not to the Java implementation.

---

## The SloppyMath Story

The `sloppymath_haversin` finding is worth dwelling on because it is the kind of bug that could genuinely damage a system in production — and it is exactly the kind of bug that a code review would not catch.

Apache Lucene's `SloppyMath.haversinMeters` returns the distance between two latitude/longitude points in **metres**, using a constant Earth sphere radius of 6,371,008.7714 m.

Lucene.NET's `SloppyMath.Haversin` returns the distance in **kilometres**, using a WGS84 ellipsoid model where the Earth diameter varies by latitude.

Both implementations are algorithmically correct. The divergence is in the semantic contract: the units and the Earth model differ. If you are porting a geo-search application from Java to C#, or vice versa, and you port `haversinMeters` to `Haversin` by translating the syntax, you get a function that is internally consistent, compiles cleanly, and produces a result that is roughly 1000× off.

JCrucible's L2 catches this on the first pitfall input:

```
Haversin(2.5, 2.5, 2.5, 3.5)
  C#   → 111.21
  Java → 111089.24
```

The LLM explains: *This isn't a floating-point precision issue. The 1000× difference strongly suggests a meters/kilometers unit mismatch. Lucene.NET's Haversin returns kilometers; Apache Lucene's haversinMeters returns meters. The Earth model also differs — WGS84 ellipsoid vs constant sphere — which produces an additional small divergence, but that's secondary to the unit problem.*

---

## What This Is Not

JCrucible does not prove that your Java code is correct in an absolute sense. It proves that it agrees with your C# code — and the value of that guarantee is exactly as strong as the C# code being the authoritative specification.

The LLM-generated JML specs and Dafny methods that feed L4 and L7 are hypotheses about what the code should do, not authoritative specifications. They require human review. A `//@ ensures \result >= 0` that the LLM generated and Z3 verified proves the function never returns a negative number — but only if that postcondition is actually what you care about.

The formal layers (L4, L7) are most valuable when a human has read and approved the spec before the verification runs. In the current tool, that approval is prompted interactively in non-CI mode and flagged for review in CI mode. The plan is to build a spec review workflow that surfaces the generated specs before the pipeline starts — so a five-second human glance can convert an LLM hypothesis into an audited requirement.

The pipeline also does not currently analyze functions with complex control flow across class hierarchies, methods that mutate shared state, or Java generics that have no direct C# equivalent. These are the next engineering problems.

---

## The Architecture

The pipeline is a Python orchestrator that calls tools in sequence and collects findings into a JSON report. Each layer is a Python class with a single `run(cs_path, java_path, **kwargs) -> LayerResult` method. Adding a new layer is adding a new file.

The LLM runs through a thin client abstraction that supports DeepSeek, OpenAI, and Anthropic. The `.env` file selects the provider:

```
LLM_PROVIDER=deepseek
LLM_MODEL=deepseek-chat
```

DeepSeek's API is used for the production run because it is fast, cheap, and adequate for the structured generation tasks (JML annotation, Dafny spec, pitfall input generation, finding explanation) that the pipeline depends on.

The case studies are declared in a TOML manifest:

```toml
[[pair]]
label      = "rounding_bankers"
csharp     = "examples/rounding/Finance.cs"
java       = "examples/rounding/Finance.java"
java_class = "Finance"
[[pair.functions]]
name        = "RoundBankers"
java_name   = "roundBankers"
params      = [
  { name = "value",  type = "double" },
  { name = "digits", type = "int" },
]
return_type = "double"
```

The `scan` subcommand runs all pairs; `run` runs one pair interactively with human decision gates; `report` calls the LLM to interpret the JSON output and writes a Markdown summary.

---

## What Comes Next

**The CEGIS repair loop.** When L2 finds a divergence, the current pipeline flags it and waits for a human. The next step is to run a counterexample-guided synthesis loop: feed the failing input and the LLM's explanation back into a repair prompt, ask for a corrected Java implementation, re-run L2 to verify the fix, and repeat. This is the same loop that Crucible uses for Z3 counterexamples on the C++ → Rust path.

**Spec quality scoring.** The five L7 Dafny "failures" in the current scan are spec quality issues, not code bugs. Building a lightweight scorer — does the spec actually constrain the return value, does it reference the input parameters, is the postcondition stronger than `true` — would let the pipeline distinguish "Dafny found a real proof failure" from "the LLM wrote a trivial spec that Dafny accepted but that proves nothing."

**IDE integration.** The pipeline currently runs from the command line. The natural place for it is in the editor, running L1–L2 on save and surfacing findings as inline annotations. This is a Semgrep-style integration problem, not a verification problem.

**More C# → Java pitfall rules.** The ten Semgrep rules cover the most common pitfalls. `IDisposable` → `AutoCloseable` lifetime semantics, `checked` arithmetic context, `decimal` → `BigDecimal` precision differences, `Enum.HasFlag` vs Java bitfield patterns — each of these is a category of migration bugs that deserves a rule.

---

The source is at [akkeshavan/jcrucible](https://github.com/akkeshavan/jcrucible). It runs today, it finds real bugs, and the architecture is designed to extend cleanly as the formal verification layers mature.

---

*Anand Keshavan — December 2026*
