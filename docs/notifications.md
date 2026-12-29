# Notifications on phones

The Android and iPhone apps can show a notification when something sells, and when something can't
wait: a sold item that is still up on another marketplace, or a marketplace that signed you out.

How fast a sale arrives depends on the marketplace. eBay is checked every few minutes, Facebook about
once an hour and not at night.

Phones only take notifications through Google and Apple. Your server hands them to Firebase, Google's
free service for this, with a project of your own. Until you connect one, nothing is sent anywhere.

## Connect Firebase

1. Open the [Firebase console](https://console.firebase.google.com) and create a project. It doesn't
   need Google Analytics.
2. Open **Project settings**, then **Service accounts**. Click **Generate new private key** and save
   the file. Keep it private: it can send notifications to your phones.
3. In OpenVend, open **Notifications**, click **Connect** and choose the file.

OpenVend adds its Android and iPhone apps to the project by itself.

Then open the app on each phone, go to **More**, **Notifications**, and switch on what you want to
hear about. **Send a test** shows whether it arrives. Every phone has its own switches, and logging
out turns them off. So does not opening the app for 90 days (`SESSION_TTL_DAYS`).

## iPhones

Apple only accepts notifications from whoever signed the app. If you build and sign the iPhone app
yourself ([app/README.md](../app/README.md#iphone)):

1. In your Apple developer account, open **Identifiers**, choose the app and tick **Push
   Notifications**. Then edit and save the app's provisioning profile, download it and use it for the
   next build.
2. Under **Keys**, create a key with **Apple Push Notifications service**. Apple gives you the `.p8`
   file once.
3. In Firebase, open **Project settings**, **Cloud Messaging**, choose the Apple app and upload the
   `.p8` file with its key ID and your team ID.

To build on your own Mac, also add `CODE_SIGN_ENTITLEMENTS = Runner/Runner.entitlements` to
`app/ios/Flutter/Signing.xcconfig`. The TestFlight workflow does that by itself.

An iPhone app that someone else signed can't get notifications from your server. Android has no such
limit.

## When nothing arrives

- Android phones need Google Play services.
- Look in the phone's own settings for OpenVend's notifications. Android lists sales and problems
  separately.
- Under **Alerts**, OpenVend tells admins when Firebase refused a notification, and why.
- The server needs to reach `oauth2.googleapis.com`, `firebase.googleapis.com` and
  `fcm.googleapis.com`.

## What Google and Apple see

The text of each notification (such as the title of the item, the price and the marketplace), an id
for the phone, and when it was sent. The key is encrypted on your server and never leaves it.
