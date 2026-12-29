import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'fake_server.dart';

const phone = Size(390, 844);
const saleId = '00000000-0000-4000-8000-0000000000d1';

Map<String, Object?> saleJson([Map<String, Object?> changes = const {}]) => {
  'id': saleId,
  'itemId': itemId,
  'title': 'Wool blanket',
  'coverPhotoUrl': null,
  'marketplace': 'ebay',
  'quantity': 1,
  'priceCents': 6550,
  'currency': 'USD',
  'awaitingPayment': false,
  'soldAt': DateTime.now().toUtc().subtract(const Duration(hours: 2)).toIso8601String(),
  'elsewhere': [
    {'marketplace': 'facebook', 'state': 'down'},
  ],
  ...changes,
};

Map<String, Object?> alertJson(int n, String kind) => {
  'id': '00000000-0000-4000-8000-0000000001${'$n'.padLeft(2, '0')}',
  'kind': kind,
  'message': 'About number $n',
  'accountId': null,
  'itemId': null,
  'listingId': null,
  'jobId': null,
  'createdAt': '2026-12-20T12:00:00.000Z',
  'resolvedAt': null,
};

void main() {
  late FakeServer server;
  setUp(() {
    server = FakeServer();
    FlutterSecureStorage.setMockInitialValues({});
  });

  Future<void> home(WidgetTester t, {Size size = phone}) => t.pumpApp(server, size: size, at: '/home');
  Future<void> tap(WidgetTester t, Finder what) async {
    await t.ensureVisible(what);
    await t.pumpAndSettle();
    await t.tap(what);
    await t.pumpAndSettle();
  }

  testWidgets('is where the app opens, and says when there is nothing to do', (t) async {
    await home(t);
    expect(find.text('Watching for sales'), findsOneWidget);
    expect(find.text('All caught up'), findsOneWidget);
    expect(find.text('Nothing to hand over'), findsOneWidget);
  });

  testWidgets('starts with connecting a marketplace, and nothing about sales yet', (t) async {
    server
      ..on('GET /api/accounts', <Object?>[])
      ..on('GET /api/stats', statsJson({'itemsByStatus': <String, Object?>{}}));
    await home(t);
    expect(find.text('Watching for sales'), findsNothing);
    expect(find.text('To hand over'), findsNothing);
    expect(find.text('Add your first item'), findsOneWidget);
    await tap(t, find.text('Connect a marketplace'));
    expect(find.text('Marketplaces'), findsWidgets);
    expect(find.text('Connect a marketplace'), findsNothing);
  });

  testWidgets('says where sales are not noticed', (t) async {
    server.on('GET /api/accounts', [
      accountJson(),
      accountJson({'id': listingId, 'marketplace': 'facebook', 'label': 'Sam', 'workerOnline': false}),
    ]);
    await home(t);
    expect(find.textContaining('Not checking Facebook'), findsOneWidget);
    expect(find.textContaining('Still checking eBay'), findsOneWidget);
    expect(find.text('Watching for sales'), findsNothing);
    expect(find.widgetWithText(FilledButton, 'Fix'), findsOneWidget);
  });

  testWidgets('counts what to do, and leads there', (t) async {
    server.on(
      'GET /api/stats',
      statsJson({'itemsToFix': 3, 'listingsNeedingReview': 4, 'possibleDuplicates': 1, 'itemsToRenew': 12}),
    );
    await home(t);
    expect(find.text('All caught up'), findsNothing);
    expect(
      find.descendant(of: find.widgetWithText(ListTile, 'Review listings'), matching: find.text('5')),
      findsOneWidget,
    );
    await tap(t, find.text('Fix items'));
    expect(server.calls.map((c) => c.path), contains('/api/items/to-fix'));
  });

  testWidgets('shows what can be renewed instead of renewing it', (t) async {
    server.on('GET /api/stats', statsJson({'itemsToRenew': 12}));
    await home(t);
    await tap(t, find.text('Renew listings'));
    expect(find.widgetWithText(InputChip, 'Ready to renew'), findsOneWidget);
    expect(
      server.calls.lastWhere((c) => c.path == '/api/items').queryParameters,
      allOf(containsPair('renewable', 'true'), containsPair('status', 'active')),
    );
    expect(server.calls.where((c) => c.method != 'GET'), isEmpty);
  });

  testWidgets("doesn't say all is well when it can't tell", (t) async {
    server.on('GET /api/alerts', {'message': 'down'}, status: 502);
    await home(t);
    expect(find.text('All caught up'), findsNothing);
    server.on('GET /api/alerts', <Object?>[]);
    await tap(t, find.text('Try again'));
    expect(find.text('All caught up'), findsOneWidget);
  });

  testWidgets('takes back that all is well when the server stops answering', (t) async {
    await home(t);
    expect(find.text('Watching for sales'), findsOneWidget);
    for (final path in ['accounts', 'stats', 'alerts', 'sales/to-hand-over']) {
      server.on('GET /api/$path', {'message': 'down'}, status: 502);
    }
    await t.pump(const Duration(seconds: 31));
    await t.pumpAndSettle();
    expect(find.text("Can't reach OpenVend"), findsOneWidget);
    for (final fine in ['Watching for sales', 'All caught up', 'Nothing to hand over']) {
      expect(find.text(fine), findsNothing);
    }
    server
      ..on('GET /api/accounts', [accountJson()])
      ..on('GET /api/stats', statsJson())
      ..on('GET /api/alerts', <Object?>[])
      ..on('GET /api/sales/to-hand-over', {'total': 0, 'sales': <Object?>[]});
    await tap(t, find.text('Try again'));
    expect(find.text('Watching for sales'), findsOneWidget);
    expect(find.text('All caught up'), findsOneWidget);
  });

  testWidgets('says when a marketplace has not been checked in too long', (t) async {
    final last = DateTime.now().toUtc().subtract(const Duration(days: 2, hours: 1));
    server.on('GET /api/accounts', [
      accountJson({'salesCheckLate': true, 'salesCheckedUntil': last.toIso8601String()}),
    ]);
    await home(t);
    expect(find.text('Not checking eBay'), findsOneWidget);
    expect(find.textContaining('Last checked 2'), findsOneWidget);
  });

  testWidgets('shows more of what waits', (t) async {
    server.routes['GET /api/sales/to-hand-over'] = (r) {
      final limit = int.parse('${r.queryParameters['limit']}');
      return (
        200,
        {
          'total': 30,
          'sales': [
            for (var i = 0; i < limit && i < 30; i++)
              saleJson({'id': '00000000-0000-4000-8000-0000000002${'$i'.padLeft(2, '0')}', 'title': 'Vase $i'}),
          ],
        },
      );
    };
    await home(t);
    expect(find.text('Vase 29'), findsNothing);
    await tap(t, find.text('Show more (5)'));
    expect(find.text('Vase 29'), findsOneWidget);
    expect(find.textContaining('Show more'), findsNothing);
  });

  testWidgets('shows urgent alerts by themselves, and counts the others', (t) async {
    server
      ..on('GET /api/stats', statsJson({'openAlerts': 6}))
      ..on('GET /api/alerts', [
        for (var i = 1; i <= 4; i++) alertJson(i, 'double_sale'),
        alertJson(5, 'job_failed'),
        // The sales check and Review say these.
        alertJson(6, 'auth_required'),
        alertJson(7, 'import_review'),
      ]);
    await home(t);
    expect(find.text('About number 3'), findsOneWidget);
    expect(find.text('About number 4'), findsNothing);
    expect(find.descendant(of: find.widgetWithText(ListTile, 'More alerts'), matching: find.text('2')), findsOneWidget);
    await tap(t, find.text('More alerts'));
    expect(find.text('About number 4'), findsOneWidget);
    // Still Home's: that is where it came from.
    expect(t.widget<NavigationBar>(find.byType(NavigationBar)).selectedIndex, 0);
  });

  testWidgets('keeps a sold item until it is done, and takes that back', (t) async {
    var waiting = true;
    server
      ..routes['GET /api/sales/to-hand-over'] = ((_) => (
        200,
        {
          'total': waiting ? 1 : 0,
          'sales': [if (waiting) saleJson()],
        },
      ))
      ..on('PUT /api/sales/$saleId/handed-over', {'ok': true});
    await home(t);
    expect(find.textContaining('eBay · 2'), findsOneWidget);
    expect(find.text('Down everywhere else'), findsOneWidget);
    waiting = false;
    await tap(t, find.text('Done'));
    expect(server.sent('PUT /api/sales/$saleId/handed-over'), {'handedOver': true});
    expect(find.text('Nothing to hand over'), findsOneWidget);
    waiting = true;
    await tap(t, find.text('Undo'));
    expect(server.sent('PUT /api/sales/$saleId/handed-over'), {'handedOver': false});
    expect(find.text('Wool blanket'), findsOneWidget);
  });

  testWidgets('says where a sold item is still up, and what is not paid', (t) async {
    server.on('GET /api/sales/to-hand-over', {
      'total': 1,
      'sales': [
        saleJson({
          'awaitingPayment': true,
          'elsewhere': [
            {'marketplace': 'facebook', 'state': 'up'},
          ],
        }),
      ],
    });
    await home(t);
    expect(find.text('Not paid yet'), findsOneWidget);
    expect(find.text('Still up on Facebook'), findsOneWidget);
  });

  testWidgets('its search opens the items, ready to type', (t) async {
    await home(t);
    await tap(t, find.byTooltip('Search items'));
    expect(t.widget<EditableText>(find.byType(EditableText).first).focusNode.hasFocus, true);
    // Among everything, not only what was looked at last.
    expect(server.calls.lastWhere((c) => c.path == '/api/items').queryParameters, isNot(contains('status')));
  });

  testWidgets('a form hides the bar, so nothing typed is lost by a tap on it', (t) async {
    await home(t);
    await tap(t, find.text('Add'));
    expect(find.byType(NavigationBar), findsNothing);
    expect(find.widgetWithText(FilledButton, 'Add item'), findsOneWidget);
  });

  testWidgets('a sale marked done by mistake is taken back on the item', (t) async {
    Map<String, Object?> item(String? handedOverAt) => {
      ...itemJson({'status': 'sold'}),
      'photos': <Object?>[],
      'listings': <Object?>[],
      'marketplaces': <Object?>[],
      'sales': [
        {
          'id': saleId,
          'itemId': itemId,
          'listingId': null,
          'marketplace': 'ebay',
          'source': 'api',
          'externalOrderId': 'O1',
          'quantity': 1,
          'priceCents': 6550,
          'currency': 'USD',
          'cancelled': false,
          'awaitingPayment': false,
          'soldAt': '2026-12-20T12:00:00.000Z',
          'cancelledAt': null,
          'handedOverAt': handedOverAt,
        },
      ],
    };
    server
      ..on('GET /api/items/$itemId', item('2026-12-20T13:00:00.000Z'))
      ..on('PUT /api/sales/$saleId/handed-over', {'ok': true});
    await t.pumpApp(server, size: phone, at: '/items/$itemId');
    expect(find.textContaining('Handed over'), findsOneWidget);
    server.on('GET /api/items/$itemId', item(null));
    await tap(t, find.byTooltip('More about this sale'));
    await tap(t, find.text('Not handed over yet'));
    expect(server.sent('PUT /api/sales/$saleId/handed-over'), {'handedOver': false});
    expect(find.textContaining('To hand over'), findsOneWidget);
  });

  testWidgets('fits large text, in every state', (t) async {
    t.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(t.platformDispatcher.clearTextScaleFactorTestValue);
    server
      ..on('GET /api/accounts', [
        accountJson({'marketplace': 'facebook', 'workerOnline': false}),
      ])
      ..on('GET /api/stats', statsJson({'itemsToFix': 1203, 'listingsNeedingReview': 4120}))
      ..on('GET /api/sales/to-hand-over', {
        'total': 1,
        'sales': [
          saleJson({'title': 'A hand painted ceramic vase with a very long title'}),
        ],
      });
    await home(t);
    expect(t.takeException(), isNull);
  });
}
