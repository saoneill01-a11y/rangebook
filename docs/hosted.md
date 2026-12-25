# Running Range Book as a hosted service

This is for running one Range Book that the public can sign up for and pay to use (like `app.rangebook.org`). If you run Range Book for yourself, your family or your club, you don't need any of this: leave `HOSTED` off and nothing here appears.

With `HOSTED=true`, Range Book adds:

- **Create an account** on the sign-in page: name, email, password, and a box to agree to the Terms and Privacy policy. A link is emailed to confirm the address before the account can be used.
- **Sign in with an email address**, and **Forgot your password?** (an emailed link that works for an hour).
- **A free trial** (30 days by default, no card), then a **subscription** through Stripe, monthly or yearly. Subscribing during the trial doesn't cut it short: the first charge is when it ends.
- **More › Account › Subscription**: the plan, renewal date, and buttons that open Stripe's own pages to subscribe, change the card or plan, or cancel. Card details never reach Range Book.
- **When a trial or subscription ends**, the account is read-only: everything can still be looked at and downloaded (backup, Excel, PDF), but nothing can be added or changed until it's renewed. A notice at the top says when it will be deleted.
- **More › Account › Delete my account** (with the password), which also stops the subscription. **Change email** re-confirms the new address.
- Reminder emails: 3 days before a trial ends, and a week before a lapsed account would be deleted.
- **Unconfirmed sign-ups are deleted after 7 days** (when the confirm link runs out), so nobody can hold on to someone else's email address. They could never be used, so nothing is lost. The real owner can also take the address back sooner with **Forgot password**.
- **Limits, since anyone can sign up:** emails (3 in 15 minutes to one address, 5 for one account), imports (one at a time, no database files), and 200 MB of the disk is always kept free. If you see "The disk is nearly full" in the log, make the volume bigger.
- Hosted defaults: guest mode off, community ammo sharing off, a 2 GB storage limit per person, and no sharing between accounts (no list of who else is on the server). Accounts with admin rights (you) are never limited.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `HOSTED` | `false` | `true` turns on everything on this page |
| `PUBLIC_URL` | *(required)* | The site's address for links in emails and the way back from Stripe, e.g. `https://app.rangebook.org`. Hosted mode won't start without it, so a reset link can never point at another site |
| `TRIAL_DAYS` | `30` | Length of the free trial |
| `DELETE_DAYS` | `90` | Days after a trial or subscription ends before the account is deleted |
| `AUTO_DELETE_LAPSED` | `false` | Deleting lapsed accounts only happens when this is `true` and a warning email really went out at least 7 days before. Someone whose email isn't confirmed can't be warned, so they're kept, and Stripe is asked first. While it's `false`, accounts past their date are listed in the log and kept |
| `HOSTED_QUOTA_MB` | `2048` | Storage per person on a new hosted Range Book (change it later on the Admin page) |
| `PRICE_MONTH_LABEL` / `PRICE_YEAR_LABEL` | `$3 a month` / `$24 a year` | How the prices are shown in Range Book. The real prices are the Stripe prices below |
| `EMAIL_PROVIDER` | *(blank)* | `postmark` or `resend`. Blank: emails are written to `outbox/` in the data folder instead of sent (for testing) |
| `EMAIL_KEY` | | The email service's API key (Postmark server token, or Resend API key) |
| `EMAIL_FROM` | `Range Book <no-reply@rangebook.org>` | The sender. The domain has to be verified with the email service |
| `SUPPORT_EMAIL` | `hello@rangebook.org` | Where people can write, in the "your email address was changed" email |
| `STRIPE_SECRET_KEY` | | Stripe secret key (`sk_test_…` while testing, `sk_live_…` for real) |
| `STRIPE_WEBHOOK_SECRET` | | The signing secret of the webhook below (`whsec_…`) |
| `STRIPE_PRICE_MONTHLY` / `STRIPE_PRICE_YEARLY` | | The Stripe price ids (`price_…`) for the two plans |
| `STRIPE_TAX` | `false` | `true` has Stripe Tax work out sales tax at checkout and add it on top of the price; checkout then asks for the customer's address. Turn on Stripe Tax and add your registrations in Stripe first |

