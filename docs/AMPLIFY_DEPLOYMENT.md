# Updating the AWS Amplify deployment

This covers deploying the **frontend** (including the laundry operations UI, the
QR customer page and the admin fleet dashboard) to the existing Amplify app.

It supersedes the Amplify portion of `DEPLOYMENT.md`, which describes the
original all-AWS architecture (Lambda + RDS + Cognito). That is no longer how
the backend runs — see "Architecture" below.

---

## 1. Architecture: what runs where

Amplify hosts **static files only**. It cannot run the backend.

```
                        ┌──────────────────────────────┐
                        │ AWS Amplify (static SPA)     │
                        │  /laundry      ops UI        │
                        │  /machine/:qr  customer page │
                        │  /fleet        admin UI      │
                        └──────────────┬───────────────┘
                                       │ HTTPS (VITE_API_ENDPOINT)
                   ┌───────────────────┴────────────────────┐
                   │                                        │
        ┌──────────▼──────────┐                  ┌──────────▼──────────┐
        │ Fleet HUB backend   │◄── health push ──│ Property site server│
        │ FLEET_ROLE=hub      │    (outbound)    │ FLEET_ROLE=site     │
        │ serves /api/fleet/* │                  │ Postgres + Mosquitto│
        └─────────────────────┘                  │ + backend + nginx   │
                                                 └─────────────────────┘
                                                   one per property
```

Consequences worth being explicit about:

- **A property's site server is not reachable from the internet.** It sits
  behind the property's NAT and is designed to keep working with no internet at
  all. So the Amplify-hosted UI cannot talk directly to a site server unless you
  deliberately expose it (VPN, tunnel, or a published port + TLS).
- **The fleet hub is the one component that must be reachable** from each
  property's *outbound* network. Sites push to it; it never polls them.
- Therefore an Amplify build points at **either** a site server (single-property
  operations, usually over VPN) **or** the hub (admin, cross-property). Pick per
  Amplify branch — see §4.

The hub needs somewhere to run (small EC2/Lightsail instance, ECS task, or an
on-prem box with a public DNS name). It is the same image as a site server, just
with `FLEET_ROLE=hub`.

---

## 2. Required environment variables

Set these in **Amplify Console → App settings → Environment variables**.
They are read at *build* time: Vite inlines them into the bundle, so changing one
requires a redeploy, not just a restart.

| Variable | Required | Value |
|---|---|---|
| `VITE_API_ENDPOINT` | **yes** | Backend base URL, no trailing slash, e.g. `https://api.example.com`. The build fails fast if unset. |
| `VITE_LAUNDRY_API_KEY` | for ops UI | Must equal `LAUNDRY_API_KEY` on that backend. |
| `VITE_ENABLE_FLEET` | for admin builds | `true` to show the Fleet nav item. |

### A caution about `VITE_LAUNDRY_API_KEY`

Anything inlined into a frontend bundle is readable by anyone who loads the page.
This key authorizes vends and credit adjustments, so **a public Amplify build
carrying it is effectively publishing that capability**. Until real user auth
lands (`docs/BUILD_PLAN.md` Q14), choose one of:

1. Put the operations build behind Amplify **access control** (Basic auth) and/or
   restrict it to a branch that is not publicly linked — simplest.
2. Omit the key. Read-only pages still work; vend/provisioning buttons return
   401.
3. Serve the ops UI only from the site server on the property LAN (it is already
   built into the site stack) and use Amplify for read-only views.

The **fleet admin key is deliberately not a build variable.** It is typed in by
the operator and held in `sessionStorage`, and the server refuses cross-property
data entirely unless `FLEET_ADMIN_KEY` is set. Do not add it to Amplify.

---

## 3. The SPA rewrite — required, easy to miss

The app uses client-side routing. Without a rewrite, any hard load of a path
that is not a real file returns **404**, which breaks:

- `/laundry`, `/fleet` — bookmarked or refreshed admin pages
- `/machine/SABIN-001-W` — **every QR label**, which is the whole customer flow

`amplify.yml` cannot declare rewrites, so configure it once per app.

**Console:** App settings → Rewrites and redirects → Add rule

| Source | Target | Type |
|---|---|---|
| `/<*>` | `/index.html` | `404 (Rewrite)` |

**CLI** (equivalent, using `deploy/amplify-rewrites.json`):

```bash
aws amplify update-app \
  --app-id <YOUR_APP_ID> \
  --custom-rules file://deploy/amplify-rewrites.json
```

Verify after deploying:

```bash
curl -I https://<your-domain>/machine/SABIN-001-W   # expect 200, not 404
```

---

## 4. Branch strategy for the two audiences

Amplify environment variables can be overridden per branch, so one repo serves
both builds:

| Branch | `VITE_API_ENDPOINT` | `VITE_ENABLE_FLEET` | Audience |
|---|---|---|---|
| `main` | property site server (via VPN) or hub | `false` | Property staff |
| `admin` | the fleet hub | `true` | Sabin admins |

Put **access control** on the `admin` branch at minimum.

---

## 5. Deploy

Amplify builds on push to a connected branch:

```bash
git push origin main
```

To build locally exactly as Amplify does:

```bash
VITE_API_ENDPOINT=https://api.example.com \
VITE_LAUNDRY_API_KEY=... \
VITE_ENABLE_FLEET=true \
npm run build --prefix frontend
```

Output is `frontend/dist`, matching `baseDirectory` in `amplify.yml`.

---

## 6. CORS

The backend currently allows all origins (`app.use(cors())`), which was correct
when it was LAN-only. Once an Amplify domain calls it across the internet,
restrict it to that domain in `backend/src/index.ts` rather than leaving it open.

---

## 7. Post-deploy checklist

- [ ] `curl -I https://<domain>/machine/<any-qr>` returns **200** (rewrite works)
- [ ] Browser devtools shows API calls going to `VITE_API_ENDPOINT`, not the
      Amplify domain
- [ ] `/laundry` loads machines (or fails with a clear API error, not a blank page)
- [ ] `/fleet` prompts for the admin key and lists sites after unlocking
- [ ] Admin branch has access control enabled
- [ ] Backend CORS is restricted to the Amplify domain
