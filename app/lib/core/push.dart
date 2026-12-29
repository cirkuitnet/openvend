import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../router.dart';
import 'api.dart';
import 'data.dart';
import 'push_phone.dart';
import 'session.dart';

/// Notifications on this phone.
typedef PushStatus = ({
  /// The server's Firebase project. Null: an admin has to connect one first.
  FirebaseAppOptions? options,
  bool sales,
  bool problems,

  /// The phone's settings don't allow them.
  bool blocked,
});

extension PushStatusX on PushStatus {
  bool get on => sales || problems;
}

/// Null: there are none to be had here. In the browser, before the login, or on an older server.
final pushProvider = AsyncNotifierProvider<PushNotifier, PushStatus?>(PushNotifier.new);

class PushNotifier extends AsyncNotifier<PushStatus?> {
  String? _id;
  bool _listening = false;

  /// What someone switched on while the phone didn't allow it. Done as soon as it does.
  ({bool sales, bool problems})? _wanted;
  final List<StreamSubscription<Object?>> _streams = [];

  PhoneMessaging? get _phone => ref.read(phoneMessagingProvider);
  PushClient get _api => ref.read(apiProvider).push;

  @override
  Future<PushStatus?> build() async {
    ref.onDispose(_stopListening);
    final user = ref.watch(currentUserProvider.select((u) => u?.id));
    final phone = _phone;
    if (user == null || phone == null) return null;
    final PushState state;
    try {
      state = await _api.getPush(platform: phone.platform);
    } on DioException catch (e) {
      if (e.response?.statusCode == 404) return null;
      rethrow;
    }
    final device = state.device;
    final options = state.options;
    if (device == null || options == null) return (options: options, sales: false, problems: false, blocked: false);
    _id = device.fid;
    var blocked = false;
    try {
      await phone.start(options);
      await _listen(phone);
      blocked = !await phone.allowed();
      if (!blocked) unawaited(_refresh(phone, device));
    } catch (e) {
      // The switches still say what the server will send.
      debugPrint('Notifications: $e');
    }
    return (options: options, sales: device.sales, problems: device.problems, blocked: blocked);
  }

  /// The phone's id may be another one since the last time, for example after a restore.
  Future<void> _refresh(PhoneMessaging phone, PushDevice device) async {
    try {
      await _renew(phone, await phone.register());
    } catch (e) {
      debugPrint('Notifications: $e');
    }
  }

  Future<void> _renew(PhoneMessaging phone, String id) async {
    final now = ref.mounted ? await future : null;
    if (now == null || !now.on || id == _id) return;
    await _send(phone, id, sales: now.sales, problems: now.problems);
  }

  Future<void> _send(PhoneMessaging phone, String id, {required bool sales, required bool problems}) async {
    await _api.setPushDevice(
      body: SetPushDeviceRequest(fid: id, platform: phone.platform, sales: sales, problems: problems),
    );
    _id = id;
  }

  /// Switch what this phone hears about. False: the phone doesn't allow notifications.
  Future<bool> set({bool? sales, bool? problems}) async {
    final before = state.requireValue!;
    final phone = _phone!;
    final next = (
      options: before.options,
      sales: sales ?? before.sales,
      problems: problems ?? before.problems,
      blocked: false,
    );
    if (!next.on) {
      await _api.removePushDevice();
      state = AsyncData(next);
      return true;
    }
    await phone.start(next.options!);
    if (!await phone.ask()) {
      _wanted = (sales: next.sales, problems: next.problems);
      state = AsyncData((options: before.options, sales: before.sales, problems: before.problems, blocked: true));
      return false;
    }
    final id = before.on ? _id : null;
    _wanted = null;
    await _send(phone, id ?? await phone.register(), sales: next.sales, problems: next.problems);
    await _listen(phone);
    state = AsyncData(next);
    return true;
  }

  Future<void> sendTest() => _api.testPush();

  /// Back in the app, maybe from the phone's settings: are they still allowed, or now?
  Future<void> checkAllowed() async {
    final now = state.value;
    if (now == null || !(now.on || now.blocked)) return;
    final allowed = await _phone!.allowed();
    if (allowed != now.blocked) return;
    final wanted = _wanted;
    if (allowed && wanted != null) {
      await set(sales: wanted.sales, problems: wanted.problems);
    } else {
      state = AsyncData((options: now.options, sales: now.sales, problems: now.problems, blocked: !allowed));
    }
  }

  Future<void> openSettings() => _phone!.openSettings();

  Future<void> _listen(PhoneMessaging phone) async {
    if (_listening) return;
    _listening = true;
    _streams
      ..add(phone.tapped.listen(_open))
      ..add(phone.renewed.listen((id) => _renew(phone, id).ignore()))
      ..add(
        phone.received.listen((note) {
          ref.invalidate(statsProvider);
          ref.read(receivedNoteProvider.notifier).show(note);
        }),
      );
    if (await phone.startedBy() case final note?) _open(note);
  }

  void _stopListening() {
    for (final s in _streams) {
      unawaited(s.cancel());
    }
    _streams.clear();
    _listening = false;
  }

  void _open(PushNote note) {
    ref.invalidate(statsProvider);
    openNote(ref.read(routerProvider).go, note);
  }
}

/// Only pages of the app itself.
void openNote(void Function(String path) go, PushNote note) =>
    go(note.path.startsWith('/') && !note.path.startsWith('//') ? note.path : '/home');

/// The last one that came in while the app was open. The shell shows it.
class ReceivedNote extends Notifier<PushNote?> {
  @override
  PushNote? build() => null;
  void show(PushNote note) => state = note;
  @override
  bool updateShouldNotify(PushNote? previous, PushNote? next) => true;
}

final receivedNoteProvider = NotifierProvider<ReceivedNote, PushNote?>(ReceivedNote.new);

/// For admins: the server's Firebase project, and the phones that get notifications.
final pushSettingsProvider = FutureProvider.autoDispose<PushSettings>(
  (ref) => ref.watch(apiProvider).push.getPushSettings(),
);

const _storage = FlutterSecureStorage();
const _answered = 'notificationsOffered';

/// Did someone already say yes or no to the offer on Home?
class PushOffer extends AsyncNotifier<bool> {
  @override
  Future<bool> build() async {
    try {
      return await _storage.read(key: _answered) != null;
    } catch (_) {
      return true;
    }
  }

  Future<void> answered() async {
    state = const AsyncData(true);
    await _storage.write(key: _answered, value: 'yes');
  }
}

final pushOfferProvider = AsyncNotifierProvider<PushOffer, bool>(PushOffer.new);
