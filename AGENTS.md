# AGENTS.md

Instructions for AI coding agents working in this repository.

**Style authority: [`STYLE_GUIDE.md`](./STYLE_GUIDE.md).** Read it before your first
edit. Everything below is the operational contract; the guide explains the reasoning
and the patterns behind it. When the two disagree, the guide wins.

## What this repository is

A single Cloudflare Worker (~60 lines) that receives HMAC-signed OpenShip webhooks and
relays them to an ntfy topic. TypeScript entry point: `worker.ts`.

## Commands

| Command | Purpose |
| --- | --- |
| `npm ci` | install exact locked dependencies |
| `npm run check` | types + lint + format check + `tsc --noEmit`; must exit 0 |
| `npm run lint` | ESLint with the mechanised guide rules (`STYLE_GUIDE.md` section 9) |
| `npm run format` | Prettier rewrite; CI runs `format:check` |
| `npm test` | `node --test` against `worker.ts`, must exit 0 |
| `npm run types` | regenerate `worker-configuration.d.ts` after config changes |
| `npm run dev` | `varlock-wrangler dev`, needs the two secrets in `.env` |

The CI gate is `npm ci && npm run check && npm test`. Run it before claiming a task is
done. Do not deploy, and do not run `npm run deploy` or `npm run preview` unless
explicitly asked.

## Never

- Edit `worker-configuration.d.ts` by hand. It is generated; run `npm run types`.
- Put anything in `env.d.ts` other than the Worker secrets that wrangler cannot infer.
- Hardcode a host, topic, or credential in `worker.ts`. Read `env.*`.
- Log or return the raw request body, the signature header, `NTFY_TOKEN`, or
  `OPENSHIP_HMAC`.
- Replace the constant-time signature comparison with `===` or a hash-string compare.
- Parse the request body before the signature is verified, or read it with `text()`
  before verifying (that decodes first, so a BOM changes what you hash).
- Trust the declared type of a webhook body. It is JSON off the wire: check
  `typeof` before you call a string method on it.
- Send a request with an empty `NTFY_TOKEN`. A missing token fails closed (500).
- Add a dependency, a config option, or a file that the task does not need.

## Adding or changing configuration

Four files move together. Touching one and not the rest breaks either the type check or
the deploy.

1. Public value: `wrangler.toml` `[vars]` only. Do not also list it in `.env.schema`;
   two homes means dev and production can disagree.
2. Sensitive value: create the Worker secret in the dashboard, declare it in
   `env.d.ts` so the type exists, and add it to `.env.schema` so `npm run dev` can
   resolve it locally.
3. `npm run types`, then add the key to the `env` fixture in `test/worker.test.mjs`.

## Changing behaviour

- Every guard clause has a test in `test/worker.test.mjs`. A behaviour change without a
  test is not finished.
- Mock `fetch`; never hit the network in a test.
- Keep the request pipeline order from the guide (section 3.1).

## Definition of done

- [ ] `npm run check` and `npm test` both green (check covers lint, format and types)
- [ ] the PEER rubric in `STYLE_GUIDE.md` section 5 passes for the files you touched
- [ ] no `any`, no `@ts-ignore`, no non-null assertion on external input
- [ ] config changes completed all four steps above
- [ ] no new known deviation from section 6 of the guide

If you believe a rule in the guide is wrong, say so in your summary with the specific
case rather than quietly working around it.
