import 'dart:async';

import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/core/api.dart';
import 'package:openvend/core/push_phone.dart';
import 'package:openvend/notifications/notifications_page.dart';

import 'fake_server.dart';

const _options = {'apiKey': 'k', 'appId': '1:2:android:3', 'messagingSenderId': '2', 'projectId': 'my-shop'};

class FakePhone implements PhoneMessaging {
  bool isAllowed = true;
  int asked = 0;
  int opened = 0;
  String id = 'phone-1';
  PushNote? start_;
  final tappedNotes = StreamController<PushNote>.broadcast();
  final receivedNotes = StreamController<PushNote>.broadcast();

  @override
  PhonePlatform get platform => PhonePlatform.android;
  @override
  Future<void> start(FirebaseAppOptions options) async {}
  @override
  Future<bool> allowed() async => isAllowed;
  @override
  Future<bool> ask() async {
    asked++;
    return isAllowed;
  }

  @override
  Future<void> openSettings() async => opened++;
  @override
  Future<String> register() async => id;
  final newIds = StreamController<String>.broadcast();
  @override
  Stream<String> get renewed => newIds.stream;
  @override
  Future<PushNote?> startedBy() async => start_;
  @override
  Stream<PushNote> get tapped => tappedNotes.stream;
  @override
  Stream<PushNote> get received => receivedNotes.stream;
}

