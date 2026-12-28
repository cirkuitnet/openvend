import 'dart:ui' show Size;

import 'package:flutter/services.dart' show appBuildName, appBuildNumber;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_server.dart';

const phone = Size(390, 844);

const _alert = '00000000-0000-4000-8000-000000000001';
const _job = '00000000-0000-4000-8000-000000000002';

void main() {
  late FakeServer server;
  setUp(() {
    FlutterSecureStorage.setMockInitialValues({});
    server = FakeServer();
  });

  Map<String, Object?> alert(String kind) => {
    'id': _alert,
    'kind': kind,
    'message': 'It is still up.',
    'accountId': null,
    'itemId': null,
    'listingId': null,
    'jobId': _job,
    'createdAt': '2026-12-28T14:46:08.000Z',
    'resolvedAt': null,
  };

  testWidgets('a take-down that failed can be tried again from its alert', (t) async {
    server
      ..on('GET /api/alerts', [alert('delist_failed')])
      ..on('POST /api/jobs/$_job/retry', {
        'id': _job,
        'type': 'delist',
        'executor': 'worker',
        'marketplace': 'facebook',
        'accountId': null,
        'itemId': null,
        'listingId': null,
        'status': 'queued',
        'priority': 5,
        'attempts': 0,
        'maxAttempts': 3,
        'payload': <String, Object?>{},
        'result': null,
        'error': null,
        'runAfter': '2026-12-28T14:46:08.000Z',
        'createdAt': '2026-12-28T14:46:08.000Z',
        'startedAt': null,
        'finishedAt': null,
      });
    await t.pumpApp(server, size: phone, at: '/alerts');
    server.on('GET /api/alerts', <Object?>[]);
    await t.tap(find.text('Try again'));
    await t.pumpAndSettle();
    expect(server.calls.where((c) => c.path.endsWith('/retry')), hasLength(1));
    expect(find.text('It is still up.'), findsNothing);
    expect(find.textContaining('Trying again'), findsOneWidget);
    // The server's log says which app asked.
    expect(server.calls.last.headers['User-Agent'], 'OpenVend/$appBuildName+$appBuildNumber (android)');
  });

  testWidgets('other alerts have nothing to try again', (t) async {
    server.on('GET /api/alerts', [alert('job_failed')]);
    await t.pumpApp(server, size: phone, at: '/alerts');
    expect(find.text('It is still up.'), findsOneWidget);
    expect(find.text('Try again'), findsNothing);
  });
}
