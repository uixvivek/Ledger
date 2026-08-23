# The Ledger — Training Log

Personal fitness & nutrition tracker. Static site, syncs to Supabase.

## Files in this repo
- `index.html` — page structure and markup
- `style.css` — all styling
- `app.js` — all app logic (Supabase keys live at the top of this file)
- `manifest.json` — makes it installable as a home-screen app
- `icon-192.png`, `icon-512.png` — app icons

## Deploy

1. Create a new GitHub repo and push all 6 files to it (root of the repo, no subfolder).
2. Go to [vercel.com/new](https://vercel.com/new), import that GitHub repo.
3. No build settings needed — leave everything default (it's a static site) and click **Deploy**.
4. Open the resulting `.vercel.app` URL on your phone in Chrome, sign up with an email + password, and use **Install app** from Chrome's menu to add it to your home screen.

## Notes
- Data lives in Supabase, tied to whichever account you sign in with — same login works across any device.
- Use the **Export backup (.json)** button in Profile occasionally and save the file somewhere safe (Drive, email to yourself) as an extra safety net.
- To point a custom domain (e.g. a subdomain of uixvivek.in) at this, do it from the Vercel project's Domains settings after the first deploy.
