# Restaurant QR Ordering

A Cloudflare Pages + Pages Functions + Neon PostgreSQL starter for table-based QR ordering.

## Features
- QR link per table (`/?table=1`, `/?table=2`, etc.).
- One active customer device/session per table.
- Menu browsing and order submission.
- Admin login and dashboard.
- Admin verifies orders before they are marked ready for the kitchen.
- Admin records payment and clears a table.
- Three-minute customer edit window (and edits stop when admin verifies).
- No database credentials or secrets are stored in source control.

## 1. Database setup
1. Create/use a Neon PostgreSQL database.
2. Open the Neon SQL Editor.
3. Run `NEON_SCHEMA.sql`.
4. Create a restricted database role for the app and use its connection string.

## 2. Local setup
```bash
npm install
cp .dev.vars.example .dev.vars
```
Edit `.dev.vars` with your own values. Never commit `.dev.vars`.

```bash
npm run dev
```

## 3. Deploy to Cloudflare Pages
1. Push this folder to a GitHub repository.
2. In Cloudflare, create a Pages project and connect the GitHub repository.
3. Framework preset: None.
4. Build command: `npm run build`
5. Build output directory: `public`
6. In Pages → Settings → Variables and Secrets, add:
   - `DATABASE_URL`
   - `APP_SECRET`
   - `ADMIN_USERNAME`
   - `ADMIN_PASSWORD`
7. Redeploy after adding variables.

## 4. Admin
Open `/admin.html`. Set a strong admin username and password in Cloudflare secrets.

## 5. QR codes
Each table uses a URL such as:
`https://YOUR-SITE.pages.dev/?table=1`
Generate and print one QR code for each table URL from the admin QR tab or any trusted QR generator.

## Security before launch
Rotate any credentials that were previously pasted into chats or committed. Use a new database role password, new `APP_SECRET`, and new admin password. Do not use the Neon owner connection string in production if a restricted role is available.

This is a starter implementation. Test table locking, order editing, and payment flows with multiple phones before using it for live service.
