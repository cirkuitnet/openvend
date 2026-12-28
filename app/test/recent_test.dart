import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/core/data.dart';

import 'fake_server.dart';

const phone = Size(390, 844);

String _id(int n) => '00000000-0000-4000-8000-${'$n'.padLeft(12, '0')}';
String _at(int n) => DateTime.utc(2026, 12).add(Duration(minutes: n)).toIso8601String();

Map<String, Object?> _job(int n) => {
  'id': _id(n),
  'type': 'made_up_$n',
  'executor': 'server',
  'marketplace': null,
  'accountId': null,
  'itemId': null,
  'listingId': null,
  'status': 'succeeded',
  'priority': 0,
  'attempts': 1,
  'maxAttempts': 5,
  'payload': <String, Object?>{},
  'result': null,
  'error': null,
  'runAfter': _at(n),
  'createdAt': _at(n),
  'startedAt': null,
  'finishedAt': null,
};

Map<String, Object?> _alert(int n) => {
  'id': _id(n),
  'kind': 'job_failed',
  'message': 'Number $n.',
  'accountId': null,
  'itemId': null,
  'listingId': null,
  'jobId': null,
  'createdAt': _at(n),
  'resolvedAt': null,
};

void main() {
  late FakeServer server;
  late int newest;
  late List<(int, int)> asked;
  setUp(() {
    server = FakeServer();
    newest = 200;
    asked = [];
    FlutterSecureStorage.setMockInitialValues({});
    for (final (path, make) in [('jobs', _job), ('alerts', _alert)]) {
      server.routes['GET /api/$path'] = (r) {
        final limit = int.parse('${r.queryParameters['limit'] ?? 200}');
        final offset = int.parse('${r.queryParameters['offset'] ?? 0}');
        if (r.queryParameters.containsKey('offset')) asked.add((offset, limit));
        return (200, [for (var n = newest - offset; n > 0 && n > newest - offset - limit; n--) make(n)]);
      };
    }
  });

  Future<void> toEnd(WidgetTester t, Finder last) => t.scrollUntilVisible(
    last,
    2000,
    maxScrolls: 60,
    scrollable: find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first,
  );

  testWidgets('activity goes on as far as you scroll, and stays complete when much comes in', (t) async {
    newest = 90;
    await t.pumpApp(server, size: phone, at: '/activity');
    expect(asked, [(0, 61)]);
    await toEnd(t, find.text('made up 1'));
    expect(asked, [(0, 61), (60, 61)]);
    newest = 400;
    await t.pump(const Duration(seconds: 6));
    await t.pump();
    final container = ProviderScope.containerOf(t.element(find.byType(CustomScrollView)));
    final rows = container.read(jobsProvider(null)).requireValue.rows;
    expect([for (final row in rows) row.type], [for (var n = 400; n > 310; n--) 'made_up_$n']);
    await t.pumpAndSettle();
  });

  testWidgets('stops asking at the end, however many there are', (t) async {
    newest = 60;
    await t.pumpApp(server, size: phone, at: '/alerts');
    await toEnd(t, find.text('Number 1.'));
    // One was marked done meanwhile.
    ProviderScope.containerOf(t.element(find.byType(CustomScrollView))).invalidate(alertListProvider);
    await t.pumpAndSettle();
    asked.clear();
    await t.pump(const Duration(seconds: 5));
    expect(asked, isEmpty);
    expect(find.byType(CircularProgressIndicator), findsNothing);
  });

  testWidgets('alerts go on as far as you scroll', (t) async {
    await t.pumpApp(server, size: phone, at: '/alerts');
    asked.clear();
    await toEnd(t, find.text('Number 1.'));
    expect(asked, [(60, 61), (120, 61), (180, 61)]);
  });

  testWidgets('says what went wrong at the end of the list, and tries again', (t) async {
    await t.pumpApp(server, size: phone, at: '/alerts');
    final works = server.routes['GET /api/alerts']!;
    server.on('GET /api/alerts', {'message': 'down'}, status: 502);
    await toEnd(t, find.text('Try again'));
    server.routes['GET /api/alerts'] = works;
    await t.tap(find.text('Try again'));
    await t.pump();
    await t.pump();
    await toEnd(t, find.text('Number 100.'));
    expect(find.text('Number 100.'), findsOneWidget);
  });
}
