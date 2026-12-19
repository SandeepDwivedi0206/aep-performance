# 1.1 Introduction

Welcome to **Agentic Performance Engineering (APE)** — a local-first, terminal-driven platform that helps teams test how fast, stable, and resilient their web applications and Application Programming Interfaces (APIs) are under realistic user traffic.

If you have never run a performance test, never written an Apache JMeter or Grafana k6 script, and never worked with software agents before, you are in the right place. This handbook explains every concept in plain English before introducing commands or technical details.

---

## How to Read This Handbook

APE serves four different groups of people who work together on software quality:

- **Beginners and non-technical users** can read the main text of every chapter straight through. Technical terms are defined before they are used, and everyday analogies are provided alongside real examples.
- **Quality Assurance (QA) and Performance Engineers** can focus on Chapters 5, 6, and 9 for application discovery, user journey recording, dynamic data correlation, workload design, reusable scripts, and performance bottleneck analysis.
- **Software Developers and Technical Operators** can use the clearly labeled **Technical Reference** callouts in each chapter plus Chapters 7, 8, 10, and 12 for exact Command-Line Interface (CLI) syntax, Model Context Protocol (MCP) tools, security policies, and source-file links.
- **Engineering Managers and Stakeholders** can focus on Chapters 1, 2, 7.8, and 12.4–12.5 for business value, governance guardrails, honest AI boundaries, and the verified release capability matrix.

---

## A Simple Analogy: Opening a New Store

Imagine you are opening a new retail store:

- **Functional testing** checks whether the cash register works when **one** shopper buys one item.
- **Performance testing** checks what happens when **50 shoppers** walk through the doors at the same time, browse shelves, add items to their carts, and try to check out together. Do lines stall? Does the cash register freeze? Do checkout requests fail?

Traditionally, preparing that rehearsal required an experienced specialist to manually inspect network traffic, write complex load-testing scripts by hand, handle login cookies and changing security tokens, configure traffic schedules, run command-line tools, parse raw log files, and build charts in spreadsheets.

**APE automates and governs that workflow locally on your machine** while keeping a human operator in control of every sensitive action.

---

## What Makes APE Different?

1. **Local-First by Design**: Everything APE stores — memory records, execution state, security audit logs, reusable test scripts, and reports — lives in plain, inspectable files in your local workspace (`.ape/`, `config/`, `artifacts/`, and `performance-tests/`). APE requires no external database, cloud SaaS account, or web server.
2. **Safety Before Speed**: APE operates in read-only mode by default, enforces an explicit domain allowlist, blocks Server-Side Request Forgery (SSRF) and production targets by default, encrypts local credentials, redacts secrets automatically, and pauses for human approval before running load tests or mutating data.
3. **Reusable Scripts Without Re-Recording**: Once you record or compile a performance test — or import an existing Apache JMeter (`.jmx`) or Grafana k6 (`.k6.js`) script — APE stores it as a versioned, checksum-verified asset that can be executed repeatedly without opening a browser or re-discovering the application.
4. **Honest, Evidence-Backed Reporting**: Every completed test run produces an interactive HyperText Markup Language (HTML) report, a Markdown summary, and a structured JavaScript Object Notation (JSON) file that strictly separate **measured facts**, **statistical inferences**, and **unverified root-cause hypotheses**.

---

## Where to Go Next

- Continue to [1.2 What Is APE?](WHAT_IS_APE.md) to understand the product's role and boundaries.
- Jump directly to [4.2 Installation](../04-getting-started/INSTALLATION.md) if you want to set up APE right away.
- Consult the [12.3 Terminology Glossary](../12-reference/TERMINOLOGY_GLOSSARY.md) whenever you encounter an unfamiliar term.
