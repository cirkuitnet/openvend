import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb, TargetPlatform;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import 'api.dart';
import 'errors.dart';

/// A notification: what it says, and the page that it is about.
typedef PushNote = ({String title, String body, String path});

/// The phone's side of notifications. Null in the browser, which gets none.
final phoneMessagingProvider = Provider<PhoneMessaging?>(
  (_) => switch (defaultTargetPlatform) {
    TargetPlatform.android when !kIsWeb => FirebasePhone(PhonePlatform.android),
    TargetPlatform.iOS when !kIsWeb => FirebasePhone(PhonePlatform.ios),
    _ => null,
  },
);

/// Replaced in tests.
abstract interface class PhoneMessaging {
  PhonePlatform get platform;

  /// Get ready for the project of this server. Nothing contacts Google before this.
  Future<void> start(FirebaseAppOptions options);

  /// Does the phone let the app show notifications?
  Future<bool> allowed();

  /// Asks, unless someone said no before.
  Future<bool> ask();
  Future<void> openSettings();

  /// The id to send to. It rarely changes, but it can.
  Future<String> register();

  /// A new id, whenever Firebase hands one out.
  Stream<String> get renewed;

  /// The notification whose tap started the app.
  Future<PushNote?> startedBy();

  /// Tapped while the app was open or in the background.
  Stream<PushNote> get tapped;

  /// Came in while the app was on the screen, where the phone doesn't show it.
  Stream<PushNote> get received;
}

class FirebasePhone implements PhoneMessaging {
  FirebasePhone(this.platform);

  @override
  final PhonePlatform platform;

  static const _settings = MethodChannel('openvend/notifications');
  static const _patience = Duration(seconds: 20);

  FirebaseMessaging get _messaging => FirebaseMessaging.instance;

  @override
  Future<void> start(FirebaseAppOptions options) async {
    if (Firebase.apps.isEmpty) {
      await Firebase.initializeApp(
        options: FirebaseOptions(
          apiKey: options.apiKey,
          appId: options.appId,
          messagingSenderId: options.messagingSenderId,
          projectId: options.projectId,
        ),
      );
    } else if (Firebase.app().options.appId != options.appId) {
      // It keeps to the first project until the app starts anew.
      throw const UserError('Close OpenVend completely and open it again. Then turn notifications on.');
    }
  }

  @override
  Future<bool> allowed() async => _isAllowed(await _messaging.getNotificationSettings());

  @override
  Future<bool> ask() async => _isAllowed(await _messaging.requestPermission());

  bool _isAllowed(NotificationSettings settings) =>
      settings.authorizationStatus == AuthorizationStatus.authorized ||
      settings.authorizationStatus == AuthorizationStatus.provisional;

  @override
  Future<void> openSettings() => platform == PhonePlatform.ios
      ? launchUrl(Uri.parse('app-settings:'))
      : _settings.invokeMethod<void>('openSettings');

  @override
  Future<String> register() async {
    try {
      if (platform == PhonePlatform.ios) await _appleReady();
      final id = _messaging.onRegistered.first;
      await _messaging.register();
      return await id.timeout(_patience);
    } on FirebaseException catch (e) {
      throw UserError(
        platform == PhonePlatform.android
            ? "Couldn't sign up for notifications. They need Google Play services and the internet. (${e.code})"
            : "Couldn't sign up for notifications. Check that the phone is online. (${e.code})",
      );
    } on TimeoutException {
      throw const UserError("Couldn't sign up for notifications. Check that the phone is online.");
    }
  }

  @override
  Stream<String> get renewed => _messaging.onRegistered;

  /// Firebase refuses to register until Apple has answered.
  Future<void> _appleReady() async {
    final deadline = DateTime.now().add(_patience);
    while (await _messaging.getAPNSToken() == null) {
      if (DateTime.now().isAfter(deadline)) throw TimeoutException(null);
      await Future<void>.delayed(const Duration(milliseconds: 500));
    }
  }

  @override
  Future<PushNote?> startedBy() async {
    final message = await _messaging.getInitialMessage();
    return message == null ? null : _note(message);
  }

  @override
  Stream<PushNote> get tapped => FirebaseMessaging.onMessageOpenedApp.map(_note);

  @override
  Stream<PushNote> get received => FirebaseMessaging.onMessage.map(_note);

  PushNote _note(RemoteMessage m) => (
    title: m.notification?.title ?? '',
    body: m.notification?.body ?? '',
    path: m.data['path'] as String? ?? '/home',
  );
}
