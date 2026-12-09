# Table Service — QR Restaurant Ordering

Cloudflare Pages + Pages Functions + Neon PostgreSQL.

## Neon project already provisioned

- Project: `restaurant-qr-ordering`
- Project ID: `orange-haze-21190706`
- Default branch: `main`
- Branch ID: `br-lucky-boat-amwmh8p3`
- Database: `neondb`
- Region: `aws-us-east-1`
- Tables 1 and 2 are active. Seed tables 3–10 are inactive and can be re-enabled from SQL if needed.
- The database schema and supporting indexes have already been applied to this Neon project.
- Twelve sample menu items are present. Replace these with the restaurant's actual menu before opening to customers.

**Security:** The Neon application connection string is a restricted read/write application credential. It is deliberately NOT embedded in this ZIP, frontend code, or `wrangler.toml`. Add it as a Cloudflare secret. Do not expose it in `VITE_` variables or browser code.

## Deploy to Cloudflare Pages

1. Extract this ZIP and push the folder contents to a new private GitHub repository, or upload the project through your preferred Cloudflare Pages Git integration.
2. In Cloudflare Dashboard, open **Workers & Pages → Create → Pages → Connect to Git** and select the repository.
3. Set:
   - Framework preset: `None`
   - Build command: `npm run build` (no npm packages required)
   - Build output directory: `dist`
   - Root directory: `/`
4. Add these **environment variables / secrets** under Pages → Settings → Variables and Secrets for both Production and Preview as appropriate:

   | Name | Type | Value |
   |---|---|---|
   | `DATABASE_URL` | Secret | The `restaurant_app` pooled connection string supplied separately in the ChatGPT response, or copy it from Neon Console → Connect |
   | `APP_SECRET` | Secret | A long random secret, at least 32 random bytes |
   | `ADMIN_USERNAME` | Secret or variable | Your chosen admin username |
   | `ADMIN_PASSWORD` | Secret | A long, unique admin password |

   `NEON_PROJECT_ID` and `NEON_BRANCH_ID` are already included as non-secret values in `wrangler.toml`.
5. Save variables and trigger a new deployment.
6. Open your Pages URL. The admin login appears at `/`. Customer QR links are `https://YOUR-PAGES-DOMAIN/?table=1` and `...?table=2`.
7. Sign in, open **Table QR codes**, print each table's QR, and place it at the matching table.

### Neon connection string

In Neon Console, open project `restaurant-qr-ordering` → **Connect** → choose branch `main`, database `neondb`, role `restaurant_app` (least-privilege read/write application role), then copy the pooled connection string. Add that value only to Cloudflare's `DATABASE_URL` secret. Never paste it into public source files or commit it to Git.

## Local development

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with the Neon DATABASE_URL, APP_SECRET and admin credentials
npm run dev
```

For testing Pages Functions locally, install Wrangler separately and use `npx wrangler pages dev dist`; first run `npm run build`. Keep `.dev.vars` private. The QR renderer is loaded from cdnjs in the admin browser, so the QR management screen needs internet access.

## Included features

- Admin-only login using Cloudflare environment secrets and an HTTP-only signed session cookie.
- Card-based admin home; selecting a table opens a floating table-configuration modal.
- Two active tables initially, dynamic Add Table, table-specific QR generation and print.
- One active browser/device session per table; a second phone sees “Table already in process”.
- The claiming phone's token is required to read/edit its table order.
- Unused table claim expires after five minutes; a placed order keeps its session until staff clears it.
- Customer can edit the order for three minutes from order placement. Server enforces the deadline.
- Admin physical-presence and order-verification checks; order confirmation sends it to the kitchen workflow.
- Printed order slips with order reference, table, date/time, line items and total.
- Clear suspected fake order revokes the current device session and cancels only an unverified pending order. It never silently cancels a verified kitchen order.
- Counter payment recording for cash, card or UPI; table clearing advances the table session number.
- Menu CRUD, availability control and order history.
- Neon PostgreSQL is accessed only from Pages Functions; DB credentials never go to the browser.

## Important operational notes

- This is a first working release. The QR is a static table locator; the first phone to claim an unused table obtains its temporary session. A person who photographs the QR can still claim first from elsewhere, but cannot trigger kitchen preparation because staff must physically verify the customer and order.
- The admin's **Clear suspected fake order** action is intended for an unverified order/session. Verified orders need a deliberate cancellation and kitchen communication process.
- Use a reliable printer. Browser printing is used for order slips and QR labels.
- This release uses 12-second admin dashboard polling rather than a websocket push channel.
- Sample menu prices and dishes are demo data, not a real restaurant menu.
- Do not use a shared public admin password. Rotate it if it is exposed.
