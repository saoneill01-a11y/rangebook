# Range Book for iPhone and iPad 1.1.0 (build 4): App Store submission

Built from the `ios` branch. In Xcode: open `ios/RangeBook.xcodeproj`, pick **Any iOS Device**, then
**Product › Archive › Distribute App › App Store Connect**.

## What's New in This Version

> Range Book Online: no server needed. Tap Range Book Online on the first screen to sign in or create an account (30 days free). Your own Range Book server still works as before.
>
> Use a phone on your scope as your iPad's Live target camera, linked directly, even with no cell signal.

## Description: add near the top

> Use Range Book Online (app.rangebook.org), with nothing to set up, or connect to a Range Book server you run yourself.

## App Review notes

> Range Book connects to a Range Book server. On the first screen, tap "Range Book Online" to use our hosted service at app.rangebook.org, or type the address of a self-hosted Range Book server.
>
> Review account for Range Book Online: (email and password of the reviewer account, see below)
>
> To try the app without an account: on the first screen, type demo.rangebook.org as your own server, tap Connect, then tap "Try it as a guest". Nothing entered there is saved.
>
> Range Book Online accounts include a free 30-day trial. Subscriptions ($24/year or $3/month) are purchased on our website: in the app, the Subscribe button opens our Stripe checkout page in Safari (US storefront, Guideline 3.1.1(a), external purchase link). No digital goods are sold inside the app. Accounts can be deleted in the app under More › Account › Delete my account.
>
> The app can also connect to a user's own self-hosted Range Book server (free, open-source software). Bluetooth is used for chronographs; local network for a self-hosted server, a Longshot target camera, and linking a nearby iPhone and iPad.

**Reviewer account:** before submitting, create one at app.rangebook.org with an address you control (for example `yourname+apple@...`), confirm it from the email, and put its email and password in the App Review sign-in fields in App Store Connect. Its 30-day trial gives the reviewer full access. Delete it after approval.

## App Privacy (the privacy label)

The app now has an account service you run, so the answer changes from "Data Not Collected" to **"Yes, we collect data"**. Data is collected only for people who use Range Book Online. A self-hosted server is the user's own, so nothing from it reaches you.

For each type below, answer: used for **App Functionality** only; **linked to the user's identity: Yes**; **used for tracking: No**.

| Category | Type | Why |
|---|---|---|
| Contact Info | **Email Address** | sign-in, confirming the address, password resets |
| Contact Info | **Name** | the name on the account |
| User Content | **Photos or Videos** | photos of targets, guns, boxes and range trips |
| User Content | **Other User Content** | loads, notes, range trips, gear and documents |
| Location | **Precise Location** | a range trip's location and weather, saved with the trip |
| Identifiers | **User ID** | the account number |
| Purchases | **Purchase History** | the subscription plan and renewal date (paid on the website) |

Not collected: health, financial info (cards stay with Stripe), contacts, browsing or search history, diagnostics, usage data, sensitive info. No tracking and no third-party advertising.

Privacy policy URL (unchanged): https://rangebook.org/privacy.html (its "Hosted Range Book" section covers Range Book Online).

If App Review insists on in-app purchase: hide the Subscribe buttons in the app (`window.RB_APP` in `drawSubscription`, server repo) and resubmit.
