# OpenVend app

One Flutter app for web, Android and iPhone. The server serves the web build at `/`.

## Develop

Needs Flutter 3.50.4 and a server on port 8080 (see [server/README.md](../server/README.md#develop)).

```sh
flutter pub get
flutter run -d chrome     # http://localhost:8081, passes /api to the server
flutter analyze && flutter test
```

`flutter run` doesn't pass WebSockets on. To sign in to Facebook or Mercari, let the server serve a build:

```sh
flutter build web --no-web-resources-cdn
WEB_DIR=../app/build/web  # in the server's environment
```

On first start the phone apps ask for the server's address. Without `http://` or `https://`, an address on a home
network (`192.168.1.20:2290`) means HTTP and any other HTTPS. The address and the session are kept in encrypted
storage.

## Android

Needs the Android SDK and JDK 17 or later.

```sh
flutter build apk --release --build-number 2   # build/app/outputs/flutter-apk/app-release.apk
```

Raise the build number for every build you hand out. Android only installs an update signed with the same key, so
create one, keep it, and describe it in `android/key.properties` (ignored by git):

```properties
storeFile=/path/to/openvend.jks
storePassword=...
keyAlias=openvend
keyPassword=...
```

Without that file the build uses the machine's debug key.

## iPhone

Needs a Mac with Xcode 26 or later. `flutter run` starts it in the simulator. To sign on your own Mac, put the
build settings in `ios/Flutter/Signing.xcconfig` (ignored by git).

Without a Mac, the `testflight` workflow builds, signs and uploads the app to TestFlight. Start it by hand under
**Actions**. It reads these secrets from the `testflight` environment, which should allow only the `main` branch:

| Secret | What |
| --- | --- |
| `IOS_CERTIFICATE` | Apple Distribution certificate with its private key: a `.p12` file in base64 |
| `IOS_CERTIFICATE_PASSWORD` | The password of that file |
| `IOS_PROFILE` | App Store provisioning profile: a `.mobileprovision` file in base64 |
| `APP_STORE_CONNECT_KEY` | App Store Connect API key (App Manager): the text of the `.p8` file |
| `APP_STORE_CONNECT_KEY_ID` | Its key ID |
| `APP_STORE_CONNECT_ISSUER_ID` | The issuer ID above the list of keys |

The certificate and the profile last a year. Notifications need a profile that allows them, see
[docs/notifications.md](../docs/notifications.md#iphones).

## Layout

```
lib/
  api/           generated from openapi.json, don't edit
  core/          API access, connection, session, providers, formatting
  widgets/       shared pieces
  auth/          server address, first-run setup, login
  home/  items/  review/  to_fix/  alerts/  notifications/
  bulk/          actions on many items
  marketplaces/  forms drawn from what each marketplace asks, and what only one of them needs
  admin/         marketplaces, activity, workers, users, AI, account
  main.dart  router.dart  shell.dart  theme.dart
```

After a server API change, from the repository root:

```sh
npm run openapi -w @openvend/server && (cd app && dart run swagger_parser && dart format lib/api)
```

The font, [Archivo](https://github.com/Omnibus-Type/Archivo) (SIL Open Font License, `fonts/OFL.txt`), and the
renderer ship with the app. Only for scripts they lack, such as emoji and Chinese, does the browser fetch a font from
fonts.gstatic.com.