Also set `COOKIE_SECURE=true` and `TRUST_PROXY=true` (behind Fly's proxy or a reverse proxy; `TRUST_PROXY=cloudflare` behind Cloudflare), and keep secrets out of files: on Fly, use `fly secrets set`.

## The test server on Fly.io

`fly.hosted.toml` (in this folder) runs hosted Range Book as its own Fly app, `rangebook-hosted`, built from this folder's code. Your own server and the demo aren't touched, and nothing has to be released first. It costs about $5–8 a month (a small machine that stays on, plus storage).

Run these in this folder, once:

1. Make the app: `fly apps create rangebook-hosted`
2. Make its data storage (3 GB to start; it can grow later): `fly volumes create rangebook_hosted_data --size 3 --region ord -a rangebook-hosted`
3. Set your admin account (use your own username and a strong password): `fly secrets set ADMIN_USERNAME=yourname ADMIN_PASSWORD=your-password -a rangebook-hosted`
4. Put it online: `fly deploy -c fly.hosted.toml`

Then open https://rangebook-hosted.fly.dev and sign in with that account. To update it later with the newest dev code, run `fly deploy -c fly.hosted.toml` again.

Until an email service is set up, the emails it would send (confirm your address, password reset) are saved in `/data/outbox` on the server instead. To read them: `fly ssh console -a rangebook-hosted -C "sh -c 'tail -n 20 /data/outbox/*'"`.

Stripe test mode: once Stripe is set up (below) with test keys, `fly secrets set STRIPE_SECRET_KEY=sk_test_… STRIPE_WEBHOOK_SECRET=whsec_… STRIPE_PRICE_MONTHLY=price_… STRIPE_PRICE_YEARLY=price_… -a rangebook-hosted`. Setting secrets restarts it.

The address `app.rangebook.org`: `fly certs add app.rangebook.org -a rangebook-hosted`, add the A and AAAA records it shows in Cloudflare (DNS only, grey cloud), set `PUBLIC_URL` in `fly.hosted.toml`, redeploy, and change the Stripe webhook to the new address.

## Stripe, step by step

1. In Stripe, make a product "Range Book" with two recurring prices (monthly and yearly). Put their ids in `STRIPE_PRICE_MONTHLY` and `STRIPE_PRICE_YEARLY`.
2. **Developers › Webhooks › Add endpoint**: `https://<your address>/api/stripe/webhook`, with the events `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated` and `customer.subscription.deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`. A message from Stripe only makes Range Book ask Stripe how the subscription stands now, so late or repeated messages do no harm; the secret key needs to be able to read subscriptions. Everyone who has subscribed is also checked once a day.
3. **Settings › Billing › Customer portal**: turn on updating the payment method, switching between the two prices, cancelling (at the end of the period), and invoice history.
4. **Settings › Billing › Subscriptions and emails › Manage failed payments**: retry for about two weeks, then **cancel the subscription**. While Stripe retries, the account keeps working with a "payment didn't go through" notice; when Stripe cancels it, the account turns read-only.
5. **Sales tax** (if you collect it): in Stripe, turn on **Stripe Tax**, add your registration (for example Washington), and set both prices' tax behavior to **exclusive** (tax is added on top). Then set `STRIPE_TAX=true`.
6. Try everything in test mode first (test card `4242 4242 4242 4242`), then switch the keys, prices and webhook to live mode.

## What's kept about each account

Besides the person's own Range Book data: their email address, whether it's confirmed, when they agreed to the Terms, the trial's end date, and from Stripe the customer and subscription ids, the plan, its status and when the paid period ends. Range Book never sees or stores card details.