void main() {
  late FakeServer server;
  late FakePhone phone;

  setUp(() {
    FlutterSecureStorage.setMockInitialValues({});
    server = FakeServer()
      ..on('GET /api/push', {'options': _options})
      ..on('PUT /api/push/device', {'ok': true})
      ..on('DELETE /api/push/device', {'ok': true})
      ..on('POST /api/push/test', {'ok': true})
      ..on('GET /api/push/settings', {'projectId': 'my-shop', 'phones': <Object?>[]});
    phone = FakePhone();
  });

  void on({bool sales = true, bool problems = true}) => server.on('GET /api/push', {
    'options': _options,
    'device': {'fid': 'phone-1', 'sales': sales, 'problems': problems},
  });

  Future<void> open(WidgetTester t, {String at = '/notifications', List<Override> more = const []}) => t.pumpApp(
    server,
    size: const Size(400, 900),
    at: at,
    overrides: [phoneMessagingProvider.overrideWithValue(phone), ...more],
  );

  int calls(String route) => server.calls.where((c) => '${c.method} ${c.path}' == route).length;
  Finder toggle(String title) => find.widgetWithText(SwitchListTile, title);
  bool isOn(WidgetTester t, String title) => t.widget<SwitchListTile>(toggle(title)).value;

  testWidgets('switching one on asks the phone, then tells the server', (t) async {
    await open(t);
    await t.tap(find.descendant(of: toggle('When something sells'), matching: find.byType(Switch)));
    await t.pumpAndSettle();
    expect(phone.asked, 1);
    expect(server.sent('PUT /api/push/device'), {
      'fid': 'phone-1',
      'platform': 'android',
      'sales': true,
      'problems': false,
    });
    expect(isOn(t, 'When something sells'), isTrue);
    await t.tap(find.text('Send a test'));
    await t.pumpAndSettle();
    expect(calls('POST /api/push/test'), 1);
  });

  testWidgets('switching the last one off removes the phone', (t) async {
    on(problems: false);
    await open(t);
    await t.tap(find.descendant(of: toggle('When something sells'), matching: find.byType(Switch)));
    await t.pumpAndSettle();
    expect(calls('DELETE /api/push/device'), 1);
    expect(find.text('Send a test'), findsNothing);
  });

  testWidgets('a phone that says no leads to its settings, and coming back turns it right', (t) async {
    phone.isAllowed = false;
    await open(t);
    await t.tap(find.descendant(of: toggle('When something sells'), matching: find.byType(Switch)));
    await t.pumpAndSettle();
    expect(calls('PUT /api/push/device'), 0);
    expect(isOn(t, 'When something sells'), isFalse);
    await t.tap(find.text('Open settings'));
    expect(phone.opened, 1);
    phone.isAllowed = true;
    t.binding
      ..handleAppLifecycleStateChanged(AppLifecycleState.inactive)
      ..handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await t.pumpAndSettle();
    expect(find.text('Open settings'), findsNothing);
    // Without another tap.
    expect(isOn(t, 'When something sells'), isTrue);
    expect(calls('PUT /api/push/device'), 1);
    // Blocked again later.
    phone.isAllowed = false;
    t.binding
      ..handleAppLifecycleStateChanged(AppLifecycleState.inactive)
      ..handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await t.pumpAndSettle();
    expect(find.text('Open settings'), findsOneWidget);
  });

  testWidgets('a new id reaches the server by itself', (t) async {
    on(problems: false);
    phone.id = 'phone-2';
    await open(t, at: '/home');
    expect(server.sent('PUT /api/push/device'), {
      'fid': 'phone-2',
      'platform': 'android',
      'sales': true,
      'problems': false,
    });
    phone.newIds.add('phone-3');
    await t.pumpAndSettle();
    expect(server.sent('PUT /api/push/device'), containsPair('fid', 'phone-3'));
  });

  testWidgets('a phone Firebase forgot signs up again', (t) async {
    server.on('GET /api/push', {
      'options': _options,
      'device': {'sales': true, 'problems': false},
    });
    await open(t, at: '/home');
    expect(server.sent('PUT /api/push/device'), containsPair('fid', 'phone-1'));
  });

  testWidgets('a tap opens what it is about, but never another site', (t) async {
    on();
    await open(t, at: '/home');
    phone.tappedNotes.add((title: 'Sign in', body: '', path: '/marketplaces'));
    await t.pumpAndSettle();
    expect(find.text('eBay: robin_thrifts'), findsWidgets);
    phone.tappedNotes.add((title: 'x', body: '', path: '//evil.example.com'));
    await t.pumpAndSettle();
    expect(find.text('eBay: robin_thrifts'), findsNothing);
  });

  testWidgets('the tap that started the app opens its page', (t) async {
    on();
    phone.start_ = (title: 'Sign in', body: '', path: '/marketplaces');
    await open(t, at: '/home');
    expect(find.text('eBay: robin_thrifts'), findsWidgets);
  });

  testWidgets('one that comes in while the app is open shows at the bottom', (t) async {
    on();
    await open(t, at: '/home');
    phone.receivedNotes.add((title: r'Sold on eBay for $65', body: 'Wool blanket\nMore', path: '/marketplaces'));
    await t.pumpAndSettle();
    expect(find.text('Sold on eBay for \$65\nWool blanket'), findsOneWidget);
    await t.tap(find.text('View'));
    await t.pumpAndSettle();
    expect(find.text('eBay: robin_thrifts'), findsWidgets);
  });

  group('the offer on Home', () {
    const title = 'Know right away when something sells';

    testWidgets('turns both on', (t) async {
      await open(t, at: '/home');
      await t.tap(find.text('Turn on'));
      await t.pumpAndSettle();
      expect(server.sent('PUT /api/push/device'), containsPair('problems', true));
      expect(find.text(title), findsNothing);
    });

    testWidgets('goes away for good', (t) async {
      await open(t, at: '/home');
      await t.tap(find.text('Not now'));
      await t.pumpAndSettle();
      expect(find.text(title), findsNothing);
    });

    testWidgets('waits until Firebase is connected', (t) async {
      server.on('GET /api/push', <String, Object?>{});
      await open(t, at: '/home');
      expect(find.text(title), findsNothing);
    });
  });

  testWidgets('an admin connects Firebase with the key file', (t) async {
    server
      ..on('GET /api/push', <String, Object?>{})
      ..on('GET /api/push/settings', {'projectId': null, 'phones': <Object?>[]})
      ..on('PUT /api/push/settings', {'projectId': 'my-shop', 'phones': <Object?>[]});
    await open(t, more: [pickKeyFileProvider.overrideWithValue(() async => (name: 'key.json', text: '{"a":1}'))]);
    await t.tap(find.text('Connect'));
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, 'Connect').last);
    await t.pumpAndSettle();
    expect(find.text('Choose the key file'), findsOneWidget);
    await t.tap(find.text('Choose file'));
    await t.pumpAndSettle();
    server.on('GET /api/push', {'options': _options});
    server.on('GET /api/push/settings', {
      'projectId': 'my-shop',
      'phones': [
        {'platform': 'ios', 'userName': 'Robin'},
      ],
    });
    await t.tap(find.widgetWithText(FilledButton, 'Connect').last);
    await t.pumpAndSettle();
    expect(server.sent('PUT /api/push/settings'), {'key': '{"a":1}'});
    expect(find.text('my-shop'), findsOneWidget);
    expect(find.text('Robin'), findsOneWidget);
    expect(find.text('iPhone'), findsOneWidget);
    expect(toggle('When something sells'), findsOneWidget);
  });

  testWidgets('people who are no admin get no page while they are off', (t) async {
    server
      ..on('GET /api/auth/me', robin)
      ..on('GET /api/push', <String, Object?>{});
    await open(t, at: '/more');
    expect(find.text('Activity'), findsOneWidget);
    expect(find.text('Notifications'), findsNothing);
    expect(calls('GET /api/push/settings'), 0);
  });
}
