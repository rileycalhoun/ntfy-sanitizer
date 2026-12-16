# Style guide

This guide governs every file in this repository. It is adapted from Convex's
["Readable TypeScript code: 14 patterns for humans and AI"](https://stack.convex.dev/typescript-code-and-readable-ai)
(Mike Cann), translated from a React + Convex codebase to a single Cloudflare Worker.

The audience is two readers who both arrive cold: a teammate six months from now,
and an AI agent picking up a ticket at 2am. Write for the one who is tired.

**Code is read far more than it is written.** Every rule below is judged by one
question: can the next reader make a correct change on the first attempt?

---

## 1. Invariants the toolchain enforces

These are not preferences. A change that breaks one of them is not finished.

| Invariant | Command | Rule |
| --- | --- | --- |
| Lint | `npm run lint` (ESLint + typescript-eslint) | no errors; coverage in section 9 |
| Formatting | `npm run format:check` (Prettier, 120 columns) | no diffs; `npm run format` fixes |
| Types | `tsc --noEmit`, strict | exits 0 |
| Behaviour | `npm test` (node --test) | exits 0 |
| CI gate | `npm ci && npm run check && npm test` | `check` = lint + format + tsc |
| Generated types | `npm run types` | regenerates `worker-configuration.d.ts` |

Section 9 lists which rules below the linter actually enforces, and which are
review-only. Do not treat a green lint as a passed review.

- `worker-configuration.d.ts` is **generated output**. Never hand-edit it; run
  `npm run types` after changing `wrangler.toml`.
- `env.d.ts` is the **only** hand-written ambient type file. It declares the two
  Worker secrets that wrangler cannot infer. Nothing else belongs there.
- `.env.schema` is the configuration contract (Varlock). It is read by
  `varlock-wrangler dev`, **not** by wrangler itself, so every key must also be
  reachable at deploy time by the mechanism in section 3.6.
- No new dependency without a one-paragraph justification in the PR. This Worker is
  ~60 lines; its whole value is that it stays cheap to review.

---

## 2. TypeScript patterns

### 2.1 Keep functions short

If reading one function requires scrolling, split it. If you cannot summarise it in
one sentence without the word "and", it is doing two things: split it along the "and".

`worker.ts` is currently one handler doing six steps. The two seams already exist:

```ts
// when it stops fitting on a screen, split here:
buildNotification(category, payload)  // -> { title, message, priority, tags, click? }
deliver(env, notification)            // -> Response
```

Do not split before that point. A three-line helper called once is indirection, not
clarity.

### 2.2 Early returns over nesting

The handler is the model to follow: guard clauses first, happy path unindented at the
bottom.

```ts
if (request.method !== "POST") return new Response("...", { status: 405 });
const raw = await request.text();
if (!(await signed(...))) return new Response("bad signature\n", { status: 401 });
try { body = JSON.parse(raw) } catch { return new Response("invalid json\n", { status: 400 }) }
// happy path, flat
```

The same logic nested, which is what not to write:

```ts
if (request.method === "POST") {
  const raw = await request.text();
  if (await signed(...)) {
    try {
      const body = JSON.parse(raw);
      // happy path, four levels deep, three open braces above the reader
    } catch { /* ... */ }
  }
}
```

One condition per line, top to bottom. The reader never holds an open brace in mind.

### 2.3 Braces on single-line conditionals

**Repo decision, settled; do not relitigate it in review:** a single statement on the
same line as its `if` needs no braces; a body that spans lines always takes braces.

```ts
if (!header) return false;                              // ok
if (payload.serviceName && !String(payload.message ?? "").includes(payload.serviceName)) {
  messageLines.push("service: " + payload.serviceName); // braces: the body is a call
}
```

### 2.4 Default to const

`const` everywhere. It narrows types and tells the reader that nothing rebinds.

`let` is allowed only where the mutation is local and visible within a few lines:

```ts
let diff = 0;                   // constant-time compare accumulator
for (let index = 0; index < expected.length; index++) {
  diff |= expected.charCodeAt(index) ^ signatureHeader.charCodeAt(index);
}

let body: OpenshipEvent | null; // assigned inside try/catch
```

The loop takes braces because its body does not fit on one line, which is 2.3.

Never `let` for configuration, URLs, or anything a reader would have to scan downward
to understand.

### 2.5 No bang-negation, no double-bang

Never invert a boolean inside a ternary; swap the branches instead.

```ts
const tag = isAlert ? "warning" : "information_source";   // yes
const tag = !isAlert ? "information_source" : "warning";  // no: reader must invert it
```

Use `Boolean(value)`, never `!!value`. Use `??` when an empty string or `0` is a valid
value, and `||` only when every falsy value means "absent":

```ts
const topic = env.NTFY_TOPIC; // typed, no fallback needed
// The body is untrusted JSON: a declared type is a claim, not a check.
const category = typeof body?.category === "string" ? body.category : "openship";
```

`||` is for values whose type is already known. On a value that came off the wire,
`||` passes a number or an object straight through to the next line, which is how
`{"category": 123}` turned into an uncaught `TypeError`. Check the shape first, then
default.

### 2.6 Object parameters and named returns

Two positional arguments are fine. Three or more become an object, because
JavaScript has no named arguments and nobody should have to hover to learn what
`true` means at a call site.

```ts
// preferred once a call site stops reading like a sentence
sendNotification({ topic, title, message, priority, tags });

// sanctioned exception, documented rather than churned:
signed(env.OPENSHIP_HMAC, raw, request.headers.get("x-openship-signature-256"))
```

The exception stands because each argument is a distinct primitive and there is
exactly one call site whose reading is unambiguous. If that function gains a fourth
argument or a second caller, convert it.

Return an object when the name does not explain the value. `{ ok, status }` is the
model; a bare boolean would leave the reader guessing.

### 2.7 Model variants as discriminated unions

Tag with `kind`, never `type`: that word is already overloaded in TypeScript. Each
variant carries only the fields that exist in that state, and TypeScript narrows the
payload inside each branch.

```ts
type DeliveryResult =
  | { kind: "delivered"; status: number }
  | { kind: "rejected"; status: number; reason: string }
  | { kind: "unreachable"; error: string };

function describe(result: DeliveryResult): string {
  if (result.kind === "delivered") return "ok " + result.status;
  if (result.kind === "rejected") return "rejected: " + result.reason;
  return "unreachable: " + result.error;
}
```

**Own state gets a union. Untrusted wire data does not.** `OpenshipPayload` is all
optional fields on purpose: it is an external payload that has not been validated, so
a union would be a lie about data we have not checked. Validate at the boundary, then
narrow.

### 2.8 Exhaustive checks

Any union you introduce gets an exhaustiveness guard, so adding a variant becomes a
compile error at every site that must change.

```ts
function assertNever(value: never): never {
  throw new Error("Unhandled variant: " + JSON.stringify(value));
}
```

The first place this earns its keep is the category to priority/tag mapping. If
`ALERT_CATEGORY` ever becomes a list of `kind` cases, every branch ends with
`assertNever(kind)`.

Prefer a series of `if` branches with early returns over `switch`. Both are fine; the
repo uses `if`, and consistency beats preference.

### 2.9 One source for types and config

This is the Worker-scale version of letting a union flow from the schema to the UI: a
value is declared **once**, and both the runtime and the compiler follow it.

| Value | Declared in | Reaches code as |
| --- | --- | --- |
| topic, base URL | `wrangler.toml` `[vars]` and `.env.schema` | `env.NTFY_TOPIC`, typed literal |
| token, HMAC secret | Worker secret and `.env.schema` | `env.NTFY_TOKEN` via `env.d.ts` |

Never restate a config value in `worker.ts`. If you catch yourself writing
`"openship-alerts"` or a hostname in application code, the value belongs in config.

---

## 3. Worker-specific rules

### 3.1 Verification happens before parsing

The order inside the handler is a security property, not a style choice:

1. reject the wrong method,
2. read the **raw** bytes once through a byte-capped stream,
3. verify the HMAC over those raw bytes,
4. only then decode and `JSON.parse` the same bytes.

Never parse unverified input, and never re-read the body after verifying: the
signature covers exactly the bytes you parsed. `text()` is the wrong door: it
decodes before you verify, so a BOM or an invalid byte changes what you hash and a
correctly signed body is rejected.

### 3.2 Compare secrets in constant time

Never `===`, `includes`, or `startsWith` on a secret or a signature. Accumulate with
XOR and compare the final diff (section 2.4). A length check before the loop is the
only permitted shortcut, and it leaks length alone.

### 3.3 No unhandled throws

An exception escaping `fetch` becomes a Cloudflare 1101 page with no useful status.
Every path returns a `Response`, and outbound calls are wrapped so a network failure
maps to a status (see section 6, item 1).

### 3.4 Response contract

- Rejections: plain text, one short line, stable status (405 / 401 / 400).
- Success: JSON `{ ok, status }` with `content-type: application/json`.
- Never echo the upstream body, the signature header, or a token. The caller gets a
  status, not a debug dump.

### 3.5 Logging

One structured JSON line per relay attempt, so a logged pair can become a test case:
`input` holds the fields the sanitizer uses (`category` and the seven payload fields),
`output` holds the sanitized notification (title, message, click, priority, tags).

Only those allowlisted fields are logged; unknown payload keys are dropped. Values are
byte-capped and secret-looking `key=value` / `Bearer` values become `[redacted]`.
Backup error messages are fully redacted in logs because their contents may contain
unlabelled secrets; policy identifiers are also redacted. Both remain readable in
the ntfy notification, which includes the full validated policy identifier.

Banned in any form, including error messages: the raw body, the signature header,
`NTFY_TOKEN`, `OPENSHIP_HMAC`. Secret hygiene is part of readability.

### 3.6 Limits are named constants, and they are byte limits

The limits are policy decisions, so they are named. They are also **bytes**: ntfy
rejects a message over 4096 bytes, and a character budget of 1500 becomes 6000 bytes
for an emoji-heavy payload. `truncateToBytes` cuts on a byte budget without
splitting a character.

```ts
const TITLE_LIMIT = 120; // bytes
const MESSAGE_LIMIT = 1500; // bytes
const CLICK_LIMIT = 2048; // bytes; longer URLs are dropped, not truncated
```

### 3.7 Naming

Self-documenting names are the highest-leverage readability work in a small file. No
single letters, no abbreviations, no truncation.

| Now | Should be |
| --- | --- |
| `enc` | `encoder` |
| `cat` | `category` |
| `p` | `payload` |
| `ALERT` | `ALERT_CATEGORY` |
| `lines` | `messageLines` |

Conventions: `SCREAMING_SNAKE_CASE` for module-level constants; `camelCase` for values
and functions; verbs for functions (`buildNotification`, and `signed` becoming
`hasValidSignature`); `is`/`has` prefixes for booleans. Types and interfaces are
`PascalCase` and name the thing rather than carrying a suffix: `OpenshipEvent`, not
`OpenshipEventInterface`.

### 3.8 File layout

One concern per file. When `worker.ts` passes about 150 lines, or gains a second
responsibility (payload shaping versus HMAC versus delivery), move that concern into
`src/` and leave the handler as a list of intentions.

Order inside a module: imports, constants, types, pure helpers in dependency order,
exported handler last.

---

## 4. Tests

- One test per guard clause: 405, 401 for a missing signature, 401 for a bad
  signature, 400 for invalid JSON, happy path, non-alert priority, 502 for an upstream
  failure.
- The `env` fixture always passes **all four** keys. A partial env fakes a
  configuration the Worker cannot actually run with.
- Mock `fetch` globally and never touch the network. Assert on the outgoing payload
  (topic, priority, click, title), not merely the status code.
- No sleeps, no timer assumptions, no snapshots of formatted prose.
- A behaviour change without a test is an unfinished change.

---

## 5. The PEER rubric

Run every pull request against these four questions plus one repo-specific check.
Ninety seconds per file.

| | Question | What failing looks like |
| --- | --- | --- |
| **P**redictable control flow | Can I read each function top to bottom without backtracking? | nested `if`, `switch` mixed with `if`, exits buried mid-function |
| **E**xplicit variants | Is a value that can take several shapes modelled with a `kind` tag? | one interface with six optional fields and a comment explaining which go together |
| **E**arly returns | Are rejection states handled before the happy path? | status codes decided halfway through building a message |
| **R**ight-sized files | One concern per file; functions readable without scrolling? | `worker.ts` at 300 lines holding HMAC, shaping, delivery and retries |
| **B**oundary safety (repo) | Verify before parse, constant-time compare, no secret in a log or response? | `JSON.parse` before `signed()`, `===` on a signature, token in an error string |

Yes on all five ships. No on two or more goes back with a comment naming the row.

---

## 6. Known deviations

None open. The audit's findings are paid down: a non-string `category` no
longer throws, the body is hashed as raw bytes, the body size is capped while it is
read, missing config fails closed, limits are byte-based and named, the alert
regex matches whole segments, and every branch has a test.

Two judgement calls remain, both deliberate:

1. **Every upstream failure still becomes 502.** ntfy answering 401 (bad token) and
   500 (its own fault) look identical to the caller, so a terminal error is retried
   like a temporary one. Fixing it means knowing OpenShip's retry policy; until then
   the log line is the only thing that tells them apart.
2. **Only `click` is filtered, not the message body.** A `javascript:` URL is
   dropped from `click` but still appears as text in the message.

Three deviations cannot return unnoticed, because the linter fails on them: an
unnamed limit in a two-argument `slice`, a single-letter identifier, and
`===` against a secret-named operand.

---

## 7. Pull request checklist

- [ ] `npm ci && npm run check && npm test` green
- [ ] rubric in section 5 passes
- [ ] no `any`, no `@ts-ignore`, no non-null assertion on an external value; if one
      is unavoidable, add a same-line `// reason: ...`
- [ ] config change touches `.env.schema` **and** `wrangler.toml` or the Worker secret
      **and** regenerated types **and** the test fixture
- [ ] no hardcoded hosts, topics or tokens
- [ ] README updated when the deployment story changes

---

## 8. For AI agents

Agents are held to the same rules, and they have a documented tendency to break three
of them. Before opening a pull request, check:

- Did you hoist a helper that has exactly one caller? Inline it (section 2.1).
- Did you invent a `kind` union over an unvalidated wire payload, or add `any` to
  silence a narrowing error? Model the boundary instead (section 2.7).
- Did you restate a config value in code instead of reading `env`? (section 2.9)

The operational contract for agents lives in `AGENTS.md`. This file is the style
authority that document defers to.

---

## 9. What the linter enforces

`eslint.config.mjs` implements the rules below that can be decided by a machine.
Everything else is a review question, and the table says so, because a style guide
that pretends to be fully automated gets trusted less than one that is honest about
its blind spots.

| Guide | Mechanised? | Rule that does it |
| --- | --- | --- |
| 2.1 short functions | no | judgement |
| 2.2 early returns | no | judgement |
| 2.3 braces | **yes** | `curly: multi-line` |
| 2.4 `const` | **yes** | `prefer-const`, `no-var`, `prefer-object-spread` |
| 2.5 no negated ternary, no `!!` | **yes** | `no-restricted-syntax` selectors |
| 2.6 object parameters | no | judgement |
| 2.7 `kind` unions, interface for shapes | partly | `consistent-type-definitions` (interface); the union itself is judgement |
| 2.8 exhaustive checks | no | judgement |
| 2.9 single source for config | no | judgement (grep for hostnames and topic names) |
| 3.1 verify before parse | no | judgement; the test suite encodes the order |
| 3.2 constant-time compare | **yes** | `no-restricted-syntax` on `===`/`!==` with a secret-named operand, plus `eqeqeq` |
| 3.3 no unhandled throws | no | judgement |
| 3.4 response contract | no | judgement |
| 3.5 no secret in logs | **partly** | allowlisted fields + redaction test |
| 3.6 named limits | **yes** | `no-restricted-syntax` on `slice(0, <literal>)` |
| 3.7 naming | **partly** | `naming-convention` + single-letter ban; abbreviations are review-only |
| 3.8 file layout | no | judgement |
| 4 tests | partly | `npm test` proves the suite passes; "one test per guard clause" is review |
| 5 PEER rubric | no | judgement |

Formatting is Prettier at 120 columns. It is not derived from this guide; it is
there so that 2.3 and code review comments about layout stop being arguments.

The mechanical checks that matter most here cannot be written as lint rules:
verifying the signature before parsing, wrapping every outbound call, and never
logging a secret. Those three are the review checklist for this Worker.
