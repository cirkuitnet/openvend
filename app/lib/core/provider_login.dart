import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';

import 'api.dart';

/// Where the browser sends people back to this app. Also in android/app/src/main/AndroidManifest.xml,
/// and in the server's routes/oidc.ts.
const _scheme = 'io.github.cirkuitnet.openvend';

/// Logging in through Google or another provider, if the server offers it.
final loginOptionProvider = FutureProvider.autoDispose<AuthStatusProvider?>(
  (ref) async => (await ref.watch(apiProvider).auth.getAuthStatus()).provider?.value,
);

/// Opens a page in a browser window on the phone, and returns the address that leads back here.
/// Null: they closed it. Replaced in tests.
final loginWindowProvider = Provider<Future<Uri?> Function(Uri url)>(
  (_) => (url) async {
    try {
      return Uri.parse(await FlutterWebAuth2.authenticate(url: '$url', callbackUrlScheme: _scheme));
    } on PlatformException catch (e) {
      if (e.code == 'CANCELED') return null;
      rethrow;
    }
  },
);

/// A secret that stays in this app, and the hash of it that goes through the browser. The code
/// that comes back is worth nothing without the secret.
({String verifier, String challenge}) newLoginSecret() {
  final random = Random.secure();
  String encode(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');
  final verifier = encode(List.generate(32, (_) => random.nextInt(256)));
  return (verifier: verifier, challenge: encode(sha256.convert(ascii.encode(verifier)).bytes));
}

/// The server reports why a login failed with one of these words.
String loginFailureText(String reason, String provider) => switch (reason) {
  'cancelled' => 'Sign-in was cancelled.',
  'expired' => 'That took too long. Try again.',
  'unreachable' => "OpenVend can't reach $provider right now. Try again in a few minutes.",
  'too_many' => 'Too many attempts. Try again in 15 minutes.',
  'unverified' => "$provider doesn't say that your email address is verified, so OpenVend can't rely on it.",
  'unknown_user' =>
    "Nobody here has that $provider account's email address. Whoever runs this server can add it under Users.",
  'other_account' =>
    'The user with that email address signs in with a different $provider account. '
        'Whoever runs this server can disconnect it under Users.',
  _ => "Signing in with $provider didn't work. The reason is in the server's log.",
};
