---
layout: post.njk
title: "JCrucible: Seven Layers of Verification for LLM-Ported C# → Java Code"
date: 2026-12-07
permalink: /blog/jcrucible-verifying-csharp-to-java-ports/
---

*When an LLM rewrites your C# in Java, the code compiles, the tests pass, and the rounding is quietly wrong. Here is a pipeline that checks.*

> **Code**: [akkeshavan/jcrucible](https://github.com/akkeshavan/jcrucible) — early, tested on a small number of repos, works on the cases described here.

> **Context**: Sibling to [Crucible](../crucible-an-eight-layer-verification-pipeline/), which does the same for C++ → Rust. Same philosophy, different language pair.

---

Here is a scenario that should sound familiar.

You have a C# financial library. It rounds half-to-even — the standard for financial arithmetic, the mode that gives you `Math.Round(2.5) = 2`. You ask an LLM to port it to Java. The LLM writes `Math.round(2.5)`, which returns `3`. Java's `Math.round` rounds half-up. It has always rounded half-up. The LLM knows this perfectly well — ask it and it will explain the difference clearly. It just didn't apply that knowledge when writing the port, because `Math.round` is the obvious Java equivalent of `Math.Round`, and obvious is usually good enough.

The result compiles. The tests pass, because the tests check `round(1.0)` and `round(2.0)`, not midpoints. The divergence sits quietly in production until it touches a live financial calculation.

This is the class of bug **JCrucible** looks for.

A note on scope: JCrucible has been tested against a small number of synthetic examples and two Apache Lucene subsystems. It is not a mature product. What it does do — on the cases it has seen — is find real behavioural differences that tests miss.

---

## Why C# → Java Is Harder Than It Looks

The two ecosystems are close enough to be dangerous. The syntax is similar, the standard libraries have analogous names, and an LLM port usually looks right to a human reviewer. The traps are semantic — things that compile identically but mean something different at runtime.

**`==` on strings.** C#'s `==` on `string` compares contents. Java's `==` on `String` compares object identity. An LLM porting `if (s == "")` to Java produces code that works until it doesn't, depending on whether the JVM has interned the string. This is the kind of bug that passes all your tests and then fails in production at three in the morning.

**Rounding at the midpoint.** `Math.Round(2.5)` in C# returns `2`. `Math.round(2.5)` in Java returns `3`. Both are correct by their respective specs. They just disagree.

**`BigDecimal` construction.** Even if you catch the rounding mode, `new BigDecimal(0.1)` does not give you the decimal `0.1` — it gives you the exact binary floating-point representation of `0.1`, which has 55 decimal digits. `BigDecimal.valueOf(0.1)` is what you wanted. The LLM frequently gets this wrong too.

**Units in parallel libraries.** Apache Lucene (Java) and Lucene.NET (C#) are parallel implementations that make independent choices. `SloppyMath.haversinMeters` returns metres. `SloppyMath.Haversin` in Lucene.NET returns kilometres. Both are correct. A port that translates one to the other is off by a factor of 1000. No compiler warning included.

---

## What Each Layer Catches

Before diving into how each layer works, here is the one-line summary of what class of problem it is designed to find:

| Layer | Tool | Catches |
|-------|------|---------|
| L1 | Roslyn + Error Prone | Compilation errors, obvious type issues |
| L2 | Differential execution | **Behavioural divergence** — same input, different output |
| L3 | JBMC | Safety violations — NPE, array out of bounds, assertion failures |
| L4 | OpenJML + Z3 | **Contract violations** — LLM-derived pre/postconditions checked formally |
| L5 | Semgrep | Known C# → Java migration anti-patterns in the source |
| L6 | Lincheck | **Concurrency bugs** — data races, linearizability violations |
| L7 | Dafny | Formal proof failures on LLM-generated specs (needs human review) |

L2 is the workhorse. L5 is the fastest signal. L4 and L7 add formal depth but require human sign-off on the specs — they are hypotheses, not verdicts.

---

## The Pipeline

Layers run cheapest first. If L2 finds a behavioural divergence, there is not much point asking Dafny about it.

### Layer 1 — Static Analysis

Roslyn on the C# source, `javac` with Error Prone on the Java. Catches compilation failures and obvious type errors. Fast — a few seconds. Mostly clears the runway for the layers that do real work.

### Layer 2 — Differential Execution

For each function pair, an LLM generates a test harness that runs both sides on the same inputs and compares the results. The harness is containerised: C# runs in a dotnet SDK container, Java in a javac + Gson container, outputs compared at the JSON boundary.

The inputs are not random. The LLM generates *pitfall inputs* — values that are specifically likely to trigger semantic differences: exact midpoints, `Long.MIN_VALUE`, empty strings, `NaN`, zero, `-1`. These are the inputs that test suites almost never include because they are only pitfalls if you know the semantics differ between the two languages.

The `rounding_bankers` finding looks like this:

```text
LAYER 2 — Differential Execution
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 1 finding(s) recorded
  [error]  fn=RoundBankers  Output divergence: RoundBankers(2.5, 0)
  C#   → 2
  Java → 3.0

LLM: The C# Math.Round defaults to banker's rounding (MidpointRounding.ToEven).
Java's Math.round always rounds half-up. Every midpoint value will diverge.
```

In interactive mode the pipeline pauses for a human decision. In CI mode the finding goes into a SARIF report.

### Layer 3 — Bounded Model Checking (JBMC)

[JBMC](https://github.com/diffblue/cbmc) compiles Java bytecode, unrolls loops up to a bound, and uses a SAT solver to check whether any execution within that bound can hit a null dereference, array out of bounds, or failed assertion. When it finds one, it produces a concrete counterexample with the exact input and stack trace.

For the functions in the test suite, JBMC passes cleanly. The bugs here are semantic — the C# and Java disagree on the value returned, not on whether the Java throws. JBMC is most useful when the port introduces a new code path that could NPE or overflow.

### Layer 4 — Contract Proofs (OpenJML)

[OpenJML](https://www.openjml.org/) uses JML annotations — `//@ requires`, `//@ ensures` — to specify a function's contract, then sends the annotated code to Z3 to prove the implementation satisfies it.

JCrucible generates the annotations automatically. An LLM reads the C# source and derives pre/postconditions from the semantic intent of the original. The generated JML is injected as comments and OpenJML verifies it.

This is the layer where human review is mandatory. A `//@ ensures \result >= 0` that Z3 happily verifies proves the function never returns a negative number — but only if that is actually what you care about. The spec needs a human glance before the green tick means anything.

For `clamp`, the LLM generates:

```java
//@ requires min <= max;
//@ ensures \result >= min && \result <= max;
//@ ensures (value < min ==> \result == min);
//@ ensures (value > max ==> \result == max);
//@ ensures ((value >= min && value <= max) ==> \result == value);
```

OpenJML verifies this with no findings. For every input satisfying `min <= max`, the Java implementation clamps correctly at both ends. Not tested — Z3-verified. That is a stronger claim than a passing test suite, within the limits of the generated spec.

### Layer 5 — Migration Patterns (Semgrep)

Ten inline Semgrep rules pattern-match the Java source for the specific anti-patterns that come up in C# ports:

- `cs-java-string-literal-equality`: catches `x == "some string"`
- `cs-java-string-variable-equality`: catches the structural pattern `boolean areEqual(String a, String b) { ... return a == b; }`
- `cs-java-bigdecimal-double-constructor`: catches `new BigDecimal(doubleVal)`
- `cs-java-math-round-halfup`: flags `Math.round` where banker's rounding was likely intended

The `string_equal` pair fires both string rules at the same time as L2:

```text
LAYER 5 — Migration Patterns (Semgrep)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✗  REVIEW — 2 finding(s) recorded
  [error]  String == String uses reference equality in Java
    return a == b;         (line 14)
  [error]  Comparing against a String literal with == uses reference equality
    if (s == "")           (line 28)
```

When L2 catches a wrong output at runtime and L5 flags the same line in the source, that convergence is the clearest signal in the pipeline. Two independent layers agreeing is worth more than either alone.

### Layer 6 — Concurrency (Lincheck)

[Lincheck](https://github.com/JetBrains/lincheck) stress-tests Java under concurrent access, checking for data races and linearizability violations. For the pure utility functions in this test suite, it correctly detects that no concurrency primitives are present and skips. The layer earns its keep on ported classes that hold shared mutable state — thread-safe collections, caches, counters — where C#'s `Interlocked` APIs have different semantics from `java.util.concurrent`.

### Layer 7 — Formal Verification (Dafny)

[Dafny](https://dafny.org/) is a programming language and verifier from Microsoft Research. Rather than verifying the existing Java, it is used here as an *independent reference implementation*: an LLM writes a Dafny method with pre/postconditions from the C# source, Dafny verifies the spec, and the proof is an independent witness to the semantic intent of the original.

Every L7 finding is tagged `[HUMAN REVIEW: LLM-generated Dafny spec]`. The LLM-generated spec for `Gcd` has a termination argument Dafny cannot prove. That is not evidence the Java `gcd` is wrong — it is evidence that the LLM wrote a slightly imprecise spec. These are spec quality issues, not code bugs.

L4 and L7 tell you *what the LLM thinks the code should do* and *whether the code does that*. If the LLM's spec is wrong, the finding is noise. If the spec is right, the finding is a real contract violation. A human reading the generated spec can usually tell the difference in thirty seconds.

---

## Running It

```bash
python jcrucible.py scan case_studies.toml --ci --verbose
```

```text
JCrucible scan — 10 pair(s) | provider: deepseek

════════════════════════════════════════════════════════════
PAIR: rounding_bankers
════════════════════════════════════════════════════════════

LAYER 1 — Static Analysis (Roslyn + Error Prone)
✓  PASS

LAYER 2 — Differential Execution
✗  REVIEW — 1 finding(s)
  [error]  fn=RoundBankers  Output divergence: RoundBankers(2.5, 0)
  C#   → 2
  Java → 3.0

LAYER 3 — Bounded Safety (JBMC)
✓  PASS

LAYER 4 — Contract Proofs (OpenJML)
✓  PASS
  [info]  fn=roundBankers  OpenJML produced no findings  [HUMAN REVIEW: LLM-generated spec]

LAYER 5 — Migration Patterns (Semgrep)
✗  REVIEW — 2 finding(s)
  [warning]  BigDecimal(double) captures binary representation — use BigDecimal.valueOf
             (in the companion currency helper in Finance.java, line 32)
  [info]     String.format null behaviour differs from C#
```

After the scan, one more command asks the LLM to interpret the findings:

```bash
python jcrucible.py report
```

This turns "here are 23 findings across 10 pairs" into "here are 3 bugs to fix today and 5 spec quality issues to review when you have a moment."

---

## What the Scan Found

Ten case studies: a mix of synthetic bugs and real Apache Lucene function pairs. Run with JBMC 6.11.0, OpenJML 21.0.29, and Dafny 4.11.0.

| Pair | Verdict | Layer | What Was Found |
|------|---------|-------|----------------|
| `math_clamp` | ✅ PASS | — | Clean across all 7 layers |
| `lucene_acosh` | ✅ PASS | — | Clean across all 7 layers |
| `string_equal` | ❌ FAIL | L2 + L5 | `==` is reference equality; `areEqual(new String("a"), "a")` returns false |
| `sloppymath_haversin` | ❌ FAIL | L2 | C# → 111 km, Java → 111,089 m — units diverge ~1000× |
| `rounding_bankers` | ❌ FAIL | L2 + L5 | `Math.round(2.5)` → 3; should be 2 |
| `lucene_gcd` et al. | ⚠️ REVIEW | L7 | LLM Dafny spec issues — not code bugs |

`math_clamp` and `lucene_acosh` pass all seven layers, including OpenJML contract verification and Dafny formal proof. That is a stronger claim than "no test failures" — though it is bounded by the quality of the LLM-generated specs, which a human reviewed and found reasonable.

The three real bugs are all caught at L2 before the heavier layers run. This is the pipeline working as intended: fast differential execution finds the behavioural divergences early; the formal layers add depth for the cases that pass.

The five Lucene pairs showing L7 "failures" are spec generator issues. `lucene_log_int` fails because the generated Dafny spec uses `Pow` without defining it. `lucene_gcd` fails because the LLM's termination argument is imprecise. The LLM report correctly identifies these as spec bugs and routes them away from the Java implementation.

---

## The SloppyMath Story

The haversin finding is the kind of bug a code review won't catch.

Apache Lucene's `SloppyMath.haversinMeters` returns distance in **metres**, using a constant Earth sphere radius of 6,371,008.7714 m.

Lucene.NET's `SloppyMath.Haversin` returns distance in **kilometres**, using a WGS84 ellipsoid where the radius varies by latitude.

Both are correct. The divergence is in the contract. If you are porting a geo-search application and translate `haversinMeters` to `Haversin` by converting the syntax, you get a function that compiles, runs, and returns a result that is about 1000× off. If the calling code expects kilometres and the port returns metres, your geo-search will confidently tell users that Paris is 341,000 kilometres from London. That is, roughly, the distance to the Moon.

JCrucible's L2 catches this on the first pitfall input:

```text
Haversin(2.5, 2.5, 2.5, 3.5)
  C#   → 111.21
  Java → 111089.24
```

The LLM explains: *The 1000× difference is a unit mismatch. Lucene.NET returns kilometres; Apache Lucene returns metres. The Earth model also differs — WGS84 ellipsoid vs constant sphere — but that's a secondary concern.*

---

## What This Is Not

JCrucible does not prove your Java code is correct in any absolute sense. It checks that the Java agrees with the C# — which is only useful if the C# is the authoritative specification and you trust it.

The LLM-generated JML specs and Dafny methods that feed L4 and L7 are hypotheses, not authoritative contracts. They need human review. `//@ ensures \result >= 0` that Z3 happily verifies only tells you the function never returns a negative number — which may or may not be the thing you actually care about.

The pipeline has been tested on a small number of repos: synthetic examples designed to demonstrate specific pitfalls, and two Apache Lucene subsystems. How it performs on a 200-class enterprise Java migration is an open question. The bugs it has found are real; the generalisation is unproven.

It also does not currently handle methods with complex cross-class control flow, shared mutable state, or Java generics that have no direct C# equivalent. These are the next engineering problems.

---

## The Architecture

A Python orchestrator calls tools in sequence and collects findings into a JSON report. Each layer is a Python class with a single `run(cs_path, java_path, **kwargs) -> LayerResult` method. Adding a layer is adding a file.

The LLM runs through a thin client that supports DeepSeek, OpenAI, and Anthropic. The `.env` file selects the provider:

```
LLM_PROVIDER=deepseek
LLM_MODEL=deepseek-chat
```

Case studies are declared in a TOML manifest:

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

`scan` runs all pairs in CI mode; `run` runs one pair interactively with human decision gates at each failure; `report` calls the LLM to write a Markdown summary of the JSON output.

---

## What Comes Next

**The CEGIS repair loop.** When L2 finds a divergence, the pipeline currently flags it and waits. The next step is to feed the failing input back into a repair prompt, ask for a corrected Java implementation, re-run L2 to verify the fix, and loop. This is the same counterexample-guided synthesis loop that Crucible uses on the C++ → Rust path.

**Spec quality scoring.** The five L7 "failures" in this scan are spec quality issues. A lightweight scorer — does the spec actually constrain the return value, does the postcondition do more than assert `\result >= 0` — would let the pipeline automatically separate real proof failures from trivial-spec passes.

**More Semgrep rules.** Ten rules cover the most common pitfalls. `IDisposable` → `AutoCloseable` lifetime semantics, `checked` arithmetic context, `decimal` → `BigDecimal` precision, `Enum.HasFlag` vs Java bitfield patterns — each is a category of migration bugs that deserves a rule.

---

The source is at [akkeshavan/jcrucible](https://github.com/akkeshavan/jcrucible). It is early, it has been tested on limited examples, and it finds real bugs on the cases it has seen.

If this was useful, the same approach applied to C++ → Rust ports is written up in **[Crucible: An Eight-Layer Verification Pipeline for LLM-Ported Rust](../crucible-an-eight-layer-verification-pipeline/)**. That post covers the three real CVEs that motivated the whole project — sudo-rs, rust-openssl, mp4parse — and the Z3 symbolic execution engine that sits at the core of both tools.

---

*Anand Keshavan — December 2026*
