# localareanetworks.events - placeholder site

Static GitHub Pages site with two forms (newsletter, event submission).
Submissions go to a Google Apps Script web app that screens bots and writes rows into a Google Sheet.

Flow: page form + Cloudflare Turnstile -> Apps Script doPost (honeypot, fill-time, Turnstile siteverify, field checks, rate limit) -> Google Sheet tabs Newsletter / Events / Rejects.

## Files

1. CNAME - custom domain for GitHub Pages
2. index.html - landing page ("calendar coming soon")
3. subscribe.html - newsletter form
4. submit-event.html - event form
5. privacy.html - placeholder privacy notice (complete before launch)
6. assets/style.css, assets/forms.js - shared styles and submit handler
7. apps-script/Code.gs - server code (paste into Apps Script; it does not run on GitHub)


## Tests

1. Valid newsletter signup -> one Newsletter row with verified = n; confirmation email arrives; pressing the button sets verified = y, status = active.
2. Same email again -> same on-page message, no duplicate row.
3. Valid event -> one Events row with status = pending; admin email if ADMIN_EMAIL is set.
4. Bot paths (each should write a Rejects row and no data row):
   a. curl -L -X POST -H "Content-Type: text/plain" -d '{"form":"event","loaded_at":0}' "<exec-url>" -> rejected (timing).
   b. Same with a recent loaded_at and no token -> rejected (turnstile missing token).
   c. Fill the hidden "website" field via DevTools -> page shows success, Rejects shows honeypot.
   d. Submit within 3 seconds of page load -> rejected (timing).
   e. Re-send a captured request (same token) -> rejected (Turnstile timeout-or-duplicate).
   f. Fourth submission from the same email inside an hour -> rejected (rate limit).
5. Turnstile always-fail test key 2x00000000000000000000AB on a staging branch -> form cannot pass.
6. Browser console on each page -> no Content-Security-Policy errors.
7. Cell injection: event title "=HYPERLINK(...)" -> stored as text with a leading apostrophe.

## Limits to know

1. MailApp quota on a consumer Google account is about 100 recipients per day; confirmation emails stop when it runs out (form then says signups are paused for the day).
2. Move confirmed subscribers to a newsletter service (Buttondown, MailerLite) before sending real newsletters.
