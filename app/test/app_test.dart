import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'fake_server.dart';

Future<void> enter(WidgetTester t, String label, String text) =>
    t.enterText(find.widgetWithText(TextFormField, label), text);

void main() {
  late FakeServer server;
  setUp(() => server = FakeServer());

  testWidgets('a new server asks for the setup code and creates the admin', (t) async {
    server
      ..on('GET /api/auth/status', {'setupRequired': true})
      ..on('POST /api/auth/setup', {'error': 'http', 'message': "That setup code doesn't match."}, status: 403);
    await t.pumpApp(server);
    expect(find.text('Set up your server'), findsOneWidget);

    await enter(t, 'Setup code', 'abcd-efgh');
    await enter(t, 'Your name', 'Sam');
    await enter(t, 'Email', 'sam@example.com');
    await enter(t, 'Password', 'short');
    await t.tap(find.text('Create account'));
    await t.pumpAndSettle();
    expect(find.text('Use at least 10 characters'), findsOneWidget);

    await enter(t, 'Password', 'correct horse battery');
    await t.tap(find.text('Create account'));
    await t.pumpAndSettle();
    expect(find.text("That setup code doesn't match."), findsOneWidget);

    server.on('POST /api/auth/setup', {'token': 'ovs_x', 'user': sam});
    await t.tap(find.text('Create account'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/auth/setup'), {
      'setupCode': 'abcd-efgh',
      'name': 'Sam',
      'email': 'sam@example.com',
      'password': 'correct horse battery',
    });
    expect(find.text('Wool blanket'), findsOneWidget);
  });

  testWidgets('an expired session goes back to login, and logging in returns to the app', (t) async {
    server.on('GET /api/auth/me', {'error': 'http', 'message': 'Not logged in'}, status: 401);
    await t.pumpApp(server);
    server.on('POST /api/auth/login', {'token': 'ovs_x', 'user': robin});
    await enter(t, 'Email', 'robin@example.com');
    await enter(t, 'Password', 'pw');
    await t.tap(find.widgetWithText(FilledButton, 'Log in'));
    await t.pumpAndSettle();
    expect(find.text('Wool blanket'), findsOneWidget);
    expect(find.text(r'$65.50'), findsOneWidget);
  });

  testWidgets('adding an item sends what was typed', (t) async {
    await t.pumpApp(server);
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    await enter(t, 'Title', 'Boots');
    await enter(t, 'Price', '24.5');
    server
      ..on('POST /api/items', itemJson({'title': 'Boots'}))
      ..on('GET /api/items/$itemId', {
        ...itemJson({'title': 'Boots'}),
        'photos': <Object?>[],
        'listings': <Object?>[],
        'sales': <Object?>[],
      });
    await t.tap(find.widgetWithText(FilledButton, 'Add item'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items'), containsPair('priceCents', 2450));
    expect(server.sent('POST /api/items'), containsPair('status', 'active'));
    expect(find.text('Boots'), findsWidgets);
    expect(find.text('Mark sold'), findsOneWidget);
  });

  testWidgets('marking an item sold says how many listings come down', (t) async {
    server
      ..on('GET /api/items/$itemId', {
        ...itemJson(),
        'photos': <Object?>[],
        'listings': [listingJson()],
        'sales': <Object?>[],
      })
      ..on('POST /api/items/$itemId/sold', {'itemSoldOut': true, 'delistJobs': 1});
    await t.pumpApp(server);
    await t.tap(find.text('Wool blanket'));
    await t.pumpAndSettle();
    expect(find.text('Live'), findsOneWidget);
    await t.tap(find.text('Mark sold'));
    await t.pumpAndSettle();
    await t.tap(find.text('Mark sold').last);
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/$itemId/sold'), {'quantity': 1, 'priceCents': 6550, 'listingId': null});
    expect(find.text('Marked sold. Taking down 1 other listing.'), findsOneWidget);
  });

  testWidgets('review links a listing to the item someone picks', (t) async {
    server
      ..on('GET /api/listings/review', [
        {
          ...listingJson({'itemId': null, 'linkState': 'review'}),
          'candidates': [
            {
              'score': 0.9,
              'reasons': ['title'],
              'item': itemJson(),
              'coverPhotoUrl': null,
            },
          ],
        },
      ])
      ..on('POST /api/listings/$listingId/link', listingJson());
    await t.pumpApp(server);
    await t.tap(find.text('Review'));
    await t.pumpAndSettle();
    expect(find.text('Pendleton wool blanket'), findsOneWidget);
    server.on('GET /api/listings/review', <Object?>[]);
    await t.tap(find.text('Same item: link'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/listings/$listingId/link'), {'itemId': itemId});
    expect(find.text('All sorted'), findsOneWidget);
  });

  testWidgets('a worker token is shown once, for the chosen kind of worker', (t) async {
    server.on('GET /api/workers', <Object?>[]);
    await t.pumpApp(server);
    await t.tap(find.text('Workers'));
    await t.pumpAndSettle();
    await t.tap(find.text('Add worker'));
    await t.pumpAndSettle();
    await enter(t, 'Name', 'laptop');
    await t.tap(find.text('Browser extension'));
    await t.pumpAndSettle();
    server.on('POST /api/workers', {
      'token': 'ovw_secret',
      'worker': {
        'id': accountId,
        'name': 'laptop',
        'kind': 'extension',
        'accountIds': null,
        'capabilities': <Object?>[],
        'lastSeenAt': null,
        'createdAt': '2026-12-20T12:00:00.000Z',
        'revokedAt': null,
      },
    });
    await t.tap(find.text('Create token'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/workers'), containsPair('kind', 'extension'));
    expect(find.text('ovw_secret'), findsOneWidget);
  });

  testWidgets('a phone gets the bottom bar, and only admins see users and workers', (t) async {
    server.on('GET /api/auth/me', robin);
    await t.pumpApp(server, size: const Size(390, 844));
    await t.tap(find.text('More'));
    await t.pumpAndSettle();
    expect(find.text('Marketplaces'), findsOneWidget);
    expect(find.text('Users'), findsNothing);
    expect(find.text('Workers'), findsNothing);
  });
}
