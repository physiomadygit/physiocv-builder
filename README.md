# PhysioCV Builder

Free CV builder for physiotherapists: 15 templates, a scope-of-practice skills picker, live A4 preview, and accounts with saved CVs.

## Files
- `public/index.html` – the whole builder page (works offline too; saves in the browser).
- `lib/app.js` – the account API (sign-up, log-in, saved CV, data export, delete). Only dependency: `pg`.
- `api/index.js` + `vercel.json` – runs the API as a Vercel function; the page is served from `public/`.
- `server.js` – runs the same app as a normal Node server (local or any host).

## First launch: no accounts
Accounts are switched off (`var ACCOUNTS=false;` in `public/index.html`). Anyone can build and download their CV; it is saved only in their own browser. No database is needed.

Deploy: import this GitHub repo in Vercel (framework preset: Other, no build command) and press Deploy.

## Later: turn accounts on
1. Set `var ACCOUNTS=true;` in `public/index.html`.
2. In the Vercel project's Storage tab, add a Neon Postgres database (free plan). It sets `DATABASE_URL` for you.
3. Redeploy. Tables are created on the first request.

## Run locally
```
npm install
DATABASE_URL=postgresql://user@localhost:5432/physiocv node server.js
```
Tables are created automatically on start.

## API
- `GET /api/me` – who is logged in
- `POST /api/signup` `{name, email, password, consent:true}`
- `POST /api/login` `{email, password}` · `POST /api/logout`
- `GET /api/cv` · `PUT /api/cv` `{cv}` – the user's saved CV
- `GET /api/account` – download all stored data · `DELETE /api/account` – delete account and CV
- `GET /healthz`

Passwords are hashed with scrypt; sessions are random tokens stored hashed, in an HttpOnly cookie. State-changing calls must be JSON from the same origin.

## Before launch
- Add a contact email in the privacy policy (footer of `public/index.html`).
- Sign-in attempt limits are kept per server instance; add a shared store if abuse becomes a problem.
