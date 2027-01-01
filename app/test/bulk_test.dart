import 'package:flutter/gestures.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/items/item_tiles.dart';
import 'package:openvend/widgets/round_tick.dart';

import 'fake_server.dart';

String uuid(int n) => '00000000-0000-4000-8000-${'$n'.padLeft(12, '0')}';

void main() {
  late FakeServer server;
  const total = 130;
  const ebay = accountId;
  final facebook = uuid(9002);

  Map<String, Object?> summary({
    int items = 2,
    Map<String, Object?> onFacebook = const {},
    List<Object?> tags = const [],
  }) {
    Map<String, Object?> account(String id, String marketplace) => {
      'accountId': id,
      'marketplace': marketplace,
      'label': marketplace,
      'canList': true,
      'hold': 'none',
      'toList': items,
      'ready': items,
      'toFix': 0,
      'toReview': 0,
      'unchecked': 0,
      'alreadyUp': 0,
      'endedBefore': 0,
      'notForSale': 0,
      'mayBeUp': 0,
      'toTakeDown': 0,
      'staysUp': 0,
      'inLine': 0,
      'canRenew': marketplace == 'facebook',
      'toRenew': 0,
      'renewNext': null,
    };
    return {
      'items': items,
      'accounts': [
        account(ebay, 'ebay'),
        {...account(facebook, 'facebook'), ...onFacebook},
      ],
      'tags': tags,
    };
  }

  setUp(() {
    server = FakeServer()
      ..routes['GET /api/items'] = (r) {
        final from = r.queryParameters['offset'] as int? ?? 0;
        final limit = r.queryParameters['limit'] as int? ?? 60;
        return (
          200,
          {
            'total': total,
            'similar': false,
            'items': [
              for (var i = from; i < total && i < from + limit; i++)
                {
                  ...itemJson({'id': uuid(i), 'title': 'Item $i'}),
                  'coverPhotoUrl': null,
                  'listings': <Object?>[],
                },
            ],
          },
        );
      }
      ..on('POST /api/items/bulk/summary', summary())
      ..on('POST /api/items/bulk/list', {'listings': 3, 'toFix': 1, 'skipped': 1});
  });

  Finder card(int i) =>
      find.ancestor(of: find.text('Item $i'), matching: find.byWidgetPredicate((w) => w is ItemCard || w is ItemRow));
  Future<void> select(WidgetTester t, List<int> items) async {
    await t.longPress(card(items.first));
    await t.pumpAndSettle();
    for (final i in items.skip(1)) {
      await t.tap(card(i));
      await t.pumpAndSettle();
    }
  }

  testWidgets('a tick shows up under the mouse, and starts selecting', (t) async {
    await t.pumpApp(server);
    expect(find.byType(RoundTick), findsNothing);
    final mouse = await t.createGesture(kind: PointerDeviceKind.mouse);
    await mouse.addPointer(location: Offset.zero);
    addTearDown(mouse.removePointer);
    await mouse.moveTo(t.getCenter(card(0)));
    await t.pumpAndSettle();
    await t.tap(find.byType(RoundTick));
    await t.pumpAndSettle();
    expect(find.text('1 selected'), findsOneWidget);
    expect(find.text('Search items'), findsNothing);
    // Every card has one now, and a tap ticks instead of opening the item.
    await t.tap(card(1));
    await t.pumpAndSettle();
    expect(find.text('2 selected'), findsOneWidget);
    // Unticking the last one ends it.
    await t.tap(card(0));
    await t.tap(card(1));
    await t.pumpAndSettle();
    expect(find.textContaining('selected'), findsNothing);
    expect(find.text('Search items'), findsOneWidget);
  });

  testWidgets('lists on the marketplaces that stay ticked', (t) async {
    server.on(
      'POST /api/items/bulk/summary',
      summary(onFacebook: {'toList': 1, 'ready': 0, 'toFix': 1, 'alreadyUp': 1}),
    );
    await t.pumpApp(server);
    await select(t, [0, 1]);
    await t.tap(find.widgetWithText(FilledButton, 'List'));
    await t.pumpAndSettle();
    expect(find.text('2 ready'), findsOneWidget);
    expect(find.text('1\u00a0to\u00a0fix, 1\u00a0already\u00a0up'), findsOneWidget);
    await t.tap(find.text('eBay'));
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, 'List').last);
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/bulk/list'), {
      'selection': {
        'ids': [uuid(0), uuid(1)],
      },
      'accountIds': [facebook],
    });
    expect(find.text('3 listings in line. 1 item to fix. 1 left out.'), findsOneWidget);
    expect(find.textContaining('selected'), findsNothing);
  });

  testWidgets('"Select all" means the whole search, minus what gets unticked', (t) async {
    await t.pumpApp(server);
    await t.enterText(find.byType(TextField).first, 'item');
    await t.pumpAndSettle(const Duration(milliseconds: 300));
    await select(t, [0]);
    await t.tap(find.text('Select all $total'));
    await t.pumpAndSettle();
    expect(find.text('$total selected'), findsOneWidget);
    expect(find.textContaining('Select all'), findsNothing);
    await t.tap(card(2));
    await t.pumpAndSettle();
    expect(find.text('${total - 1} selected'), findsOneWidget);
    await t.tap(find.widgetWithText(FilledButton, 'List'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/bulk/summary'), {
      'selection': {
        'query': {'q': 'item', 'status': 'active'},
        'except': [uuid(2)],
      },
    });
  });

  testWidgets('"Select all" says when the list has only similar spellings', (t) async {
    server.on('GET /api/items', {
      'total': 2,
      'similar': true,
      'items': [
        for (var i = 0; i < 2; i++)
          {
            ...itemJson({'id': uuid(i), 'title': 'Item $i'}),
            'coverPhotoUrl': null,
            'listings': <Object?>[],
          },
      ],
    });
    await t.pumpApp(server);
    await t.enterText(find.byType(TextField).first, 'itme');
    await t.pumpAndSettle(const Duration(milliseconds: 300));
    await select(t, [0]);
    await t.tap(find.text('Select all 2'));
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, 'List'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/bulk/summary'), {
      'selection': {
        'query': {'q': 'itme', 'status': 'active'},
        'similar': true,
        'except': <String>[],
      },
    });
  });

  testWidgets('"Select" starts with nothing ticked, and nothing to do yet', (t) async {
    await t.pumpApp(server, size: const Size(390, 844));
    final before = t.getTopLeft(find.text('Item 0'));
    await t.tap(find.text('Select'));
    await t.pumpAndSettle();
    expect(find.text('0 selected'), findsOneWidget);
    expect(find.byType(RoundTick), findsWidgets);
    // Rows make room for the tick, but stay on their line.
    expect(t.getTopLeft(find.text('Item 0')).dy, before.dy);
    await t.tap(find.text('Take down'));
    await t.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
    await t.tap(find.text('Item 1'));
    await t.pumpAndSettle();
    expect(find.text('1 selected'), findsOneWidget);
  });

  testWidgets('another search starts over', (t) async {
    await t.pumpApp(server);
    await select(t, [0]);
    await t.tap(find.text('All'));
    await t.pumpAndSettle();
    expect(find.textContaining('selected'), findsNothing);
  });

  testWidgets('a marketplace that is off, or has nothing to list, is not ticked', (t) async {
    server.on('POST /api/items/bulk/summary', summary(onFacebook: {'hold': 'off'}));
    await t.pumpApp(server);
    await select(t, [0, 1]);
    await t.tap(find.widgetWithText(FilledButton, 'List'));
    await t.pumpAndSettle();
    expect(find.text('Listing is off in the settings'), findsOneWidget);
    await t.tap(find.widgetWithText(FilledButton, 'List').last);
    await t.pumpAndSettle();
    expect((server.sent('POST /api/items/bulk/list')! as Map)['accountIds'], [ebay]);
  });

  testWidgets('on a phone the actions replace the navigation, and "back" stops selecting', (t) async {
    await t.pumpApp(server, size: const Size(390, 844));
    await select(t, [0, 1]);
    expect(find.byType(NavigationBar), findsNothing);
    expect(find.text('Select all'), findsOneWidget);
    await t.tap(find.text('List'));
    await t.pumpAndSettle();
    expect(find.text('List on'), findsOneWidget);
    await t.tap(find.widgetWithText(FilledButton, 'List'));
    await t.pumpAndSettle();
    expect(find.text('List on'), findsNothing);
    expect(find.byType(NavigationBar), findsOneWidget);

    await select(t, [0]);
    await t.binding.handlePopRoute();
    await t.pumpAndSettle();
    expect(find.textContaining('selected'), findsNothing);
    expect(find.byType(NavigationBar), findsOneWidget);
  });

  testWidgets('takes down after asking once, and says what stays', (t) async {
    server
      ..on('POST /api/items/bulk/summary', {
        ...summary(onFacebook: {'staysUp': 1}),
        'accounts': [
          {...(summary()['accounts']! as List).first as Map<String, Object?>, 'toTakeDown': 2, 'inLine': 1},
          {...(summary()['accounts']! as List).last as Map<String, Object?>, 'staysUp': 1},
        ],
      })
      ..on('POST /api/items/bulk/take-down', {'listings': 2, 'calledOff': 1, 'skipped': 1});
    await t.pumpApp(server);
    await select(t, [0, 1]);
    await t.tap(find.text('Take down'));
    await t.pumpAndSettle();
    expect(find.text('Take down 2 listings?'), findsOneWidget);
    expect(find.textContaining('1 on Facebook stays up. Take it down there.'), findsOneWidget);
    expect(server.calls.where((c) => c.path.endsWith('take-down')), isEmpty);
    await t.tap(find.widgetWithText(FilledButton, 'Take down'));
    await t.pumpAndSettle();
    expect(find.text('Taking down 2 listings. 1 taken out of line. 1 left up.'), findsOneWidget);
  });

  group('renewing', () {
    void withFacebook() => server.on('GET /api/accounts', [
      accountJson({
        'id': facebook,
        'marketplace': 'facebook',
        'renew': {'automatic': false, 'perDay': 50, 'waiting': 0},
      }),
    ]);

    testWidgets('is offered only where a marketplace can', (t) async {
      await t.pumpApp(server);
      await select(t, [0]);
      expect(find.text('Take down'), findsOneWidget);
      expect(find.text('Renew'), findsNothing);
    });

    testWidgets('asks once, and puts the listings in line', (t) async {
      withFacebook();
      server
        ..on('POST /api/items/bulk/summary', summary(onFacebook: {'toRenew': 2}))
        ..on('POST /api/items/bulk/renew', {'listings': 2});
      await t.pumpApp(server);
      await select(t, [0, 1]);
      await t.tap(find.text('Renew'));
      await t.pumpAndSettle();
      expect(find.text('Renew 2 listings?'), findsOneWidget);
      expect(find.text('Moves 2 back up on Facebook, up to 50 a day.'), findsOneWidget);
      expect(server.calls.where((c) => c.path.endsWith('renew')), isEmpty);
      await t.tap(find.widgetWithText(FilledButton, 'Renew'));
      await t.pumpAndSettle();
      expect(find.text('2 listings in line to be renewed.'), findsOneWidget);
      expect(find.textContaining('selected'), findsNothing);
    });

    testWidgets('says when it is too early', (t) async {
      withFacebook();
      final year = DateTime.now().year;
      server.on('POST /api/items/bulk/summary', summary(onFacebook: {'renewNext': '$year-06-15T12:00:00.000Z'}));
      await t.pumpApp(server);
      await select(t, [0]);
      await t.tap(find.text('Renew'));
      await t.pumpAndSettle();
      expect(find.text('Too early to renew these. The first can be on Jun 15.'), findsOneWidget);
    });
  });

  testWidgets('tags: shared ones to edit, the others to add to all or remove', (t) async {
    server
      ..on(
        'POST /api/items/bulk/summary',
        summary(
          tags: [
            {'name': 'Blue', 'items': 2},
            {'name': 'Shelf 3', 'items': 1},
            {'name': 'Winter', 'items': 1},
          ],
        ),
      )
      ..on('POST /api/items/bulk/tags', {'items': 2});
    await t.pumpApp(server);
    await select(t, [0, 1]);
    await t.tap(find.widgetWithText(OutlinedButton, 'Tags'));
    await t.pumpAndSettle();
    await t.tap(find.text('Shelf 3 · 1'));
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('Remove Winter'));
    await t.tap(find.byTooltip('Remove Blue'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextField, 'Tags'), 'New');
    await t.tap(find.text('Save'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/bulk/tags'), {
      'selection': {
        'ids': [uuid(0), uuid(1)],
      },
      'add': ['Shelf 3', 'New'],
      'remove': ['Blue', 'Winter'],
    });
    expect(find.text('Changed the tags of 2 items.'), findsOneWidget);
  });
}
