# Notifications on phones

The Android and iPhone apps can tell you when something sells, and when something can't wait: a sold item that is
still up elsewhere, or a marketplace that signed you out.

A sale arrives as soon as OpenVend sees it: within about ten minutes on eBay, and about an hour on Mercari and
Facebook. Facebook isn't checked at night.

Phones only take notifications through Google and Apple. Your server sends them through Firebase, Google's free
service, with a project of your own.

## Connect Firebase

1. In the [Firebase console](https://console.firebase.google.com), create a project. It doesn't need Google Analytics.
2. Under **Project settings → Service accounts**, click **Generate new private key** and save the file. Keep it private:
   it can send notifications to your phones.
3. In OpenVend, open **Notifications**, click **Connect** and choose the file. OpenVend adds its apps to the project.
4. On each phone, open **More → Notifications** and switch on what you want to hear about. **Send a test** shows
   whether it arrives.

Each phone has its own switches. Logging out turns them off, and so does not opening the app for 90 days
(`SESSION_TTL_DAYS`).

## iPhones

Apple only accepts notifications from whoever signed the app. So you have to
[build and sign it yourself](../app/README.md#iphone):

1. In your Apple developer account, under **Identifiers**, choose the app and tick **Push Notifications**. Then edit and
   save its provisioning profile, and use the new one for the next build.
2. Under **Keys**, create a key with **Apple Push Notifications service**. The `.p8` file can be downloaded once.
3. In Firebase, under **Project settings → Cloud Messaging**, choose the Apple app and upload the `.p8` file with its key ID
   and your team ID.

On your own Mac, also add `CODE_SIGN_ENTITLEMENTS = Runner/Runner.entitlements` to
`app/ios/Flutter/Signing.xcconfig`. The TestFlight workflow does that itself.

## When nothing arrives

- Check the phone's own settings for OpenVend. Android lists sales and problems separately, and needs Google Play
  services.
- **Alerts** tells admins when Firebase refused a notification, and why.
- The server has to reach `oauth2.googleapis.com`, `firebase.googleapis.com` and `fcm.googleapis.com`.

## What Google and Apple see

The text of each notification, such as the item's title, price and marketplace, an id for the phone, and the time.
Your Firebase key is stored encrypted and only used to sign in to Google.
