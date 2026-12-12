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

## Local

```sh
npm ci
npm test
npm run dev
```

`npm run dev` goes through `varlock-wrangler`, so `NTFY_TOKEN` and `OPENSHIP_HMAC`
must resolve locally (`.env`, per `.env.schema`).
