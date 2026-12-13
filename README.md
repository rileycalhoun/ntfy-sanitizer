# ntfy-sanitizer

Receives signed OpenShip webhooks and relays them to the `openship-alerts` ntfy topic.

## Deployment

Cloudflare Workers Builds is connected to this repository:

- Build gate: `npm ci && npm run check && npm test`
- Production (`main`): `npm run deploy` → Worker `ntfy-sanitizer`
- Preview (other branches): `npm run preview`, which uses
  `env -u WRANGLER_CI_MATCH_TAG npx wrangler versions upload` to work around the
  current Workers Builds preview tag bug.

`OPENSHIP_HMAC` and `NTFY_TOKEN` are configured as Worker secrets and preserved across builds.

## Logs

Workers Logs is enabled in `wrangler.toml`. Every relay attempt writes one JSON line
with the redacted `input` fields and the sanitized `output`, so a logged pair can be
turned into a test case. Unknown payload keys are dropped and secret-looking
`key=value` / `Bearer` values become `[redacted]`.

## Local

```sh
npm ci
npm run check   # generates worker-configuration.d.ts, then lint, format, types
npm test
npm run dev
```

`worker-configuration.d.ts` is generated and not committed; `npm run check` or
`npm run types` writes it after a clone.

`npm run dev` goes through `varlock-wrangler`, so `NTFY_TOKEN` and `OPENSHIP_HMAC`
must resolve locally (`.env`, per `.env.schema`); the two public values come from
`wrangler.toml` `[vars]`.
