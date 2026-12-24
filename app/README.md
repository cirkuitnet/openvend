# OpenVend app

The Flutter app. The server serves its web build at `/`. The iPhone and Android apps will
come from the same code. The web and Android apps work; iOS isn't set up yet.

## Develop

Needs Flutter 3.50.4 and a server on port 8080 (see [server/README.md](../server/README.md)).

```sh
flutter pub get
flutter run -d chrome     # http://localhost:8081, passes /api to the server (web_dev_config.yaml)
flutter analyze && flutter test
```

`flutter run` doesn't pass WebSockets on, so signing in to Facebook needs the build below.

To try it the way it ships, build it and point the server at the result:

```sh
flutter build web --no-web-resources-cdn
WEB_DIR=../app/build/web  # in the server's environment
```

## Android

Needs the Android SDK and JDK 17 or later besides Flutter.

```sh
flutter build apk --release --build-number 2   # build/app/outputs/flutter-apk/app-release.apk
```

Give every build you hand out a higher build number. Android only installs an update that is
signed with the same key as the app it replaces, so releases need one lasting key. Describe it in
`android/key.properties` (ignored by git, like the key itself):

```properties
storeFile=/path/to/openvend.jks
storePassword=...
keyAlias=openvend
keyPassword=...
```

Without that file the build uses the machine's debug key.

On first start the app asks for the server's address. It keeps the address and the session token
in encrypted storage. An address without `http://` or `https://` means HTTP on a home network
(like `192.168.1.20:2290`) and HTTPS anywhere else.

## Layout

```
lib/
  api/         generated from openapi.json, don't edit
  core/        API access, server connection, session, providers (data.dart), formatting
  widgets/     shared pieces: price tag, status dot, forms, dialogs
  auth/        server address (phone app), first-run setup, login
  items/  review/  alerts/
  admin/       marketplaces, activity, workers, users, your account
  router.dart  shell.dart  theme.dart
```

After a server API change, from the repository root:

```sh
npm run openapi -w @openvend/server && (cd app && dart run swagger_parser && dart format lib/api)
```

Font: [Archivo](https://github.com/Omnibus-Type/Archivo), SIL Open Font License
(`fonts/OFL.txt`). It and the renderer ship with the app; nothing loads from a CDN. The
exception is text in scripts Archivo and Roboto lack (emoji, Chinese, ...): the browser
fetches a fallback font from fonts.gstatic.com for those.
