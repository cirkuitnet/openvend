import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/core/data.dart';
import 'package:openvend/widgets/round_tick.dart';

import 'fake_server.dart';

String uuid(int n) => '00000000-0000-4000-8000-${'$n'.padLeft(12, '0')}';

Map<String, Object?> side(
  int id,
  String title, {
  String kind = 'item',
  String? on,
  int cents = 2500,
  bool sold = false,
}) => {
  'kind': kind,
  'id': uuid(id),
  'title': title,
  'photoUrl': null,
  'sku': null,
  'size': null,
  'sold': sold,
  'priceCents': cents,
  'currency': 'USD',
  'listings': [
    if (on != null) {'marketplace': on, 'status': 'active', 'priceCents': cents, 'currency': 'USD', 'url': null},
  ],
};

Map<String, Object?> match(
  Map<String, Object?> from,
  List<Map<String, Object?>> items, {
  List<String> reasons = const ['title'],
  bool suggested = false,
}) => {'from': from, 'items': items, 'reasons': reasons, 'suggested': suggested};

const samePhoto = ['photo', 'title'];

void main() {
  late FakeServer server;
  late List<Map<String, Object?>> queue;

  setUp(() {
    queue = [
      match(
        side(1, 'Pendleton wool blanket', kind: 'listing', on: 'facebook', cents: 6500),
        [side(2, 'Pendleton Wool Blanket', on: 'ebay', cents: 6900)],
        reasons: samePhoto,
        suggested: true,
      ),
      match(
        side(3, 'Rain jacket', kind: 'listing', on: 'facebook'),
        [side(4, 'Rain jacket', on: 'ebay')],
        reasons: samePhoto,
        suggested: true,
      ),
      match(side(5, 'Wooden train set', kind: 'listing', on: 'facebook'), [
        side(6, 'Train set, painted'),
        side(7, 'Wooden train'),
      ]),
    ];
    server = FakeServer()
      ..routes['GET /api/matches'] = (r) {
        final from = r.queryParameters['offset'] as int;
        return (
          200,
          {'total': queue.length, 'matches': queue.skip(from).take(r.queryParameters['limit'] as int).toList()},
        );
      };
  });

  Future<void> open(WidgetTester t, {Size size = const Size(1200, 1400)}) async {
    await t.pumpApp(server, size: size);
    await t.tap(find.text('Review'));
    await t.pumpAndSettle();
  }

  Finder tick(String title) =>
      find.byWidgetPredicate((w) => w is RoundTick && w.label == 'Link $title', description: 'tick of $title');
  bool ticked(WidgetTester t, String title) => t.widget<RoundTick>(tick(title)).value;

  testWidgets('ticks the same photo, and links everything ticked at once', (t) async {
    await open(t);
    expect(ticked(t, 'Pendleton wool blanket'), isTrue);
    expect(ticked(t, 'Wooden train set'), isFalse);
    expect(find.text('Facebook \$65 · eBay \$69'), findsOneWidget);
    // One title when they are alike, both when not.
    expect(find.text('Pendleton Wool Blanket'), findsNothing);
    expect(find.text('Train set, painted'), findsOneWidget);
    expect(find.text('Not listed \$25'), findsOneWidget);
    expect(find.text('Same photo'), findsNWidgets(2));
    expect(find.text('Similar title'), findsOneWidget);

    await t.tap(tick('Rain jacket'));
    await t.pump();
    expect(find.text('Link 1'), findsOneWidget);
    await t.tap(tick('Wooden train set'));
    await t.pump();
    server.routes['POST /api/matches/link'] = (_) {
      queue.removeAt(0);
      return (200, {'linked': 1, 'skipped': 1});
    };
    await t.tap(find.text('Link 2'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/matches/link'), {
      'matches': [
        {
          'from': {'kind': 'listing', 'id': uuid(1)},
          'itemId': uuid(2),
        },
        {
          'from': {'kind': 'listing', 'id': uuid(5)},
          'itemId': uuid(6),
        },
      ],
    });
    expect(find.text('Linked 1. 1 changed in the meantime, so OpenVend left it alone.'), findsOneWidget);
    expect(find.text('Pendleton wool blanket'), findsNothing);
    // What was ticked by hand stays that way.
    expect(ticked(t, 'Rain jacket'), isFalse);
    expect(ticked(t, 'Wooden train set'), isTrue);
  });

  testWidgets('a marketplace the app has never heard of works like the others', (t) async {
    server.on('GET /api/marketplaces', [
      marketJson('ebay'),
      marketJson('barnsale', {'name': 'BarnSale', 'displayName': 'BarnSale'}),
    ]);
    queue = [
      match(
        side(1, 'Vase', kind: 'listing', on: 'barnsale'),
        [side(2, 'Vase', on: 'ebay')],
        reasons: samePhoto,
        suggested: true,
      ),
    ];
    await open(t);
    expect(find.text('BarnSale \$25 · eBay \$25'), findsOneWidget);
    expect(find.text('Link 1'), findsOneWidget);
  });

  testWidgets('never ticks a row that is already on screen', (t) async {
    await open(t);
    expect(find.text('Link 2'), findsOneWidget);
    queue[2] = {...queue[2], 'reasons': samePhoto, 'suggested': true};
    refreshInventory(ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).invalidate);
    await t.pumpAndSettle();
    expect(find.text('Same photo'), findsNWidgets(3));
    expect(ticked(t, 'Wooden train set'), isFalse);
    expect(find.text('Link 2'), findsOneWidget);
  });

  testWidgets('asks before it merges items', (t) async {
    queue = [
      match(side(8, 'Shirt', on: 'facebook'), [side(9, 'Shirt')], reasons: ['photo'], suggested: true),
      queue.first,
    ];
    server.on('POST /api/matches/link', {'linked': 2, 'skipped': 0});
    await open(t);
    await t.tap(find.text('Link 2'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 500));
    expect(find.textContaining("That can't be undone"), findsOneWidget);
    expect(server.calls.where((c) => c.path == '/api/matches/link'), isEmpty);
    queue = [];
    await t.tap(find.text('Link 2').last);
    await t.pumpAndSettle();
    expect(find.text('All sorted'), findsOneWidget);
    expect((server.sent('POST /api/matches/link') as Map)['matches'], hasLength(2));
  });

  testWidgets('keeps two apart, and shows the next item it may be', (t) async {
    await open(t);
    server.routes['POST /api/matches/different'] = (_) {
      queue[2] = match(side(5, 'Wooden train set', kind: 'listing', on: 'facebook'), [side(7, 'Wooden train')]);
      return (200, {'createdItem': null});
    };
    await t.tap(find.text('Different').last);
    await t.pumpAndSettle();
    expect(server.sent('POST /api/matches/different'), {
      'from': {'kind': 'listing', 'id': uuid(5)},
      'itemId': uuid(6),
    });
    expect(find.text('Kept apart.'), findsOneWidget);
    expect(find.text('Wooden train'), findsOneWidget);
  });

  testWidgets('a listing nothing looks like becomes a new item', (t) async {
    queue = [
      match(
        side(5, 'Vase', kind: 'listing', on: 'facebook'),
        [],
        reasons: [],
      ),
    ];
    await open(t);
    expect(find.byType(RoundTick), findsNothing);
    server.on('POST /api/matches/different', {
      'createdItem': {'id': uuid(20), 'title': 'Vase'},
    });
    await t.tap(find.text('New item'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/matches/different'), {
      'from': {'kind': 'listing', 'id': uuid(5)},
      'itemId': null,
    });
    expect(find.text('Added "Vase" as its own item.'), findsOneWidget);
  });

  testWidgets('details: link another item it may be, on a phone', (t) async {
    await open(t, size: const Size(390, 800));
    // On a phone, "Different" is one tap away.
    expect(find.text('Different'), findsNothing);
    await t.tap(find.text('Wooden train set'));
    await t.pumpAndSettle();
    await t.ensureVisible(find.text('Wooden train'));
    await t.tap(find.text('Wooden train'));
    await t.pumpAndSettle();
    server.on('POST /api/matches/link', {'linked': 1, 'skipped': 0});
    await t.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text('Link')));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/matches/link'), {
      'matches': [
        {
          'from': {'kind': 'listing', 'id': uuid(5)},
          'itemId': uuid(7),
        },
      ],
    });
    expect(find.byType(AlertDialog), findsNothing);
    expect(find.text('Linked 1.'), findsOneWidget);
  });

  testWidgets('details: choose which of two items stays', (t) async {
    queue = [
      match(side(8, 'Shirt', on: 'facebook'), [side(9, 'Wool shirt')], reasons: ['photo']),
    ];
    await open(t);
    await t.tap(find.text('Wool shirt'));
    await t.pumpAndSettle();
    server.on('POST /api/matches/link', {'linked': 1, 'skipped': 0});
    await t.tap(find.text('Keep this one').first);
    await t.pumpAndSettle();
    expect(server.sent('POST /api/matches/link'), {
      'matches': [
        {
          'from': {'kind': 'item', 'id': uuid(9)},
          'itemId': uuid(8),
        },
      ],
    });
  });

  testWidgets('details: ignore a listing, and undo that', (t) async {
    final listing = listingJson({'id': uuid(5), 'itemId': null, 'linkState': 'ignored'});
    server
      ..on('POST /api/listings/${uuid(5)}/ignore', listing)
      ..on('POST /api/listings/${uuid(5)}/unlink', listing);
    await open(t);
    await t.tap(find.text('Wooden train set'));
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('More'));
    await t.pumpAndSettle();
    await t.tap(find.text('Ignore'));
    await t.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
    await t.tap(find.text('Undo'));
    await t.pumpAndSettle();
    expect(server.calls.where((c) => c.path == '/api/listings/${uuid(5)}/unlink'), hasLength(1));
  });

  testWidgets('an error keeps the details open', (t) async {
    await open(t);
    await t.tap(find.text('Wooden train set'));
    await t.pumpAndSettle();
    await t.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text('Link')));
    await t.pumpAndSettle();
    expect(find.byType(AlertDialog), findsOneWidget);
  });

  testWidgets('a long list loads and draws as you scroll, and keeps your place', (t) async {
    queue = [
      for (var i = 0; i < 70; i++)
        match(side(100 + i, 'Listing $i', kind: 'listing', on: 'facebook'), [side(500 + i, 'Item $i')]),
    ];
    await open(t, size: const Size(1200, 900));
    expect(find.text('Listing 0'), findsOneWidget);
    expect(find.text('Listing 29'), findsNothing);
    expect(server.calls.where((c) => c.path == '/api/matches'), hasLength(1));

    final page = find.byType(Scrollable).last;
    await t.scrollUntilVisible(find.text('Listing 65'), 600, scrollable: page, maxScrolls: 100);
    await t.pumpAndSettle();
    server.routes['POST /api/matches/different'] = (_) {
      queue.removeAt(65);
      return (200, {'createdItem': null});
    };
    await t.tap(
      find.descendant(of: find.byKey(ValueKey('${uuid(165)} ${uuid(565)}')), matching: find.text('Different')),
    );
    await t.pumpAndSettle();
    expect(find.text('Listing 65'), findsNothing);
    expect(find.text('Listing 66'), findsOneWidget);
  });
}
