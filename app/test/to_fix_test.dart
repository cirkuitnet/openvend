import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'fake_server.dart';

String uuid(int n) => '00000000-0000-4000-8000-${'$n'.padLeft(12, '0')}';

void main() {
  late FakeServer server;
  late List<Map<String, Object?>> items;
  final facebook = uuid(9002);

  Map<String, Object?> fix(String kind, {List<String> on = const ['facebook'], Map<String, Object?> more = const {}}) =>
      {
        'kind': kind,
        'accounts': [
          for (final marketplace in on)
            {
              'accountId': marketplace == 'facebook' ? facebook : accountId,
              'marketplace': marketplace,
              'label': marketplace,
              'details': {'categoryId': 'Furniture'},
              'ownTitle': null,
            },
        ],
        'fields': <Object?>[],
        ...more,
      };
  Map<String, Object?> item(int id, String title, List<Map<String, Object?>> fixes) => {
    'id': uuid(id),
    'title': title,
    'currency': 'USD',
    'coverPhotoUrl': null,
    'fixes': fixes,
  };
  final condition = fix(
    'field',
    more: {
      'fields': [
        {
          'id': 'condition',
          'label': 'Condition',
          'options': [
            {'id': 'New', 'name': 'New'},
            {'id': 'Good', 'name': 'Used - Good'},
          ],
        },
      ],
    },
  );

  setUp(() {
    items = [
      item(1, 'Postcards', [
        fix('photo', on: ['ebay', 'facebook']),
      ]),
      item(2, 'Skillet', [
        fix('price', on: ['ebay']),
      ]),
      item(3, 'Lamp', [condition]),
      item(4, 'Train set', [fix('may_be_up')]),
      item(5, 'Mug', [
        fix('failed', more: {'message': 'Lost the page'}),
      ]),
    ];
    server = FakeServer()
      ..routes['GET /api/items/to-fix'] = ((_) => (200, {'total': items.length, 'failed': 1, 'items': items}))
      ..routes['GET /api/stats'] = (_) => (
        200,
        {
          'itemsByStatus': {'active': 9},
          'listingsNeedingReview': 0,
          'possibleDuplicates': 0,
          'pendingDelists': 0,
          'openAlerts': 0,
          'itemsToFix': items.length,
        },
      );
    for (var i = 1; i <= 5; i++) {
      server.routes['PATCH /api/items/${uuid(i)}'] = (_) {
        items.removeWhere((x) => x['id'] == uuid(i));
        return (200, itemJson());
      };
    }
  });

  Future<void> open(WidgetTester t, {Size size = const Size(1200, 1400)}) async {
    await t.pumpApp(server, size: size);
    await t.tap(find.text('To fix 5'));
    await t.pumpAndSettle();
  }

  testWidgets('the chip only shows when something needs fixing', (t) async {
    items = [];
    await t.pumpApp(server);
    expect(find.textContaining('To fix'), findsNothing);
  });

  testWidgets('says what is wrong, and a price or an answer settles it', (t) async {
    await open(t);
    expect(find.text('eBay, Facebook'), findsOneWidget);
    for (final reason in ['No photo', 'No price', 'No condition', 'May already be up', 'Lost the page']) {
      expect(find.text(reason), findsOneWidget);
    }
    await t.enterText(find.widgetWithText(TextField, 'Price'), '24.50');
    await t.testTextInput.receiveAction(TextInputAction.done);
    await t.pumpAndSettle();
    expect(server.sent('PATCH /api/items/${uuid(2)}'), {'priceCents': 2450});
    expect(find.text('Skillet'), findsNothing);
    expect(find.text('To fix 4'), findsOneWidget);

    await t.tap(find.text('Condition'));
    await t.pumpAndSettle();
    await t.tap(find.text('Used - Good').last);
    await t.pumpAndSettle();
    // The other answers stay, and so do an own price and title.
    expect(server.sent('PATCH /api/items/${uuid(3)}'), {
      'marketplaces': [
        {
          'accountId': facebook,
          'enabled': true,
          'details': {'categoryId': 'Furniture', 'conditionId': 'Good'},
        },
      ],
    });
    expect(find.text('Lamp'), findsNothing);
  });

  testWidgets('one button tries again what failed for no fault of the item', (t) async {
    server.on('POST /api/items/to-fix/retry', {'items': 1});
    await open(t);
    expect(find.text("1 item didn't go through."), findsOneWidget);
    await t.tap(find.text('Try again'));
    await t.pumpAndSettle();
    expect(find.text('1 item back in line.'), findsOneWidget);
  });

  testWidgets('what may be up is only settled by someone who looked', (t) async {
    server.on('POST /api/items/${uuid(4)}/settle', {
      'accountId': facebook,
      'marketplace': 'facebook',
      'label': 'facebook',
      'enabled': true,
      'state': 'waiting',
      'ownPriceCents': null,
      'ownTitle': null,
      'ownDescription': null,
      'priceCents': 2000,
      'missing': <Object?>[],
      'mayBeUp': false,
      'error': null,
      'canListNow': false,
      'posting': false,
      'waitsFor': 'turn',
      'waitsUntil': null,
      'details': <String, Object?>{},
    });
    await open(t);
    await t.tap(find.text('Check on Facebook'));
    await t.pumpAndSettle();
    expect(find.text('Is it up on Facebook?'), findsOneWidget);
    await t.tap(find.text('No, list it again'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/${uuid(4)}/settle'), {'accountId': facebook, 'isUp': false});
    expect(find.text('Back in line.'), findsOneWidget);
  });

  testWidgets('a title that is too long, and a missing description', (t) async {
    items = [
      item(1, 'A' * 85, [
        fix('title', on: ['ebay'], more: {'titleMax': 80}),
      ]),
      item(2, 'Skillet', [fix('description')]),
      for (var i = 3; i < 6; i++) item(i, 'Other $i', [fix('photo')]),
    ];
    await open(t);
    expect(find.text('Title is over 80 characters'), findsOneWidget);
    await t.tap(find.text('Shorten'));
    await t.pumpAndSettle();
    await t.tap(find.text('Save'));
    await t.pumpAndSettle();
    expect(find.text('5 too many'), findsOneWidget);
    await t.enterText(find.widgetWithText(TextFormField, 'Title'), 'Short');
    await t.tap(find.text('Save'));
    await t.pumpAndSettle();
    expect(server.sent('PATCH /api/items/${uuid(1)}'), {
      'marketplaces': [
        {'accountId': accountId, 'enabled': true, 'title': 'Short'},
      ],
    });
    await t.tap(find.text('Describe it'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextFormField, 'Description'), 'Heavy.');
    await t.tap(find.text('Save'));
    await t.pumpAndSettle();
    expect(server.sent('PATCH /api/items/${uuid(2)}'), {'description': 'Heavy.'});
  });

  testWidgets('fits a phone, where it comes right after "For sale"', (t) async {
    await open(t, size: const Size(390, 844));
    expect(find.text('Check'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
}
