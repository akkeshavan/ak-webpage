module.exports = [
  {
    title: "The First programming language",
    description: "A functional-first language with a strict separation between pure functions and side-effecting interactions, strong static typing, and Haskell-style type classes. Imperative features (mutable state, loops) are confined to interaction functions — pure functions are pure by construction. <a href=\"https://github.com/akkeshavan/first-book/tree/main/book\" target=\"_blank\" rel=\"noopener noreferrer\">Read the First book</a> for a chapter-by-chapter guide to the language.",
    url: "https://github.com/akkeshavan/first-book",
    external: true,
  },
  {
    title: "Spectre",
    description: "A formal specification language and Rust verification toolchain inspired by TLA+ and Quint. Model a system as a state machine, write invariants and temporal properties, and let Spectre exhaustively explore every reachable state. A refinement map connects the Rust implementation to the formal model, covering counterexample-guided repair, conformance testing, and runtime monitoring. <a href=\"https://github.com/BoundlessProducts/spectre/raw/main/docs/spectre-book.pdf\" target=\"_blank\" rel=\"noopener noreferrer\">Read the Spectre book</a> for the full language reference.",
    url: "https://boundlessproducts.github.io/spectre/",
    external: true,
  },
  {
    title: "SpectreTLC",
    description: "An explicit-state model checker for TLA+, written in Rust. It aims to give the same answers as the Java model checker TLC in less time: on the models benchmarked so far it takes roughly a sixth to a third of TLC's time, on a MacBook and on a Linux server. Very early version, with known gaps. <a href=\"https://akkeshavan.github.io/ak-webpage/blog/spectretlc-teaching-a-model-checker-to-hurry-up/\" target=\"_blank\" rel=\"noopener noreferrer\">Read the blog post</a> for the numbers and the limitations.",
    url: "https://akkeshavan.github.io/SpectreTLC/",
    external: true,
  },
  {
    title: "lean-qverify",
    description: "Formal verification of quantum circuits: write a circuit in Qiskit, export to OpenQASM 3, and have Lean 4 + Mathlib prove it satisfies a specification — or get a concrete numerical counterexample when it doesn't. Very early experiment, still in progress.",
    url: "https://github.com/akkeshavan/lean-qverify",
    external: true,
  },
];
