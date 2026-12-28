import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'fake_server.dart';

/// A marketplace that doesn't exist, described the way the server describes one. The app has
/// never heard of it, so nothing here may need a change in lib/. The server's half is
/// server/test/marketplaces.test.ts.
final swapshop = marketJson('swapshop', {
  'name': 'Swapshop',
  'displayName': 'Swapshop Online',
  'jobTypes': ['import_listings', 'post_listing'],
  'titleMax': 20,
  'wholePrices': true,
  'minPriceCents': 500,
  'asks': 'Color and condition.',
  'canRenew': true,
});

void main() {
  late FakeServer server;
  setUp(() {
    server = FakeServer()
      ..on('GET /api/workers', <Object?>[])
      ..on('GET /api/marketplaces', [swapshop])
      ..on('GET /api/accounts', [
        accountJson({'marketplace': 'swapshop', 'label': "Robin's shop"}),
      ]);
  });

  testWidgets('a new marketplace shows up on the marketplaces page and in its settings', (t) async {
    await t.pumpApp(server, size: const Size(1200, 2000));
    await t.tap(find.text('Marketplaces'));
    await t.pumpAndSettle();
    expect(find.text('Swapshop Online'), findsOneWidget);
    expect(find.text('Connect'), findsOneWidget);
    await t.tap(find.text('Settings').first);
    await t.pumpAndSettle();
    expect(find.text('Swapshop settings'), findsOneWidget);
    expect(find.text('List items on Swapshop'), findsOneWidget);
  });

  testWidgets('old listings renew by themselves where that is possible, once switched on', (t) async {
    await t.pumpApp(server, size: const Size(1200, 2000));
    await t.tap(find.text('Marketplaces'));
    await t.pumpAndSettle();
    await t.tap(find.text('Settings').first);
    await t.pumpAndSettle();
    expect(find.text('Renew old listings'), findsNothing);

    final account = accountJson({
      'marketplace': 'swapshop',
      'renew': {'automatic': false, 'perDay': 50, 'waiting': 0},
    });
    server
      ..on('GET /api/accounts', [account])
      ..on('PATCH /api/accounts/$accountId', account);
    await t.pumpApp(server, size: const Size(1200, 2000));
    await t.tap(find.text('Marketplaces'));
    await t.pumpAndSettle();
    await t.tap(find.text('Settings').first);
    await t.pumpAndSettle();
    await t.tap(find.text('Renew old listings'));
    await t.pumpAndSettle();
    await t.tap(find.text('Up to 20 a day').last);
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, 'Save'));
    await t.pumpAndSettle();
    expect(
      (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'],
      allOf(containsPair('autoRenew', true), containsPair('renewsPerDay', 20)),
    );
  });

  testWidgets('one the server is not ready for says what it needs', (t) async {
    server.on('GET /api/marketplaces', [
      {...swapshop, 'serverSetup': 'Needs a key first.', 'serverSetupUrl': 'https://example.com/guide'},
    ]);
    await t.pumpApp(server, size: const Size(1200, 2000));
    await t.tap(find.text('Marketplaces'));
    await t.pumpAndSettle();
    expect(find.text('Needs a key first.'), findsOneWidget);
    expect(find.text('Setup guide'), findsOneWidget);
    expect(find.text('Connect'), findsNothing);
  });

  testWidgets('its name is on the items and in the filters', (t) async {
    server.on('GET /api/items', {
      'total': 1,
      'similar': false,
      'items': [
        {
          ...itemJson(),
          'coverPhotoUrl': null,
          'listings': [
            listingJson({'marketplace': 'swapshop'}),
          ],
        },
      ],
    });
    await t.pumpApp(server);
    expect(find.textContaining('Swapshop'), findsOneWidget);
    await t.tap(find.byTooltip('Filters'));
    await t.pumpAndSettle();
    await t.tap(find.text('Anywhere or nowhere'));
    await t.pumpAndSettle();
    expect(find.text('Swapshop'), findsOneWidget);
  });

  testWidgets('its prices, questions and what is missing are on the item form', (t) async {
    server
      ..on('POST /api/marketplaces/swapshop/prepare', {
        'details': <String, Object?>{},
        'missing': ['a condition', 'a color'],
        'fields': [
          {
            'id': 'condition',
            'label': 'Condition',
            'needs': 'a condition',
            'options': [
              {'id': '1', 'name': 'Fine'},
              {'id': '2', 'name': 'Worn'},
            ],
          },
          {'id': 'color', 'label': 'Color', 'needs': 'a color', 'options': <Object?>[]},
        ],
      })
      ..on('POST /api/items', itemJson())
      ..on('GET /api/items/$itemId', {
        ...itemJson(),
        'photos': <Object?>[],
        'listings': <Object?>[],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
      });
    await t.pumpApp(server, size: const Size(1200, 2400));
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextFormField, 'Title'), 'A hat with a very long name');
    await t.enterText(find.widgetWithText(TextFormField, 'Price'), '3.20');
    await t.pump();
    expect(find.text(r'$5'), findsOneWidget);
    expect(find.text('The title is too long here: 27 of 20 characters'), findsOneWidget);
    await t.enterText(find.widgetWithText(TextFormField, 'Title'), 'Hat');

    await t.tap(find.text('Swapshop details'));
    await t.pumpAndSettle();
    await t.tap(find.text('Condition on Swapshop'));
    await t.pumpAndSettle();
    await t.tap(find.text('Worn').last);
    await t.pumpAndSettle();
    await t.tap(find.text('Done'));
    await t.pumpAndSettle();
    expect(find.text('Swapshop still needs a color'), findsOneWidget);

    await t.tap(find.text('Swapshop details'));
    await t.pumpAndSettle();
    await t.tap(find.text('Condition on Swapshop'));
    await t.pumpAndSettle();
    await t.tap(find.text('Worn').last);
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextFormField, 'Color on Swapshop'), 'Red');
    await t.tap(find.text('Done'));
    await t.pumpAndSettle();
    expect(find.textContaining('still needs'), findsNothing);

    await t.tap(find.widgetWithText(FilledButton, 'Add item'));
    await t.pumpAndSettle();
    expect((server.sent('POST /api/items')! as Map)['marketplaces'], [
      {
        'accountId': accountId,
        'enabled': true,
        'priceCents': null,
        'details': {
          'conditionId': '2',
          'aspects': {
            'color': ['Red'],
          },
        },
      },
    ]);
  });
}
