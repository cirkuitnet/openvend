import 'dart:convert';
import 'dart:io' show OSError, SocketException;
import 'dart:ui' show PointerDeviceKind;

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart' show FormData;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/admin/live_sign_in.dart';
import 'package:openvend/core/api.dart' hide ItemCard;
import 'package:openvend/core/connection.dart';
import 'package:openvend/core/data.dart';
import 'package:openvend/core/photo_files_io.dart';
import 'package:openvend/items/item_tiles.dart';
import 'package:openvend/widgets/dialogs.dart';
import 'package:openvend/widgets/info_tip.dart';

import 'fake_server.dart';

Future<void> enter(WidgetTester t, String label, String text) =>
    t.enterText(find.widgetWithText(TextFormField, label), text);

/// A drop-down menu, by its label.
Finder menu(String label) =>
    find.ancestor(of: find.text(label), matching: find.byWidgetPredicate((w) => w is DropdownButtonFormField)).first;

Future<void> pick(WidgetTester t, String label, String option) async {
  await t.tap(menu(label));
  await t.pumpAndSettle();
  await t.tap(find.text(option).last);
  await t.pumpAndSettle();
}

void main() {
  late FakeServer server;
  setUp(() {
    server = FakeServer();
    FlutterSecureStorage.setMockInitialValues({});
  });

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
    expect(find.text('Watching for sales'), findsOneWidget);
  });

  testWidgets('an expired session goes back to login, and logging in returns to the app', (t) async {
    server.on('GET /api/auth/me', {'error': 'http', 'message': 'Not logged in'}, status: 401);
    await t.pumpApp(server);
    server.on('POST /api/auth/login', {'token': 'ovs_x', 'user': robin});
    await enter(t, 'Email', 'robin@example.com');
    await enter(t, 'Password', 'pw');
    await t.tap(find.widgetWithText(FilledButton, 'Log in'));
    await t.pumpAndSettle();
    await t.tap(find.text('Items'));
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
        'marketplaces': <Object?>[],
      });
    await t.tap(find.widgetWithText(FilledButton, 'Add item'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items'), containsPair('priceCents', 2450));
    expect(server.sent('POST /api/items'), containsPair('status', 'active'));
    expect(find.text('Boots'), findsWidgets);
    expect(find.text('Mark sold'), findsOneWidget);
  });

  testWidgets('prices show their currency and are written out', (t) async {
    await t.pumpApp(server);
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    expect(find.text('USD'), findsNWidgets(2));
    await enter(t, 'Price', r'$1250.5');
    await t.pump();
    expect(find.text('1250.5'), findsOneWidget);
    await t.showKeyboard(find.widgetWithText(TextFormField, 'Title'));
    await t.pumpAndSettle();
    expect(find.text('1,250.50'), findsOneWidget);
  });

  testWidgets('sold prices open on eBay, for what the form says now', (t) async {
    const launcher = MethodChannel('plugins.flutter.io/url_launcher');
    final opened = <Object?>[];
    var works = true;
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, (call) async {
      if (call.method == 'launch') opened.add((call.arguments as Map)['url']);
      return works;
    });
    addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, null));
    await t.pumpApp(server);
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    final button = find.text('See sold prices on eBay');
    await t.tap(button);
    await t.pumpAndSettle();
    expect(find.text('Enter a title for the item first.'), findsOneWidget);
    expect(opened, isEmpty);

    await enter(t, 'Title', 'Wool blanket');
    await enter(t, 'Brand', 'Pendleton');
    await t.ensureVisible(button);
    await t.tap(button);
    await t.pumpAndSettle();
    expect(opened, ['https://www.ebay.com/sch/i.html?_nkw=Pendleton+Wool+blanket&LH_Sold=1&LH_Complete=1']);

    works = false;
    await t.tap(button);
    await t.pumpAndSettle(const Duration(seconds: 5));
    expect(find.text("Couldn't open eBay."), findsOneWidget);
  });

  testWidgets('closing eBay early on an iPhone is no error, but not opening is', (t) async {
    // On an iPhone the plugin says false for this, and throws for a page that didn't load.
    const launcher = MethodChannel('plugins.flutter.io/url_launcher');
    var loads = true;
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      launcher,
      (_) async => loads ? false : throw PlatformException(code: 'failed'),
    );
    addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, null));
    await t.pumpApp(server);
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    await enter(t, 'Title', 'Wool blanket');
    await t.tap(find.text('See sold prices on eBay'));
    await t.pumpAndSettle();
    expect(find.text("Couldn't open eBay."), findsNothing);
    loads = false;
    await t.tap(find.text('See sold prices on eBay'));
    await t.pumpAndSettle();
    expect(find.text("Couldn't open eBay."), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));

  group('tags', () {
    const tagId = '00000000-0000-4000-8000-0000000000d1';
    final field = find.widgetWithText(TextField, 'Tags');
    setUp(
      () => server
        ..on('GET /api/tags', [
          {'id': tagId, 'name': 'Shelf 3', 'itemCount': 2},
        ])
        ..on('GET /api/items/$itemId', {
          ...itemJson({
            'tags': ['Shelf 3'],
          }),
          'photos': <Object?>[],
          'listings': <Object?>[],
          'sales': <Object?>[],
          'marketplaces': <Object?>[],
        }),
    );

    testWidgets('are picked, typed, or still being typed when you save', (t) async {
      await t.pumpApp(server);
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Boots');
      await t.ensureVisible(field);

      await t.enterText(field, 'shelf');
      await t.pumpAndSettle();
      expect(find.text('Add "shelf"'), findsOneWidget);
      await t.tap(find.text('Shelf 3'));
      await t.pumpAndSettle();
      expect(find.widgetWithText(InputChip, 'Shelf 3'), findsOneWidget);

      for (var i = 0; i < 2; i++) {
        await t.enterText(field, 'she');
        await t.pumpAndSettle();
        await t.testTextInput.receiveAction(TextInputAction.done);
        await t.pumpAndSettle();
        expect(find.widgetWithText(InputChip, 'she'), findsOneWidget);
        if (i == 0) await t.tap(find.byTooltip('Remove she'));
        await t.pumpAndSettle();
      }
      await t.enterText(field, 'wool, SHELF 3,');
      await t.enterText(field, 'fall');

      server.on('POST /api/items', itemJson());
      await t.ensureVisible(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/items'), containsPair('tags', ['Shelf 3', 'she', 'wool', 'fall']));
      expect(server.sent('POST /api/items'), containsPair('currency', 'USD'));
    });

    testWidgets('on an item lead to everything with the same tag', (t) async {
      await t.pumpApp(server);
      await t.enterText(find.byType(TextField), 'wool');
      await t.pumpAndSettle(const Duration(milliseconds: 300));
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(ActionChip, 'Shelf 3'));
      await t.pumpAndSettle();
      expect(server.calls.lastWhere((c) => c.path == '/api/items').queryParameters, {
        'tag': 'Shelf 3',
        'offset': 0,
        'limit': 60,
      });
      expect(find.text('wool'), findsNothing);
      await t.tap(find.byTooltip('Show all tags'));
      await t.pumpAndSettle();
      expect(server.calls.lastWhere((c) => c.path == '/api/items').queryParameters, isNot(contains('tag')));
    });

    testWidgets('show what is pending, and only that when asked', (t) async {
      server.on('GET /api/items', {
        'items': [
          {
            ...itemJson(),
            'coverPhotoUrl': null,
            'listings': [
              {
                'id': 'l1',
                'marketplace': 'facebook',
                'status': 'active',
                'pending': true,
                'url': null,
                'delistRequestedAt': null,
              },
            ],
          },
        ],
        'total': 1,
        'similar': false,
      });
      await t.pumpApp(server);
      expect(find.textContaining('Facebook, pending', findRichText: true), findsOneWidget);
      await t.tap(find.byTooltip('Filters'));
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('Only pending'));
      await t.tap(find.text('Only pending'));
      await t.tap(find.text('Show items'));
      await t.pumpAndSettle();
      Map<String, Object?> asked() => server.calls.lastWhere((c) => c.path == '/api/items').queryParameters;
      expect(asked(), containsPair('pending', 'true'));
      await t.tap(find.byTooltip('Remove filter'));
      await t.pumpAndSettle();
      expect(asked(), isNot(contains('pending')));
    });

    testWidgets('show what is ready to renew, where a marketplace has that', (t) async {
      Future<void> filters() async {
        await t.tap(find.byTooltip('Filters'));
        await t.pumpAndSettle();
      }

      await t.pumpApp(server);
      await filters();
      expect(find.text('Only pending'), findsOneWidget);
      expect(find.text('Only ready to renew'), findsNothing);

      server.on('GET /api/accounts', [
        accountJson({
          'renew': {'automatic': false, 'perDay': 50, 'waiting': 0},
        }),
      ]);
      await t.pumpApp(server);
      await filters();
      await t.ensureVisible(find.text('Only ready to renew'));
      await t.tap(find.text('Only ready to renew'));
      await t.tap(find.text('Show items'));
      await t.pumpAndSettle();
      Map<String, Object?> asked() => server.calls.lastWhere((c) => c.path == '/api/items').queryParameters;
      expect(asked(), containsPair('renewable', 'true'));
      await t.tap(find.byTooltip('Remove filter'));
      await t.pumpAndSettle();
      expect(asked(), isNot(contains('renewable')));
    });

    testWidgets('can be renamed, and the list keeps showing the renamed one', (t) async {
      await t.pumpApp(server);
      await t.tap(find.byTooltip('Filters'));
      await t.pumpAndSettle();
      await t.tap(find.text('All tags'));
      await t.pumpAndSettle();
      await t.tap(find.text('Shelf 3').last);
      await t.pumpAndSettle();
      await t.tap(find.text('Show items'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(InputChip, 'Shelf 3'));
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('Edit tags'));
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('Rename Shelf 3'));
      await t.pumpAndSettle();
      await enter(t, 'Name', 'Garage');
      server.on('PATCH /api/tags/$tagId', {'ok': true});
      await t.tap(find.widgetWithText(FilledButton, 'Rename'));
      await t.pumpAndSettle();
      expect(server.sent('PATCH /api/tags/$tagId'), {'name': 'Garage'});
      expect(server.calls.lastWhere((c) => c.path == '/api/items').queryParameters, containsPair('tag', 'Garage'));
    });
  });

  group('marketplaces per item', () {
    const facebookId = '00000000-0000-4000-8000-0000000000b2';
    Map<String, Object?> detail([List<Object?> marketplaces = const [], List<Object?> listings = const []]) => {
      ...itemJson({'priceCents': 2000}),
      'photos': <Object?>[],
      'listings': listings,
      'sales': <Object?>[],
      'marketplaces': marketplaces,
    };
    Map<String, Object?> on(
      String account,
      String marketplace,
      String state, {
      int? own,
      String? error,
      String? title,
      bool canListNow = false,
      bool posting = false,
      String waitsFor = 'none',
      String? waitsUntil,
    }) => {
      'accountId': account,
      'marketplace': marketplace,
      'label': marketplace,
      'enabled': state != 'off',
      'state': state,
      'ownPriceCents': own,
      'ownTitle': title,
      'ownDescription': null,
      'priceCents': own ?? 2000,
      'error': error,
      'missing': <Object?>[],
      'mayBeUp': false,
      'accountUrl': null,
      'needsDetails': false,
      'canListNow': canListNow,
      'posting': posting,
      'waitsFor': waitsFor,
      'waitsUntil': waitsUntil,
      'details': <String, Object?>{},
    };
    setUp(() {
      server.on('GET /api/accounts', [
        accountJson({
          'posting': postingJson({'markupPercent': 15}),
        }),
        accountJson({
          'id': facebookId,
          'marketplace': 'facebook',
          'label': 'Facebook: Robin',
          'posting': postingJson({'onForNewItems': false}),
        }),
      ]);
    });

    testWidgets('one price for all with the markup on top, until someone sets another', (t) async {
      await t.pumpApp(server, size: const Size(1200, 2000));
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Boots');
      await enter(t, 'Price', '20');
      await t.pump();
      expect(find.text(r'$23'), findsOneWidget);
      expect(find.text('15% above your price'), findsOneWidget);
      expect(find.widgetWithText(TextFormField, 'Price on eBay'), findsNothing);

      await t.tap(find.text('Set a different price per marketplace'));
      await t.pumpAndSettle();
      // Only where it is switched on.
      expect(find.widgetWithText(TextFormField, 'Price on eBay'), findsOneWidget);
      expect(find.widgetWithText(TextFormField, 'Price on Facebook'), findsNothing);
      await t.tap(find.text('Facebook'));
      await t.pumpAndSettle();
      await enter(t, 'Price on Facebook', '18');
      await t.pump();
      expect(find.text('Its own price'), findsOneWidget);
      await enter(t, 'Price on Facebook', '18.50');
      await t.pump();
      expect(find.text(r'$19'), findsOneWidget);
      expect(find.text('Rounded, because Facebook has no cents'), findsOneWidget);
      await enter(t, 'Price on Facebook', '18');

      server
        ..on('POST /api/items', itemJson())
        ..on('GET /api/items/$itemId', detail());
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect((server.sent('POST /api/items')! as Map)['marketplaces'], [
        {'accountId': accountId, 'enabled': true, 'priceCents': null},
        {'accountId': facebookId, 'enabled': true, 'priceCents': 1800},
      ]);
    });

    testWidgets('the text can differ per marketplace, with suggestions from the AI', (t) async {
      server
        ..on('GET /api/ai', {'draft': false, 'autoDraft': false, 'search': false, 'adapt': true})
        ..on('POST /api/ai/adapt', {
          'texts': [
            {'marketplace': 'ebay', 'title': 'Leather Boots Brown 9', 'description': 'Brown leather boots.'},
          ],
        })
        ..on('POST /api/items', itemJson())
        ..on('GET /api/items/$itemId', detail());
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Boots ${'very ' * 16}nice');
      await t.pump();
      expect(find.text('The title is too long here: 90 of 80 characters'), findsOneWidget);
      expect(find.text('Suggest text for each marketplace'), findsNothing);

      await t.tap(find.text('Write different text per marketplace'));
      await t.pumpAndSettle();
      await enter(t, 'Description on eBay', 'My own words');
      await t.tap(find.text('Suggest text for each marketplace'));
      await t.pumpAndSettle();
      expect((server.sent('POST /api/ai/adapt')! as Map)['marketplaces'], ['ebay']);
      expect(find.text('Leather Boots Brown 9'), findsOneWidget);
      expect(find.text('My own words'), findsOneWidget);
      expect(find.textContaining('too long'), findsNothing);

      await enter(t, 'Title on eBay', 'x' * 81);
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect(find.text('Too long: 81 of 80 characters'), findsOneWidget);
      await enter(t, 'Title on eBay', 'Leather Boots');
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect((server.sent('POST /api/items')! as Map)['marketplaces'], [
        {
          'accountId': accountId,
          'enabled': true,
          'priceCents': null,
          'title': 'Leather Boots',
          'description': 'My own words',
        },
        {'accountId': facebookId, 'enabled': false, 'priceCents': null},
      ]);
    });

    testWidgets('going back to one text asks first, then clears the others', (t) async {
      server
        ..on(
          'GET /api/items/$itemId',
          detail([on(accountId, 'ebay', 'waiting', title: 'Boots for eBay'), on(facebookId, 'facebook', 'off')]),
        )
        ..on('PATCH /api/items/$itemId', itemJson());
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      await t.tap(find.text('Edit'));
      await t.pumpAndSettle();
      expect(find.text('Boots for eBay'), findsOneWidget);
      await t.tap(find.text('Use the same text again'));
      await t.pumpAndSettle();
      await t.tap(find.text('Use the same text'));
      await t.pumpAndSettle();
      expect(find.text('Boots for eBay'), findsNothing);
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      expect((server.sent('PATCH /api/items/$itemId')! as Map)['marketplaces'], [
        {'accountId': accountId, 'enabled': true, 'priceCents': null, 'title': null, 'description': null},
      ]);
    });

    testWidgets('editing sends only what changed, and leaves a live listing alone', (t) async {
      server
        ..on(
          'GET /api/items/$itemId',
          detail([on(accountId, 'ebay', 'listed'), on(facebookId, 'facebook', 'off')], [listingJson()]),
        )
        ..on('PATCH /api/items/$itemId', itemJson());
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      await t.tap(find.text('Edit'));
      await t.pumpAndSettle();
      expect(find.byType(Switch), findsOneWidget);
      expect(find.text(r'$68'), findsOneWidget);
      await t.tap(find.byType(Switch));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      expect((server.sent('PATCH /api/items/$itemId')! as Map)['marketplaces'], [
        {'accountId': facebookId, 'enabled': true, 'priceCents': null, 'title': null, 'description': null},
      ]);
    });

    testWidgets('an item page shows what waits, and why something failed', (t) async {
      server
        ..on(
          'GET /api/items/$itemId',
          detail([
            on(accountId, 'ebay', 'failed', own: 2500, error: 'Pick a category'),
            on(facebookId, 'facebook', 'waiting'),
          ]),
        )
        ..on('PATCH /api/items/$itemId', itemJson());
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      expect(find.text('Pick a category'), findsOneWidget);
      expect(find.text('Waiting to be listed'), findsOneWidget);
      await t.tap(find.text('Try again'));
      await t.pumpAndSettle();
      expect(server.sent('PATCH /api/items/$itemId'), {
        'marketplaces': [
          {'accountId': accountId, 'enabled': true, 'priceCents': 2500},
        ],
      });
    });

    testWidgets('an item can be listed now, and shows it until it is live', (t) async {
      server
        ..on('GET /api/items/$itemId', detail([on(accountId, 'ebay', 'waiting', canListNow: true, waitsFor: 'turn')]))
        ..on('POST /api/items/$itemId/list-now', on(accountId, 'ebay', 'waiting', waitsFor: 'next'));
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      expect(find.text('Waiting to be listed'), findsOneWidget);
      server.on('GET /api/items/$itemId', detail([on(accountId, 'ebay', 'waiting', posting: true)]));
      await t.tap(find.text('List now'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/items/$itemId/list-now'), {'accountId': accountId});
      expect(find.text('Listing on eBay.'), findsOneWidget);
      expect(find.text('Listing now'), findsOneWidget);
      expect(find.text('List now'), findsNothing);

      server.on('GET /api/items/$itemId', detail([on(accountId, 'ebay', 'listed')], [listingJson()]));
      await t.pump(const Duration(seconds: 3));
      await t.pumpAndSettle();
      expect(find.text('Live'), findsOneWidget);
      expect(find.text('Listing now'), findsNothing);
    });

    testWidgets('one listing can be renewed from the item page', (t) async {
      final row = on(accountId, 'ebay', 'listed');
      server
        ..on('GET /api/accounts', [
          accountJson({
            'renew': {'automatic': false, 'perDay': 50, 'waiting': 0},
          }),
        ])
        ..on('GET /api/items/$itemId', detail([row], [listingJson()]))
        ..on('POST /api/items/bulk/renew', {'listings': 1});
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('Listing actions'));
      await t.pumpAndSettle();
      server.on(
        'GET /api/items/$itemId',
        detail(
          [row],
          [
            listingJson({'renewRequestedAt': '2026-12-20T12:00:00.000Z'}),
          ],
        ),
      );
      await t.tap(find.text('Renew'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/items/bulk/renew'), {
        'selection': {
          'ids': [itemId],
        },
        'listingIds': [listingJson()['id']],
      });
      expect(find.text('In line to be renewed.'), findsOneWidget);
      expect(find.text('Waiting to be renewed'), findsOneWidget);
    });

    testWidgets('an item says why it is not up yet', (t) async {
      final tomorrow = DateTime.now().add(const Duration(days: 1)).toUtc().toIso8601String();
      server
        ..on(
          'GET /api/items/$itemId',
          detail([
            on(accountId, 'ebay', 'waiting', waitsFor: 'photos'),
            on(facebookId, 'facebook', 'off', canListNow: true),
          ]),
        )
        ..on(
          'POST /api/items/$itemId/list-now',
          on(facebookId, 'facebook', 'waiting', waitsFor: 'hours', waitsUntil: tomorrow),
        );
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      expect(find.text('Its photos are still downloading'), findsOneWidget);
      expect(find.text('Not listed'), findsOneWidget);
      await t.tap(find.text('List now'));
      await t.pumpAndSettle();
      expect(find.textContaining('Goes up after '), findsOneWidget);
    });

    testWidgets('marking things sold elsewhere is offered where the worker can, and can be switched on', (t) async {
      server
        ..on('GET /api/accounts', [
          accountJson({
            'marketplace': 'facebook',
            'takeDown': {'enabled': false, 'perDay': 20, 'hides': false},
          }),
        ])
        ..on('PATCH /api/accounts/$accountId', accountJson());
      await t.pumpApp(server, size: const Size(1200, 2000));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      await pick(t, 'Mark sold when sold elsewhere', 'Up to 20 a day');
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'];
      expect(settings, allOf(containsPair('takeDown', true), containsPair('delistsPerDay', 20)));
    });

    testWidgets('saving sends only the Facebook defaults someone changed', (t) async {
      server
        ..on('GET /api/accounts', [
          accountJson({
            'marketplace': 'facebook',
            'takeDown': {'enabled': true, 'perDay': 20, 'hides': false},
          }),
        ])
        ..on('PATCH /api/accounts/$accountId', accountJson());
      await t.pumpApp(server, size: const Size(1200, 2000));
      Future<Map<String, Object?>> save(Future<void> Function() change) async {
        await t.tap(find.text('Marketplaces').first);
        await t.pumpAndSettle();
        await t.tap(find.text('Settings').first);
        await t.pumpAndSettle();
        await change();
        await t.pumpAndSettle();
        await t.tap(find.text('Save'));
        await t.pumpAndSettle();
        return (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map<String, Object?>;
      }

      final untouched = await save(() async => expect(find.text('Every hour'), findsOneWidget));
      for (final key in ['takeDown', 'salesPollMinutes', 'quietHours']) {
        expect(untouched, isNot(contains(key)));
      }
      final changed = await save(() async {
        await pick(t, 'Mark sold when sold elsewhere', 'Off');
        await t.tap(find.widgetWithText(SwitchListTile, 'Pause overnight'));
        await t.tap(find.text('Every hour'));
        await t.pumpAndSettle();
        await t.tap(find.text('Every 2 hours').last);
      });
      expect(changed, allOf(containsPair('takeDown', false), containsPair('salesPollMinutes', 120)));
      expect(changed, containsPair('quietHours', null));
    });

    testWidgets('says so when nothing looks for sales, and which marketplace it is', (t) async {
      final account = accountJson({'marketplace': 'facebook', 'label': 'Sam', 'workerOnline': false});
      server.on('GET /api/accounts', [account]);
      await t.pumpApp(server, size: const Size(1200, 1600));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.text('Facebook · Sam'), findsOneWidget);
      expect(find.text('Not checking sales'), findsOneWidget);
      expect(find.text('Connected'), findsNothing);
      expect(find.text('See workers'), findsOneWidget);

      server.on('GET /api/accounts', [
        {...account, 'workerOnline': true},
      ]);
      await t.pump(const Duration(seconds: 10));
      await t.pumpAndSettle();
      expect(find.text('Connected'), findsOneWidget);
    });

    testWidgets('shows how far copying the details is, and lets people set the pace', (t) async {
      final account = accountJson({
        'marketplace': 'facebook',
        'label': "Robin's Facebook",
        'detailsPerDay': 100,
        'importProgress': {
          'importing': false,
          'unconfirmed': false,
          'canImport': false,
          'running': false,
          'scanned': 3000,
          'listingsPerDay': 500,
          'nextAt': null,
          'finishAt': null,
          'photosLeft': 0,
          'photosDoneAt': null,
          'detailsLeft': 2250,
          'detailsRead': 750,
          'detailsDoneAt': DateTime.now().add(const Duration(days: 1)).toUtc().toIso8601String(),
          'detailsRunning': false,
        },
      });
      server
        ..on('GET /api/accounts', [account])
        ..on('GET /api/workers', <Object?>[])
        ..on('PATCH /api/accounts/$accountId', account);
      await t.pumpApp(server, size: const Size(1200, 2000));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.text('Details copied: 750 of 3,000 listings'), findsOneWidget);
      expect(t.widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator)).value, 0.25);
      expect(find.text('Done tomorrow, up to 100 a day'), findsOneWidget);
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      await pick(t, 'Copy descriptions and photos', 'Off');
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'];
      expect(settings, containsPair('detailsPerDay', 0));
    });

    testWidgets('each account has settings of its own', (t) async {
      server.on('PATCH /api/accounts/$accountId', accountJson());
      await t.pumpApp(server, size: const Size(1200, 2000));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      // Explanations open with a tap on their "i", and leave the switch next to them alone.
      final tips = find.byType(InfoTip);
      final about = find.text('Automatically: new and imported items');
      expect(about, findsNothing);
      await t.tap(find.descendant(of: menu('List items on eBay'), matching: tips));
      await t.pumpAndSettle();
      expect(about, findsOneWidget);
      await t.tapAt(const Offset(5, 5));
      await t.pumpAndSettle();
      expect(about, findsNothing);
      // A mouse only has to point at it.
      final mouse = await t.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      await mouse.moveTo(
        t.getCenter(find.descendant(of: find.widgetWithText(TextFormField, 'Markup %'), matching: tips)),
      );
      await t.pumpAndSettle();
      expect(find.text(r'A $20 item costs $23 here'), findsOneWidget);
      await mouse.moveTo(
        t.getCenter(find.descendant(of: find.widgetWithText(TextFormField, 'Maximum listings a day'), matching: tips)),
      );
      await t.pumpAndSettle();
      expect(find.text('About one every 1 h 12 min'), findsOneWidget);
      await mouse.removePointer();
      await enter(t, 'Markup %', '12.5');
      await enter(t, 'Maximum listings a day', '0');
      await pick(t, 'List items on eBay', 'Only items I pick');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      expect(find.text('Enter a whole number from 1 to 250'), findsOneWidget);
      await enter(t, 'Maximum listings a day', '24');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map<String, Object?>;
      expect(settings, containsPair('markupPercent', 12.5));
      expect(settings, containsPair('autoList', false));
      expect(settings, containsPair('listFromOthers', false));
      expect(settings, containsPair('postsPerDay', 24));
      expect(settings, containsPair('postHours', {'from': 9, 'to': 21}));
      expect(find.text('Settings saved.'), findsOneWidget);
    });

    testWidgets('listing automatically asks before items from other marketplaces go up', (t) async {
      final account = accountJson({
        'posting': postingJson({'autoList': false, 'onForNewItems': false, 'fromOthers': 1000}),
      });
      server
        ..on('GET /api/accounts', [account])
        ..on('PATCH /api/accounts/$accountId', account);
      Future<void> save() async {
        await t.tap(find.widgetWithText(FilledButton, 'Save'));
        await t.pumpAndSettle();
      }

      Future<void> open() async {
        await t.tap(find.text('Settings').first);
        await t.pumpAndSettle();
        await pick(t, 'List items on eBay', 'Automatically');
      }

      Map<String, Object?> sent() =>
          (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map<String, Object?>;

      await t.pumpApp(server, size: const Size(1200, 2000));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await open();
      await save();
      expect(find.text('List 1,000 items from other marketplaces?'), findsOneWidget);
      expect(find.textContaining('up to 10 a day for about 100 days'), findsOneWidget);
      // Closing the question saves nothing.
      await t.tapAt(const Offset(5, 5));
      await t.pumpAndSettle();
      expect(server.calls.where((c) => c.method == 'PATCH'), isEmpty);
      await save();
      await t.tap(find.text('Only new items'));
      await t.pumpAndSettle();
      expect(sent(), containsPair('autoList', true));
      expect(sent(), containsPair('listFromOthers', false));

      // Agreeing beforehand, it doesn't ask again.
      await open();
      await t.tap(find.text('List them'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(FilledButton, 'List them'));
      await t.pumpAndSettle();
      expect(find.text('1,000 items from other marketplaces will be listed too'), findsOneWidget);
      await save();
      expect(sent(), containsPair('listFromOthers', true));
    });

    const form = {
      'details': {
        'categoryId': '63862',
        'categoryName': 'Clothing > Women > Coats',
        'conditionId': '3000',
        'aspects': {
          'Brand': ['Pendleton'],
          'Color': ['Blue'],
        },
      },
      'missing': ['Size Type'],
      'conditions': [
        {'id': '1000', 'name': 'New with tags'},
        {'id': '3000', 'name': 'Pre-owned'},
      ],
      'aspects': [
        {
          'name': 'Brand',
          'required': true,
          'multiple': false,
          'freeText': true,
          'maxLength': 65,
          'values': ['Pendleton'],
        },
        {
          'name': 'Size Type',
          'required': true,
          'multiple': false,
          'freeText': false,
          'maxLength': 65,
          'values': ['Regular', 'Plus'],
        },
        {
          'name': 'Color',
          'required': false,
          'multiple': true,
          'freeText': true,
          'maxLength': 65,
          'values': ['Blue', 'Gray'],
        },
      ],
    };

    testWidgets('eBay asks for its details, with what is known already filled in', (t) async {
      server
        ..on('POST /api/marketplaces/ebay/prepare', form)
        ..on('GET /api/marketplaces/ebay/categories', [
          {'id': '9355', 'name': 'Capes', 'path': 'Clothing > Women'},
        ])
        ..on('POST /api/items', itemJson())
        ..on('GET /api/items/$itemId', detail());
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Coat');
      await enter(t, 'Brand', 'Pendleton');
      await t.tap(find.text('eBay details'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/marketplaces/ebay/prepare'), containsPair('brand', 'Pendleton'));
      expect(find.text('Coats'), findsOneWidget);
      expect(find.text('Pre-owned'), findsOneWidget);

      await enter(t, 'Size Type', 'Tall');
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      expect(find.textContaining("isn't one of eBay's choices"), findsOneWidget);
      await enter(t, 'Size Type', '');
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      expect(find.text('eBay still needs Size Type'), findsOneWidget);

      await t.tap(find.text('eBay details'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(TextFormField, 'Size Type'));
      await enter(t, 'Size Type', 'reg');
      await t.pumpAndSettle();
      await t.tap(find.text('Regular'));
      await t.pumpAndSettle();
      await t.tap(find.text('More details'));
      await t.pumpAndSettle();
      await enter(t, 'Color', '');
      await enter(t, 'Pounds', '2');
      await enter(t, 'Ounces', '8');
      await t.tap(find.text('Change'));
      await t.pumpAndSettle();
      // What eBay has for the title, before anyone types.
      expect(find.text('Capes'), findsOneWidget);
      expect(find.text('Clothing > Women'), findsWidgets);
      await t.enterText(find.widgetWithIcon(TextField, Icons.search).last, 'cape');
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('Clear search'));
      await t.pumpAndSettle();
      expect(find.text('Capes'), findsOneWidget);
      await t.tap(find.byTooltip('Close'));
      await t.pumpAndSettle();
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      expect(find.text('Coats'), findsOneWidget);

      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect(((server.sent('POST /api/items')! as Map)['marketplaces'] as List).first, {
        'accountId': accountId,
        'enabled': true,
        'priceCents': null,
        'details': {
          'categoryId': '63862',
          'categoryName': 'Clothing > Women > Coats',
          'conditionId': '3000',
          'aspects': {
            'Brand': ['Pendleton'],
            'Size Type': ['Regular'],
            'Color': <String>[],
          },
          'weightOz': 40,
        },
      });
    });

    testWidgets('the AI answers what eBay asks, and marks what is only a guess', (t) async {
      final empty = {
        ...form,
        'details': <String, Object?>{'categoryId': '63862', 'categoryName': 'Coats'},
      };
      server
        ..on('GET /api/ai', {'draft': true, 'autoDraft': false, 'search': true, 'adapt': true})
        ..on('POST /api/marketplaces/ebay/prepare', empty)
        ..on('POST /api/marketplaces/ebay/fill', {
          ...form,
          'missing': <String>[],
          'details': {
            'categoryId': '63862',
            'categoryName': 'Coats',
            'conditionId': '3000',
            'aspects': {
              'Brand': ['Pendleton'],
              'Size Type': ['Regular'],
            },
            'weightOz': 39,
            'suggested': ['Brand', 'Size Type', 'weight'],
            'check': ['Brand'],
            'aiFilled': true,
          },
        })
        ..on('GET /api/items/$itemId', detail())
        ..on('POST /api/items', itemJson());
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Coat');
      await t.tap(find.text('eBay details'));
      await t.pumpAndSettle();
      expect(find.widgetWithText(TextFormField, 'Regular'), findsOneWidget);
      expect(find.text('Just a guess. Please check.'), findsOneWidget);
      expect(find.text('Estimated'), findsOneWidget);
      await t.enterText(find.widgetWithText(TextFormField, 'Brand').last, 'Woolrich');
      await enter(t, 'Ounces', '9');
      await t.pumpAndSettle();
      expect(find.text('Just a guess. Please check.'), findsNothing);
      expect(find.text('Estimated'), findsNothing);
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      final sent = ((server.sent('POST /api/items')! as Map)['marketplaces'] as List).first as Map;
      expect(sent['details'], {
        'categoryId': '63862',
        'categoryName': 'Coats',
        'conditionId': '3000',
        'aspects': {
          'Brand': ['Woolrich'],
          'Size Type': ['Regular'],
        },
        'weightOz': 41,
        'aiFilled': true,
      });
    });

    testWidgets('Facebook asks for a category and condition, once it can be listed on', (t) async {
      Map<String, Object?> facebook(bool canList) => accountJson({
        'id': facebookId,
        'marketplace': 'facebook',
        'label': 'Facebook: Robin',
        'posting': postingJson({'canList': canList, 'hold': 'check', 'waiting': 2}),
      });
      server
        ..on('GET /api/accounts', [facebook(false)])
        ..on('POST /api/marketplaces/facebook/prepare', {
          'details': {'categoryId': 'Furniture', 'categoryName': 'Furniture'},
          'missing': ['a condition'],
          'fields': [
            for (final (id, label, options, needs) in [
              ('category', 'Category', ['Furniture', 'Household'], null),
              ('condition', 'Condition', ['New', 'Used - Good'], 'a condition'),
            ])
              {
                'id': id,
                'label': label,
                'options': [
                  for (final o in options) {'id': o, 'name': o},
                ],
                'needs': ?needs,
              },
          ],
        })
        ..on('POST /api/items', itemJson())
        ..on('GET /api/items/$itemId', detail());
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.textContaining('Listing is on hold'), findsOneWidget);
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      expect(find.text('List items on Facebook'), findsNothing);
      await t.tap(find.text('Items').first);
      await t.pumpAndSettle();
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      expect(find.text('Facebook details'), findsNothing);

      server.on('GET /api/accounts', [facebook(true)]);
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Add item'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Oak table');
      await t.tap(find.text('Facebook details'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/marketplaces/facebook/prepare'), containsPair('title', 'Oak table'));
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      expect(find.text('Facebook still needs a condition'), findsOneWidget);
      await t.tap(find.text('Facebook details'));
      await t.pumpAndSettle();
      await t.tap(find.text('Condition on Facebook'));
      await t.pumpAndSettle();
      await t.tap(find.text('Used - Good').last);
      await t.pumpAndSettle();
      await t.tap(find.text('Done'));
      await t.pumpAndSettle();
      expect(find.text('Furniture'), findsOneWidget);
      await t.tap(find.widgetWithText(FilledButton, 'Add item'));
      await t.pumpAndSettle();
      expect((server.sent('POST /api/items')! as Map)['marketplaces'], [
        {
          'accountId': facebookId,
          'enabled': true,
          'priceCents': null,
          'details': {'categoryId': 'Furniture', 'categoryName': 'Furniture', 'conditionId': 'Used - Good'},
        },
      ]);
    });

    testWidgets('connecting eBay leads on to the policies it still needs', (t) async {
      const launcher = MethodChannel('plugins.flutter.io/url_launcher');
      t.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, (_) async => true);
      addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(launcher, null));
      final account = accountJson({
        'posting': postingJson({'hold': 'setup'}),
      });
      server
        ..on('GET /api/accounts', <Object>[])
        ..on('POST /api/marketplaces/ebay/connect', {
          'authorizeUrl': 'https://ebay.test/sign-in',
          'state': 's',
          'expiresAt': '2030-01-01T00:00:00Z',
        })
        ..on('POST /api/marketplaces/ebay/oauth/complete', account)
        ..on('GET /api/accounts/$accountId/ebay-policies', policiesJson({'available': false}));
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Connect').first);
      await t.pumpAndSettle();
      await t.tap(find.text('Sign in on eBay'));
      await t.pumpAndSettle();
      await t.enterText(find.byType(TextField).last, 'https://ebay.test/thanks?code=1');
      server.on('GET /api/accounts', [account]);
      await t.tap(find.text('Finish'));
      await t.pumpAndSettle();
      expect(find.textContaining('Now choose your business policies'), findsOneWidget);
      expect(find.textContaining('Your first policy switches on business policies'), findsOneWidget);
    });

    testWidgets('other settings save before the eBay policies are chosen', (t) async {
      server
        ..on('PATCH /api/accounts/$accountId', accountJson())
        ..on(
          'GET /api/accounts/$accountId/ebay-policies',
          policiesJson({
            'shipping': [
              {'id': '1', 'name': 'USPS Ground'},
              {'id': '2', 'name': 'Freight'},
            ],
            'payment': [
              {'id': '3', 'name': 'Pay now'},
            ],
            'returns': [
              {'id': '4', 'name': '30 days'},
            ],
          }),
        );
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      expect(find.text('Shipping policy'), findsOneWidget);
      await enter(t, 'Markup %', '10');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map;
      expect(settings, containsPair('markupPercent', 10));
      expect(settings['ebay'], isNull);
    });

    testWidgets('adds a ready-made eBay policy, and changes one', (t) async {
      const service = {'code': 'GA', 'name': 'USPS Ground Advantage', 'flat': true, 'calculated': true};
      Map<String, Object?> shipping(String cost, [int? cents]) => {
        'cost': cost,
        'service': 'GA',
        'priceCents': cents,
        'handlingDays': 2,
      };
      server
        ..on('PATCH /api/accounts/$accountId', accountJson())
        ..on(
          'GET /api/accounts/$accountId/ebay-policies',
          policiesJson({
            'services': [service],
            'suggestions': {
              'shipping': [
                {'name': 'Flat rate', 'shipping': shipping('flat')},
              ],
              'payment': <Object>[],
              'returns': <Object>[],
            },
            'payment': [
              {'id': '3', 'name': 'Cars'},
            ],
            'returns': [
              {
                'id': '4',
                'name': 'Mine',
                'returns': {'days': 30, 'paidBy': 'buyer'},
              },
            ],
          }),
        )
        ..on('POST /api/accounts/$accountId/ebay-policies', {
          'id': '9',
          'name': 'Flat rate',
          'shipping': shipping('flat', 699),
        })
        ..on('PUT /api/accounts/$accountId/ebay-policies/4', {
          'id': '4',
          'name': 'Mine',
          'returns': {'days': 60, 'paidBy': 'buyer'},
        });
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      // OpenVend doesn't know what this one says.
      expect(find.byTooltip('Change on eBay'), findsOneWidget);
      expect(find.text('30 days, buyer pays to send it back'), findsOneWidget);

      await pick(t, 'Shipping policy', 'Flat rate');
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(() => server.sent('POST /api/accounts/$accountId/ebay-policies'), throwsStateError);
      await pick(t, 'Shipping policy', 'Flat rate');
      await t.tap(find.text('Add to eBay'));
      await t.pumpAndSettle();
      expect(find.text('Enter shipping price'), findsOneWidget);
      await enter(t, 'Shipping price', '6.99');
      await t.tap(find.text('Add to eBay'));
      await t.pumpAndSettle();
      expect(server.sent('POST /api/accounts/$accountId/ebay-policies'), {
        'name': 'Flat rate',
        'shipping': shipping('flat', 699),
      });
      expect(find.text(r'Buyer pays $6.99, USPS Ground Advantage, sent within 2 business days'), findsOneWidget);

      await t.tap(find.byTooltip('Change return policy'));
      await t.pumpAndSettle();
      expect(find.textContaining('Live eBay listings'), findsOneWidget);
      await pick(t, 'Returns', 'Within 60 days');
      await t.tap(find.text('Save on eBay'));
      await t.pumpAndSettle();
      expect(server.sent('PUT /api/accounts/$accountId/ebay-policies/4'), {
        'before': {
          'name': 'Mine',
          'returns': {'days': 30, 'paidBy': 'buyer'},
        },
        'after': {
          'name': 'Mine',
          'returns': {'days': 60, 'paidBy': 'buyer'},
        },
      });
      expect(find.text('60 days, buyer pays to send it back'), findsOneWidget);

      await enter(t, 'ZIP code', '46201');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map;
      expect(settings['ebay'], {
        'shippingPolicyId': '9',
        'paymentPolicyId': '3',
        'returnPolicyId': '4',
        'postalCode': '46201',
      });
    });

    testWidgets('switched off, eBay asks for its policies once someone switches it on', (t) async {
      final account = accountJson({
        'posting': postingJson({'listItems': false, 'hold': 'off', 'waiting': 3, 'incomplete': 2}),
      });
      server
        ..on('GET /api/accounts', [account])
        ..on('PATCH /api/accounts/$accountId', account)
        ..on(
          'GET /api/accounts/$accountId/ebay-policies',
          policiesJson({
            'shipping': [
              {'id': '1', 'name': 'USPS Ground'},
              {'id': '2', 'name': 'Freight'},
            ],
            'payment': [
              {'id': '3', 'name': 'Pay now'},
            ],
            'returns': [
              {'id': '4', 'name': '30 days'},
            ],
          }),
        );
      await t.pumpApp(server, size: const Size(1200, 2400));
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.textContaining('Listing is off in the settings'), findsOneWidget);
      expect(find.textContaining('2 items need a price'), findsOneWidget);
      await t.tap(find.text('Settings').first);
      await t.pumpAndSettle();
      expect(find.text('Shipping policy'), findsNothing);
      await pick(t, 'List items on eBay', 'Automatically');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      expect(find.text('Choose one'), findsOneWidget);
      await t.tap(find.text('Shipping policy'));
      await t.pumpAndSettle();
      await t.tap(find.text('USPS Ground').last);
      await t.pumpAndSettle();
      await enter(t, 'ZIP code', '46201');
      await t.tap(find.widgetWithText(FilledButton, 'Save'));
      await t.pumpAndSettle();
      final settings = (server.sent('PATCH /api/accounts/$accountId')! as Map)['settings'] as Map<String, Object?>;
      expect(settings, containsPair('listItems', true));
      expect(
        settings,
        containsPair('ebay', {
          'shippingPolicyId': '1',
          'paymentPolicyId': '3',
          'returnPolicyId': '4',
          'postalCode': '46201',
        }),
      );
    });
  });

  group('AI features', () {
    const photoId = '00000000-0000-4000-8000-0000000000e1';
    const draft = {
      'title': 'Pendleton Wool Blanket Striped',
      'description': 'Striped wool blanket.',
      'brand': 'Pendleton',
      'size': null,
      'condition': null,
      'category': 'Home > Blankets',
      'tags': ['wool', 'winter'],
      'check': ['How large is it?'],
    };
    const on = {'draft': true, 'autoDraft': true, 'search': true, 'adapt': true};
    Map<String, Object?> settings([Map<String, Object?> changes = const {}]) => {
      'provider': 'custom',
      'baseUrl': 'http://192.168.1.60:11434/v1',
      'model': 'qwen',
      'hasKey': false,
      'headers': <Object?>[],
      'autoDraft': true,
      'smartSearch': true,
      'autoFill': true,
      'readsPhotos': true,
      ...changes,
    };

    Future<void> editItem(WidgetTester t) async {
      server.on('GET /api/items/$itemId', {
        ...itemJson({'brand': null}),
        'photos': [
          {
            'id': photoId,
            'url': '/api/photos/$photoId/file',
            'sourceUrl': null,
            'position': 0,
            'itemId': itemId,
            'contentType': 'image/jpeg',
            'bytes': 1,
            'issues': ['dark', 'blurry'],
          },
        ],
        'listings': <Object?>[],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
      });
      await t.pumpApp(server);
      await t.tap(find.text('Wool blanket'));
      await t.pumpAndSettle();
      await t.tap(find.widgetWithText(OutlinedButton, 'Edit'));
      await t.pumpAndSettle();
    }

    String field(WidgetTester t, String label) =>
        t.widget<TextFormField>(find.widgetWithText(TextFormField, label)).controller!.text;

    testWidgets('are out of sight until an admin connects a model', (t) async {
      await editItem(t);
      expect(find.text('Suggest details from the photos'), findsNothing);
      // Checking photos takes no AI.
      expect(find.text('Dark, blurry'), findsOneWidget);
    });

    testWidgets('fill in what is empty and leave what was typed', (t) async {
      server
        ..on('GET /api/ai', on)
        ..on('POST /api/ai/draft', draft);
      await editItem(t);
      await t.enterText(find.widgetWithText(TextField, 'Tags'), 'shelf');
      await t.tap(find.text('Suggest details from the photos'));
      await t.pumpAndSettle();

      final form = server.calls.lastWhere((c) => c.path == '/api/ai/draft').data as FormData;
      expect(Map.fromEntries(form.fields), {'photo1': photoId, 'note': 'title: Wool blanket'});
      expect(field(t, 'Title'), 'Wool blanket');
      expect(field(t, 'Description'), 'Striped wool blanket.');
      expect(field(t, 'Brand'), 'Pendleton');
      expect(find.text('wool'), findsOneWidget);
      expect(find.text('shelf'), findsWidgets);
      expect(find.text('How large is it?'), findsOneWidget);

      await t.tap(find.text('Use'));
      await t.pumpAndSettle();
      expect(field(t, 'Title'), 'Pendleton Wool Blanket Striped');

      await enter(t, 'Brand', 'Faribault');
      await t.tap(find.text('Remove suggestions'));
      await t.pumpAndSettle();
      expect(field(t, 'Description'), '');
      expect(field(t, 'Title'), 'Wool blanket');
      expect(field(t, 'Brand'), 'Faribault');
      expect(find.text('wool'), findsNothing);
    });

    testWidgets('say what went wrong, and the form still works', (t) async {
      server
        ..on('GET /api/ai', on)
        ..on('POST /api/ai/draft', {'error': 'ai', 'message': "The AI server didn't answer."}, status: 424);
      await editItem(t);
      await t.tap(find.text('Suggest details from the photos'));
      await t.pumpAndSettle();
      expect(find.text("The AI server didn't answer."), findsOneWidget);
      expect(field(t, 'Title'), 'Wool blanket');
    });

    testWidgets('turn a sentence into filters you can see and remove', (t) async {
      server
        ..on('GET /api/ai', on)
        ..on('POST /api/ai/search', {
          'q': 'coat|jacket',
          'status': 'active',
          'maxPriceCents': 5000,
          'marketplace': 'none',
          'minDays': 45,
          'sort': 'price_low',
        });
      await t.pumpApp(server);
      await t.tap(find.byTooltip('Search'));
      await t.pumpAndSettle();
      await enter(t, 'What you are looking for', 'old coats under 50');
      await t.tap(find.widgetWithText(FilledButton, 'Search'));
      await t.pumpAndSettle();
      Map<String, Object?> asked() => server.calls.lastWhere((c) => c.path == '/api/items').queryParameters;
      expect(asked(), containsPair('maxPriceCents', 5000));
      expect(asked(), containsPair('marketplace', 'none'));
      expect(asked(), containsPair('q', 'coat|jacket'));
      expect(find.text('coat|jacket'), findsOneWidget);
      expect(find.text('Lowest price'), findsOneWidget);
      expect(find.text('For sale 45 days or more'), findsOneWidget);

      await t.tap(find.byTooltip('Filters'));
      await t.pumpAndSettle();
      expect(find.text('45 days or more'), findsOneWidget);
      await t.tap(find.text('Show items'));
      await t.pumpAndSettle();
      await t.tap(find.text('Clear filters'));
      await t.pumpAndSettle();
      expect(asked()['maxPriceCents'], isNull);
      expect(asked(), containsPair('q', 'coat|jacket'));
    });

    testWidgets('connect to a server at home', (t) async {
      server
        ..on('GET /api/ai/settings', <String, Object?>{})
        ..on('POST /api/ai/models', {
          'baseUrl': 'http://192.168.1.60:11434/v1',
          'models': [
            {'id': 'qwen', 'name': 'qwen'},
            {'id': 'other', 'name': 'other'},
          ],
        });
      await t.pumpApp(server);
      await t.tap(find.text('AI features'));
      await t.pumpAndSettle();
      await t.tap(find.text('Connect'));
      await t.pumpAndSettle();
      await t.tap(find.text('Next'));
      await t.pumpAndSettle();
      expect(find.text('Enter API key'), findsOneWidget);

      await t.tap(find.text('Your own server'));
      await t.pumpAndSettle();
      await enter(t, 'Address', '192.168.1.60:11434');
      await t.tap(find.text('Next'));
      await t.pumpAndSettle();
      expect(find.text('Start with http:// or https://'), findsOneWidget);
      await enter(t, 'Address', 'http://192.168.1.60:11434');
      await t.tap(find.text('Next'));
      await t.pumpAndSettle();
      expect(find.text('Pick a model'), findsOneWidget);
      server
        ..on('PUT /api/ai/settings', settings({'readsPhotos': null}))
        ..on('GET /api/ai/settings', {'settings': settings()})
        ..on('POST /api/ai/check', {'readsPhotos': true});
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect(server.sent('PUT /api/ai/settings'), {
        'provider': 'custom',
        'baseUrl': 'http://192.168.1.60:11434/v1',
        'headers': <Object?>[],
        'model': 'qwen',
        'autoDraft': true,
        'smartSearch': true,
      });
      expect(find.textContaining('go to http://192.168.1.60:11434/v1'), findsOneWidget);
    });

    testWidgets('extra headers for a server behind a proxy', (t) async {
      final connected = settings({
        'headers': ['X-Id', 'X-Secret'],
      });
      server
        ..on('GET /api/ai/settings', {'settings': connected})
        ..on('POST /api/ai/models', {
          'baseUrl': 'http://192.168.1.60:11434/v1',
          'models': [
            {'id': 'qwen', 'name': 'qwen'},
          ],
        })
        ..on('PUT /api/ai/settings', connected)
        ..on('POST /api/ai/check', {'readsPhotos': true});
      await t.pumpApp(server);
      await t.tap(find.text('AI features'));
      await t.pumpAndSettle();
      await t.tap(find.text('Edit'));
      await t.pumpAndSettle();

      // One is saved and stays, one goes, one is new.
      await t.ensureVisible(find.byTooltip('Remove this header').last);
      await t.tap(find.byTooltip('Remove this header').last);
      await t.pumpAndSettle();
      await t.ensureVisible(find.text('Add a header'));
      await t.tap(find.text('Add a header'));
      await t.pumpAndSettle();
      await t.tap(find.text('Next'));
      await t.pumpAndSettle();
      expect(find.text('Enter header'), findsOneWidget);
      expect(find.text('Enter value'), findsOneWidget);
      await t.enterText(find.widgetWithText(TextFormField, 'Header').last, 'X-New');
      await t.enterText(find.widgetWithText(TextFormField, 'Value').last, 'hush');
      await t.tap(find.text('Next'));
      await t.pumpAndSettle();
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect((server.sent('PUT /api/ai/settings')! as Map)['headers'], [
        {'name': 'X-Id'},
        {'name': 'X-New', 'value': 'hush'},
      ]);
    });
  });

  testWidgets('new items can number themselves, without AI', (t) async {
    server.on('GET /api/sku-settings', {'prefix': 'OV-', 'automatic': true, 'next': 'OV-0002'});
    await t.pumpApp(server);
    await t.tap(find.text('Add item'));
    await t.pumpAndSettle();
    expect(find.text('OV-0002'), findsOneWidget);
    await t.tap(find.byTooltip('Use the next number, OV-0002'));
    await t.pumpAndSettle();
    expect(find.byWidgetPredicate((w) => w is EditableText && w.controller.text == 'OV-0002'), findsOneWidget);
  });

  testWidgets('marking an item sold says how many listings come down', (t) async {
    server
      ..on('GET /api/items/$itemId', {
        ...itemJson(),
        'photos': <Object?>[],
        'listings': [listingJson()],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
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
    expect(find.text('Marked sold. Taking down 1 listing.'), findsOneWidget);
  });

  testWidgets('lists ask for small photos', (t) async {
    server.on('GET /api/items', {
      'total': 1,
      'similar': false,
      'items': [
        {...itemJson(), 'coverPhotoUrl': '/api/photos/p1/file', 'listings': <Object?>[]},
      ],
    });
    await t.pumpApp(server);
    // The same address on every platform; only phones shrink it further.
    final image = t.widget<Image>(find.byType(Image).first).image;
    final photo = (image is ResizeImage ? image.imageProvider : image) as StoredPhoto;
    expect('${photo.uri}', endsWith('/api/photos/p1/file?size=small'));
  });

  group('a long list', () {
    late List<String> all;
    late List<Map<String, Object?>> asked;
    setUp(() {
      all = [for (var i = 0; i < 5000; i++) 'Item $i'];
      asked = [];
      server.routes['GET /api/items'] = (r) {
        asked.add(r.queryParameters);
        return (
          200,
          {
            'total': all.length,
            'similar': false,
            'items': [
              for (final title in all.skip(r.queryParameters['offset'] as int).take(r.queryParameters['limit'] as int))
                {
                  ...itemJson({'id': 'id of $title', 'title': title}),
                  'coverPhotoUrl': null,
                  'listings': <Object?>[],
                },
            ],
          },
        );
      };
    });
    const phone = Size(390, 844);
    ScrollPosition scroll(WidgetTester t) => t
        .state<ScrollableState>(
          find.descendant(of: find.byType(CustomScrollView), matching: find.byType(Scrollable)).first,
        )
        .position;
    Future<void> settle(WidgetTester t) async {
      await t.pump();
      // The wait before loading, then the answer.
      for (var i = 0; i < 4; i++) {
        await t.pump(const Duration(milliseconds: 60));
      }
      await t.pumpAndSettle();
    }

    testWidgets('jumps anywhere, and loads only what is there', (t) async {
      await t.pumpApp(server, size: phone);
      expect(find.text('5,000 items'), findsOneWidget);
      expect(asked, hasLength(1));
      asked.clear();
      scroll(t).jumpTo(3000 * 89);
      await t.pump();
      expect(find.byType(ItemPlaceholder), findsWidgets);
      expect(asked, isEmpty);
      await settle(t);
      expect(find.byType(ItemPlaceholder), findsNothing);
      expect(asked, hasLength(1));
      expect(asked.single['limit'], lessThanOrEqualTo(180));
      expect(find.textContaining('Item 29'), findsWidgets);
    });

    testWidgets('keeps no more than a few pages', (t) async {
      await t.pumpApp(server, size: phone);
      final container = ProviderScope.containerOf(t.element(find.byType(Scaffold).first));
      for (var row = 0; row < 4000; row += 200) {
        scroll(t).jumpTo(row * 89);
        await settle(t);
      }
      final window = container.read(itemsProvider(container.read(itemsQueryProvider))).value!;
      expect(window.pages, hasLength(lessThanOrEqualTo(10)));
    });

    testWidgets('a refresh loads only what is on screen, and stays with it when others came in above', (t) async {
      await t.pumpApp(server, size: phone);
      scroll(t).jumpTo(1000 * 89 + 200);
      await settle(t);
      final title = t.widgetList<ItemRow>(find.byType(ItemRow)).elementAt(5).item.title;
      final before = t.getTopLeft(find.text(title));
      asked.clear();
      all = [for (var i = 0; i < 7; i++) 'New $i', ...all];
      refreshInventory(ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).invalidate);
      await settle(t);
      expect(asked, hasLength(1));
      expect(asked.single['limit'], lessThanOrEqualTo(180));
      expect(t.getTopLeft(find.text(title)), before);
    });

    testWidgets('stays with it when more came in than it had loaded', (t) async {
      await t.pumpApp(server, size: phone);
      scroll(t).jumpTo(1000 * 89 + 200);
      await settle(t);
      final title = t.widgetList<ItemRow>(find.byType(ItemRow)).elementAt(5).item.title;
      all = [for (var i = 0; i < 400; i++) 'New $i', ...all];
      refreshInventory(ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).invalidate);
      await settle(t);
      await settle(t);
      expect(find.text(title), findsOneWidget);
    });

    testWidgets('stays with it when the window gets another width', (t) async {
      await t.pumpApp(server);
      scroll(t).jumpTo(11900);
      await settle(t);
      final title = t.widgetList<ItemCard>(find.byType(ItemCard)).elementAt(8).item.title;
      t.view.physicalSize = const Size(1700, 1400);
      await settle(t);
      expect(find.text(title), findsOneWidget);
    });

    testWidgets('tries a refresh again that failed', (t) async {
      await t.pumpApp(server, size: phone);
      final works = server.routes['GET /api/items']!;
      server.on('GET /api/items', {'error': 'internal', 'message': 'no'}, status: 500);
      refreshInventory(ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).invalidate);
      await settle(t);
      expect(find.text('Item 0'), findsOneWidget);
      all = ['New', ...all];
      server.routes['GET /api/items'] = works;
      await t.pump(const Duration(seconds: 5));
      await settle(t);
      expect(find.text('New'), findsOneWidget);
    });

    testWidgets('shrinks under someone at the end of it', (t) async {
      await t.pumpApp(server, size: phone);
      scroll(t).jumpTo(scroll(t).maxScrollExtent);
      await settle(t);
      expect(find.text('Item 4999'), findsOneWidget);
      all = all.sublist(0, 100);
      refreshInventory(ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).invalidate);
      await settle(t);
      await settle(t);
      expect(find.text('Item 99'), findsOneWidget);
    });

    testWidgets('another filter starts at the top', (t) async {
      await t.pumpApp(server);
      scroll(t).jumpTo(9000);
      await settle(t);
      final container = ProviderScope.containerOf(t.element(find.byType(Scaffold).first));
      container.read(itemsQueryProvider.notifier).setSort(ItemSort.oldest);
      await settle(t);
      expect(scroll(t).pixels, 0);
      expect(find.text('Item 0'), findsOneWidget);
    });

    testWidgets('can be rows or photos', (t) async {
      await t.pumpApp(server, size: phone);
      expect(find.byType(ItemRow), findsWidgets);
      scroll(t).jumpTo(1000 * 89);
      await settle(t);
      final first = t.widgetList<ItemRow>(find.byType(ItemRow)).elementAt(3).item.title;
      await t.tap(find.byTooltip('Filters'));
      await t.pumpAndSettle();
      await t.tap(find.text('Photos'));
      await t.pumpAndSettle();
      await t.tap(find.text('Show items'));
      await settle(t);
      expect(find.byType(ItemRow), findsNothing);
      expect(find.text(first), findsOneWidget);
    });

    testWidgets('fits large text', (t) async {
      t.platformDispatcher.textScaleFactorTestValue = 3;
      addTearDown(t.platformDispatcher.clearTextScaleFactorTestValue);
      all = [for (var i = 0; i < 100; i++) 'A hand painted ceramic vase with a very long title, number $i'];
      await t.pumpApp(server, size: phone);
      expect(t.takeException(), isNull);
    });

    testWidgets('one change loads it once, though the counts change too', (t) async {
      await t.pumpApp(server, size: phone);
      asked.clear();
      server.on(
        'GET /api/stats',
        statsJson({
          'itemsByStatus': {'active': 2},
        }),
      );
      final container = ProviderScope.containerOf(t.element(find.byType(Scaffold).first));
      refreshInventory(container.invalidate);
      await settle(t);
      expect(asked, hasLength(1));
      // Something the server found out by itself.
      server.on(
        'GET /api/stats',
        statsJson({
          'itemsByStatus': {'active': 3},
        }),
      );
      container.invalidate(statsProvider);
      await settle(t);
      expect(asked, hasLength(2));
      container.invalidate(statsProvider);
      await settle(t);
      expect(asked, hasLength(2));
    });
  });

  testWidgets('a worker token is shown once, for the chosen kind of worker', (t) async {
    server.on('GET /api/workers', <Object?>[]);
    await t.pumpApp(server);
    await t.tap(find.text('Workers'));
    await t.pumpAndSettle();
    await t.tap(find.text('Add worker'));
    await t.pumpAndSettle();
    expect(find.widgetWithText(TextFormField, 'Browser worker'), findsOneWidget);
    await t.tap(find.widgetWithText(RadioListTile<WorkerKind>, 'Browser extension'));
    await t.pumpAndSettle();
    // The suggested name follows the kind.
    expect(find.widgetWithText(TextFormField, 'Browser extension'), findsOneWidget);
    await enter(t, 'Name', 'laptop');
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

  group('connecting Facebook', () {
    final facebook = marketJson('facebook');
    final pending = accountJson({
      'marketplace': 'facebook',
      'label': "Sam's Facebook",
      'externalUserId': null,
      'status': 'needs_auth',
    });
    late FakeLive live;

    Future<void> connect(WidgetTester t, {Size size = const Size(1200, 1400), int atLeast = 800}) async {
      live = FakeLive();
      server
        ..on('GET /api/marketplaces', [facebook])
        ..on('GET /api/accounts', <Object?>[])
        ..on('GET /api/workers', <Object?>[])
        ..on('POST /api/accounts', pending);
      await t.pumpApp(server, live: live, size: size);
      if (size.width < 600) {
        await t.tap(find.text('More'));
        await t.pumpAndSettle();
      }
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      await t.tap(find.text('Connect'));
      await t.pumpAndSettle();
      expect(find.widgetWithText(TextFormField, "Sam's Facebook"), findsOneWidget);
      await t.tap(find.text('Continue'));
      for (var i = 0; i < 4; i++) {
        await t.pump(const Duration(milliseconds: 500));
      }
      expect(server.sent('POST /api/accounts'), {'marketplace': 'facebook', 'label': "Sam's Facebook"});
      expect(live.uris.single.path, '/api/accounts/$accountId/sign-in');
      expect(live.headers.single, {'Authorization': 'Bearer ovs_saved'});
      expect(int.parse(live.uris.single.queryParameters['width']!), greaterThan(atLeast));
    }

    testWidgets('fills in the name and signs in inside the app', (t) async {
      await connect(t);
      live.tell({'type': 'status', 'status': 'waiting_for_worker'});
      await t.pump();
      await t.pump();
      expect(find.text('docker compose up -d worker'), findsOneWidget);

      live.tell({'type': 'status', 'status': 'live'});
      final jpeg = await t.runAsync(() => picture(1000, 600));
      live.toApp.add(jpeg);
      // Decoding the picture takes real time.
      for (var i = 0; i < 40 && live.sent.isEmpty; i++) {
        await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
        await t.pump();
      }
      expect(live.sent, [
        {'type': 'ack'},
      ]);
      live.sent.clear();

      // The page is centered in the view. A click in its middle is a click in the page's middle.
      await t.tapAt(t.getCenter(find.bySemanticsLabel('Facebook sign-in page')), kind: PointerDeviceKind.mouse);
      await t.pump();
      final down = live.sent.map((m) => m['input']! as Map).firstWhere((i) => i['action'] == 'down');
      expect(down['x'], closeTo(500, 1));
      expect(down['y'], closeTo(300, 1));
      live.sent.clear();

      // Typing, a correction, and keys that aren't text.
      final field = find.descendant(of: find.byType(LiveBrowserView), matching: find.byType(TextField));
      final before = t.widget<TextField>(field.first).controller!.text;
      t.testTextInput.updateEditingValue(TextEditingValue(text: '${before}sam!'));
      t.testTextInput.updateEditingValue(TextEditingValue(text: '${before}sa'));
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(live.sent.map((m) => m['input']), [
        {'type': 'text', 'text': 'sam!'},
        {'type': 'key', 'key': 'Backspace', 'modifiers': <Object?>[]},
        {'type': 'key', 'key': 'Backspace', 'modifiers': <Object?>[]},
        {'type': 'key', 'key': 'Enter', 'modifiers': <Object?>[]},
      ]);

      // A dropped connection picks up where it was.
      await live.drop();
      await t.pump(const Duration(seconds: 2));
      expect(live.uris, hasLength(2));

      server.on('GET /api/accounts', [
        {...pending, 'status': 'connected', 'externalUserId': '1000123'},
      ]);
      live.tell({'type': 'signed_in'});
      await t.pumpAndSettle();
      expect(find.byType(LiveBrowserView), findsNothing);
      expect(find.text("Sam's Facebook is connected. Importing its listings."), findsOneWidget);
      expect(find.text('Connected'), findsOneWidget);
    });

    group('on a phone', () {
      Finder page() => find.bySemanticsLabel('Facebook sign-in page');
      List<Object?> inputs() => [
        for (final m in live.sent)
          if (m['type'] == 'input') m['input'],
      ];

      Future<void> open(WidgetTester t) async {
        await connect(t, size: const Size(390, 844), atLeast: 300);
        live.tell({'type': 'status', 'status': 'live'});
        live.toApp.add(await t.runAsync(() => picture(500, 900)));
        for (var i = 0; i < 40 && live.sent.isEmpty; i++) {
          await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
          await t.pump();
        }
        // The bar below the page takes its room.
        await t.pump(const Duration(seconds: 1));
        live.sent.clear();
      }

      void clipboard(WidgetTester t, Object? Function() read) {
        t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          (call) async => call.method == 'Clipboard.getData' ? read() : null,
        );
        addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
      }

      testWidgets('pastes with the button, or by pressing long on the page', (t) async {
        await open(t);
        Object? copied = {'text': ' hunter2\n'};
        clipboard(t, () => copied);
        await t.tap(find.text('Paste'));
        await t.pump();
        expect(inputs(), [
          {'type': 'text', 'text': 'hunter2'},
        ]);
        live.sent.clear();

        await t.longPressAt(t.getCenter(page()));
        await t.pump();
        expect(inputs(), isEmpty, reason: 'pressing long is not a click');
        await t.tap(find.descendant(of: find.byType(AdaptiveTextSelectionToolbar), matching: find.text('Paste')));
        await t.pump();
        expect(inputs().map((i) => (i! as Map)['action'] ?? (i as Map)['text']), ['down', 'up', 'hunter2']);
        expect(find.text('Select all'), findsNothing);
        live.sent.clear();

        // After "Select all", pasting replaces: no click, which would undo it.
        Future<void> menu(String action) async {
          await t.longPressAt(t.getCenter(page()));
          await t.pump();
          await t.tap(find.descendant(of: find.byType(AdaptiveTextSelectionToolbar), matching: find.text(action)));
          await t.pump();
        }

        await menu('Select all');
        live.sent.clear();
        await menu('Paste');
        expect(inputs(), [
          {'type': 'text', 'text': 'hunter2'},
        ]);
        live.sent.clear();

        // Without a cursor in the page the text would vanish, so say what to do.
        live.tell({'type': 'field', 'field': null, 'clicked': false});
        await t.pump();
        await t.tap(find.text('Paste'));
        await t.pump();
        await t.pump();
        expect(find.text('Tap a field first, then paste.'), findsOneWidget);
        expect(inputs(), isEmpty);
        live.tell({'type': 'field', 'field': 'password', 'clicked': true});
        await t.pump();

        copied = null;
        await t.tap(find.text('Paste'));
        await t.pump();
        await t.pump();
        expect(find.text('Nothing to paste. Copy it first.'), findsOneWidget);
        expect(inputs(), isEmpty);
      });

      testWidgets("asks for the text when the browser won't hand over the clipboard", (t) async {
        await open(t);
        clipboard(t, () => throw PlatformException(code: 'paste_fail'));
        await t.tap(find.text('Paste'));
        await t.pump();
        await t.pump(const Duration(seconds: 1));
        await t.enterText(find.widgetWithText(TextField, 'Paste here'), 'hunter2');
        await t.tap(find.text('Insert'));
        await t.pump();
        await t.pump(const Duration(seconds: 1));
        expect(inputs(), [
          {'type': 'text', 'text': 'hunter2'},
        ]);

        // Signed in while that dialog is open: both close.
        await t.tap(find.text('Paste'));
        await t.pump();
        await t.pump(const Duration(seconds: 1));
        expect(find.text('Paste here'), findsOneWidget);
        server.on('GET /api/accounts', [
          {...pending, 'status': 'connected', 'externalUserId': '1000123'},
        ]);
        live.tell({'type': 'signed_in'});
        await t.pumpAndSettle();
        expect(find.byType(LiveBrowserView), findsNothing);
        expect(find.text('Connected'), findsOneWidget);
      });

      testWidgets('opens the keyboard that fits the field, and keeps the page its size', (t) async {
        await open(t);
        // What the phone was told, not what the widget says: it only listens when a field gets the cursor.
        Map<String, Object?> told() => t.testTextInput.setClientArgs!.cast<String, Object?>();
        String keyboard() => (told()['inputType']! as Map)['name'] as String;
        Object? hints() => (told()['autofill']! as Map)['hints'];
        Future<void> tell(String? kind, {bool clicked = true}) async {
          live.tell({'type': 'field', 'field': kind, 'clicked': clicked});
          await t.pump();
          await t.pump();
        }

        await tell('username', clicked: false);
        expect(t.testTextInput.isVisible, isFalse, reason: 'nobody tapped');
        await tell('username');
        expect(t.testTextInput.isVisible, isTrue);
        expect(keyboard(), 'TextInputType.emailAddress');
        expect(hints(), ['username']);
        expect(told()['obscureText'], isFalse);

        t.view.viewInsets = FakeViewPadding(bottom: 300 * t.view.devicePixelRatio);
        addTearDown(t.view.resetViewInsets);
        await t.pump();
        await t.pump(const Duration(seconds: 1));
        expect(live.sent, isEmpty, reason: 'the keyboard covers the page, it does not resize it');

        // Put away without the app knowing, as with Android's back button.
        t.testTextInput.hide();
        await tell('username');
        expect(t.testTextInput.isVisible, isTrue);

        await tell('number');
        expect(keyboard(), 'TextInputType.number');
        t.testTextInput.log.clear();
        // Also when the page moves on by itself, and without closing the keyboard in between.
        await tell('password', clicked: false);
        expect(t.testTextInput.log.map((c) => c.method), isNot(contains('TextInput.hide')));
        expect(told()['obscureText'], isTrue);
        expect(hints(), ['password']);

        // A password manager puts its text in place of everything, also when it starts like the filler.
        t.testTextInput.updateEditingValue(const TextEditingValue(text: 'xx-hunter2'));
        await t.pump();
        expect(inputs(), [
          {
            'type': 'key',
            'key': 'a',
            'modifiers': ['Control'],
          },
          {'type': 'text', 'text': 'xx-hunter2'},
        ]);

        live.tell({'type': 'field', 'field': null, 'clicked': true});
        await t.pump();
        await t.pump();
        expect(t.testTextInput.isVisible, isFalse);
      }, variant: TargetPlatformVariant({TargetPlatform.iOS, TargetPlatform.android}));
    });

    testWidgets("says so when the browser can't show the pictures, and can try again", (t) async {
      await connect(t);
      live.tell({'type': 'status', 'status': 'live'});
      for (var n = 0; n < 3; n++) {
        live.toApp.add(Uint8List.fromList([4, 0, 3, 0, 1, 2, 3]));
        await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
        await t.pump();
      }
      expect(live.sent.map((m) => m['type']), ['ack', 'ack', 'cancel']);
      expect(find.textContaining("couldn't show the page"), findsOneWidget);
      await t.tap(find.text('Try again'));
      await t.pump();
      expect(live.uris, hasLength(2));
    });

    testWidgets('leaves nothing behind when cancelled', (t) async {
      await connect(t);
      server.on('DELETE /api/accounts/$accountId', {'ok': true});
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(live.sent, [
        {'type': 'cancel'},
      ]);
      expect(server.calls.map((c) => '${c.method} ${c.path}'), contains('DELETE /api/accounts/$accountId'));
    });
  });

  group('a long first import', () {
    final soon = DateTime.now().add(const Duration(minutes: 1)).toUtc();
    void importing({required bool running, int? total, bool unconfirmed = false}) => server
      ..on('GET /api/accounts', [
        accountJson({
          'marketplace': 'facebook',
          'label': "Robin's Facebook",
          'listingEstimate': total,
          'importProgress': {
            'importing': true,
            'unconfirmed': unconfirmed,
            'canImport': unconfirmed,
            'running': running,
            'scanned': 1240,
            'listingsPerDay': 500,
            'nextAt': running ? null : soon.toIso8601String(),
            'finishAt': null,
            'photosLeft': 480,
            'photosDoneAt': soon.add(const Duration(hours: 2)).toIso8601String(),
            'detailsLeft': 0,
            'detailsRead': 0,
            'detailsDoneAt': null,
            'detailsRunning': false,
          },
        }),
      ])
      ..on('GET /api/workers', <Object?>[]);

    testWidgets('shows how far it is, without asking for a total', (t) async {
      importing(running: false);
      await t.pumpApp(server);
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.text('First import: 1,240 listings read so far'), findsOneWidget);
      expect(find.text('Up to 500 more a day, next any minute'), findsOneWidget);
      expect(find.text('480 photos left to download, ready in about 2 hours'), findsOneWidget);
      expect(find.text('Import listings'), findsNothing);
      expect(find.textContaining('total'), findsNothing);
      expect(find.byType(LinearProgressIndicator), findsNothing);
    });

    testWidgets('moves while it reads', (t) async {
      importing(running: true);
      await t.pumpApp(server);
      await t.tap(find.text('Marketplaces'));
      // The bar keeps moving, so the page never settles.
      for (var i = 0; i < 5; i++) {
        await t.pump(const Duration(milliseconds: 300));
      }
      expect(find.text('Reading now, up to 500 more a day'), findsOneWidget);
      expect(t.widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator)).value, isNull);
    });

    testWidgets('shows how much is left where the marketplace says how many there are', (t) async {
      importing(running: true, total: 3000);
      await t.pumpApp(server);
      await t.tap(find.text('Marketplaces'));
      for (var i = 0; i < 5; i++) {
        await t.pump(const Duration(milliseconds: 300));
      }
      expect(find.text('First import: 1,240 of 3,000 listings read'), findsOneWidget);
      expect(t.widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator)).value, closeTo(0.413, 0.001));
    });

    testWidgets('asks whether that was all when nobody can be sure', (t) async {
      importing(running: false, unconfirmed: true);
      await t.pumpApp(server);
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(find.text('Is that all of them?'), findsOneWidget);
      expect(find.text('Import listings'), findsOneWidget);
      server
        ..on('PATCH /api/accounts/$accountId', accountJson({'marketplace': 'facebook'}))
        ..on('GET /api/accounts', [
          accountJson({'marketplace': 'facebook'}),
        ]);
      await t.tap(find.text("Yes, that's all"));
      await t.pumpAndSettle();
      expect(server.sent('PATCH /api/accounts/$accountId'), {'allListingsRead': true});
      expect(find.text('Is that all of them?'), findsNothing);
    });
  });

  testWidgets('Save stays in sight, and leads to the field that needs fixing', (t) async {
    await t.pumpApp(server, size: const Size(390, 640));
    await t.tap(find.text('Add'));
    await t.pumpAndSettle();
    final save = find.widgetWithText(FilledButton, 'Add item');
    expect(save.hitTestable(), findsOneWidget);
    await t.drag(find.byType(CustomScrollView), const Offset(0, -3000));
    await t.pumpAndSettle();
    final title = find.widgetWithText(TextFormField, 'Title');
    expect(title.hitTestable(), findsNothing);
    await t.tap(save);
    await t.pumpAndSettle();
    expect(title.hitTestable(), findsOneWidget);
    expect(find.text('Fix the fields marked in red, then save again.').hitTestable(), findsOneWidget);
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

  group('signing in with a provider', () {
    const google = {
      'name': 'Google',
      'loginUrl': 'https://shop.example.com/api/auth/oidc/login',
      'passwordsAllowed': true,
    };
    const providerButton = 'Sign in with Google';
    void signedOut([Map<String, Object?> option = google]) => server
      ..on('GET /api/auth/status', {'setupRequired': false, 'provider': option})
      ..on('GET /api/auth/me', {'message': 'Not logged in'}, status: 401);

    testWidgets('trades the code from the browser for a session', (t) async {
      signedOut();
      server.on('POST /api/auth/oidc/redeem', {'token': 'ovs_google', 'user': robin});
      late Uri opened;
      await t.pumpApp(
        server,
        loginWindow: (url) async {
          opened = url;
          return Uri.parse('io.github.cirkuitnet.openvend://login?code=abc');
        },
      );
      await t.tap(find.text(providerButton));
      await t.pumpAndSettle();
      expect(find.text('Watching for sales'), findsOneWidget);
      expect(server.calls.last.headers['Authorization'], 'Bearer ovs_google');

      final sent = server.sent('POST /api/auth/oidc/redeem')! as Map<String, Object?>;
      final verifier = sent['verifier']! as String;
      expect(sent['code'], 'abc');
      final hash = base64Url.encode(sha256.convert(ascii.encode(verifier)).bytes).replaceAll('=', '');
      expect('$opened', 'https://shop.example.com/api/auth/oidc/login?challenge=$hash');
      expect(verifier, hasLength(43));
    });

    testWidgets('says why it failed, and stays quiet when closed', (t) async {
      signedOut();
      Uri? back = Uri.parse('io.github.cirkuitnet.openvend://login?error=unknown_user');
      await t.pumpApp(server, loginWindow: (_) async => back);
      await t.tap(find.text(providerButton));
      await t.pumpAndSettle();
      expect(find.textContaining("Nobody here has that Google account's email address"), findsOneWidget);
      back = null;
      await t.tap(find.text(providerButton));
      await t.pumpAndSettle();
      expect(find.byType(ErrorNote), findsNothing);
      expect(find.text('Email'), findsOneWidget);
    });

    testWidgets('is the only way in where passwords are off', (t) async {
      signedOut({...google, 'passwordsAllowed': false});
      await t.pumpApp(server, loginWindow: (_) async => null);
      expect(find.widgetWithText(FilledButton, providerButton), findsOneWidget);
      expect(find.byType(TextFormField), findsNothing);
    });

    testWidgets("isn't offered by servers without one, old ones included", (t) async {
      server.on('GET /api/auth/me', {'message': 'Not logged in'}, status: 401);
      await t.pumpApp(server);
      expect(find.widgetWithText(FilledButton, 'Log in'), findsOneWidget);
      expect(find.byType(OutlinedButton), findsNothing);
    });

    testWidgets('is set up under Users, and can limit passwords to home', (t) async {
      Map<String, Object?> settings({bool homeOnly = false}) => {
        'redirectUrl': loginRedirect,
        'provider': {
          'name': 'Google',
          'issuer': 'https://accounts.google.com',
          'clientId': 'id.apps.googleusercontent.com',
          'passwordsHomeOnly': homeOnly,
        },
      };
      await t.pumpApp(server);
      await t.tap(find.text('Users'));
      await t.pumpAndSettle();
      await t.tap(find.text('Set up'));
      await t.pumpAndSettle();
      expect(find.text(loginRedirect), findsOneWidget);
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect(find.text('Enter client secret'), findsOneWidget);
      await enter(t, 'Client ID', 'id.apps.googleusercontent.com');
      await enter(t, 'Client secret', ' shh ');
      server
        ..on('PUT /api/login-provider', settings())
        ..on('GET /api/login-provider', settings());
      await t.tap(find.text('Save'));
      await t.pumpAndSettle();
      expect(server.sent('PUT /api/login-provider'), {
        'name': 'Google',
        'issuer': 'https://accounts.google.com',
        'clientId': 'id.apps.googleusercontent.com',
        'clientSecret': 'shh',
        'passwordsHomeOnly': false,
      });
      expect(find.text(providerButton), findsOneWidget);

      server.on('PUT /api/login-provider', {'message': 'Sign in with Google yourself first.'}, status: 409);
      await t.tap(find.byType(Switch));
      await t.pumpAndSettle();
      expect(server.sent('PUT /api/login-provider'), containsPair('passwordsHomeOnly', true));
      expect(server.sent('PUT /api/login-provider'), isNot(contains('clientSecret')));
      expect(find.text('Sign in with Google yourself first.'), findsOneWidget);
    });

    testWidgets('an admin can disconnect the account of a user', (t) async {
      server
        ..on('GET /api/login-provider', {
          'redirectUrl': loginRedirect,
          'provider': {
            'name': 'Google',
            'issuer': 'https://accounts.google.com',
            'clientId': 'x',
            'passwordsHomeOnly': false,
          },
        })
        ..on('GET /api/users', [
          sam,
          {...robin, 'linked': true},
        ])
        ..on('PATCH /api/users/${robin['id']}', robin);
      await t.pumpApp(server);
      await t.tap(find.text('Users'));
      await t.pumpAndSettle();
      expect(find.text('robin@example.com\nSigns in with Google'), findsOneWidget);
      await t.tap(find.byTooltip('Options for Robin'));
      await t.pumpAndSettle();
      await t.tap(find.text('Disconnect Google account'));
      await t.pumpAndSettle();
      await t.tap(find.text('Disconnect'));
      await t.pumpAndSettle();
      expect(server.sent('PATCH /api/users/${robin['id']}'), {'unlink': true});
    });
  });

  group('the phone app', () {
    const phone = Size(400, 800);
    Object? sentToken() => server.calls.last.headers['Authorization'];

    testWidgets('asks for the server, then logs in and remembers both', (t) async {
      server
        ..on('GET /api/auth/me', {'message': 'Not logged in'}, status: 401)
        ..on('POST /api/auth/login', {'token': 'ovs_new', 'user': robin});
      await t.pumpApp(server, size: phone, connection: null);
      expect(find.text('Connect to your server'), findsOneWidget);

      await enter(t, 'Server address', '10.0.0.5:2290/items');
      await t.tap(find.text('Connect'));
      await t.pumpAndSettle();
      expect(server.calls.last.uri.origin, 'http://10.0.0.5:2290');
      expect(await loadConnection(), (url: 'http://10.0.0.5:2290', token: null));

      await enter(t, 'Email', 'robin@example.com');
      await enter(t, 'Password', 'pw');
      await t.tap(find.widgetWithText(FilledButton, 'Log in'));
      await t.pumpAndSettle();
      expect(find.text('Watching for sales'), findsOneWidget);
      expect(sentToken(), 'Bearer ovs_new');
      expect(await loadConnection(), (url: 'http://10.0.0.5:2290', token: 'ovs_new'));
    });

    testWidgets("says so when something else answers, and doesn't save it", (t) async {
      server.on('GET /api/auth/status', {'hello': 'router'});
      await t.pumpApp(server, size: phone, connection: null);
      await enter(t, 'Server address', '192.168.1.1');
      await t.tap(find.text('Connect'));
      await t.pumpAndSettle();
      expect(find.textContaining('it is not OpenVend'), findsOneWidget);
      expect(await loadConnection(), null);
    });

    testWidgets('waits on an iPhone while iOS asks whether the app may use the home network', (t) async {
      var refused = 3;
      server.routes['GET /api/auth/status'] = (_) => refused-- > 0
          ? throw const SocketException('Connection failed', osError: OSError('No route to host', 65))
          : (200, {'setupRequired': true});
      await t.pumpApp(server, size: phone, connection: null);
      await enter(t, 'Server address', '192.168.1.20:2290');
      await t.tap(find.text('Connect'));
      for (var second = 0; second < 5; second++) {
        await t.pump(const Duration(seconds: 1));
      }
      await t.pumpAndSettle();
      expect(await loadConnection(), (url: 'http://192.168.1.20:2290', token: null));
    }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));

    testWidgets('says where to allow the home network on an iPhone', (t) async {
      server.routes['GET /api/auth/status'] = (_) =>
          throw const SocketException('Connection failed', osError: OSError('No route to host', 65));
      await t.pumpApp(server, size: phone, connection: null);
      await enter(t, 'Server address', '192.168.1.20:2290');
      await t.tap(find.text('Connect'));
      await t.pump(const Duration(seconds: 20));
      await t.pumpAndSettle(const Duration(seconds: 1));
      expect(find.textContaining('Local Network'), findsOneWidget);
      expect(await loadConnection(), null);
    }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));

    testWidgets("never sends one server's token to another", (t) async {
      server.on('GET /api/auth/status', {'message': 'down'}, status: 502);
      await t.pumpApp(server, size: phone);
      await t.tap(find.text('Use a different server'));
      await t.pumpAndSettle();
      expect(find.text('http://192.168.1.20:2290'), findsOneWidget);

      server
        ..on('GET /api/auth/status', {'setupRequired': false})
        ..on('GET /api/auth/me', {'message': 'Not logged in'}, status: 401);
      server.calls.clear();
      await enter(t, 'Server address', 'shop.example.com');
      await t.tap(find.text('Connect'));
      await t.pumpAndSettle();
      expect(server.calls, isNotEmpty);
      for (final call in server.calls) {
        expect(call.uri.origin, 'https://shop.example.com');
        expect(call.headers, isNot(contains('Authorization')));
      }
      expect(find.widgetWithText(FilledButton, 'Log in'), findsOneWidget);
    });

    testWidgets('logging out forgets the token but not the server', (t) async {
      server.on('POST /api/auth/logout', {'ok': true});
      await t.pumpApp(server, size: phone);
      expect(sentToken(), 'Bearer ovs_saved');
      await t.tap(find.text('More'));
      await t.pumpAndSettle();
      await t.tap(find.text('Sam'));
      await t.pumpAndSettle();
      await t.tap(find.text('Log out'));
      await t.pumpAndSettle();
      expect(find.text('http://192.168.1.20:2290'), findsOneWidget);
      expect(await loadConnection(), (url: 'http://192.168.1.20:2290', token: null));
    });

    testWidgets('sends the token with our own photos, not with marketplace ones', (t) async {
      final container = ProviderContainer(
        overrides: [initialConnectionProvider.overrideWithValue((url: 'http://192.168.1.20:2290', token: 'ovs_saved'))],
      );
      addTearDown(container.dispose);
      Map<String, String> headers(String url) => container.read(resourceProvider(url)).headers;
      expect(headers('/api/photos/1'), {'Authorization': 'Bearer ovs_saved'});
      expect(headers('https://i.ebayimg.com/1.jpg'), isEmpty);
      expect(headers('//i.ebayimg.com/1.jpg'), isEmpty);
      expect(headers('http://192.168.1.20:9999/1.jpg'), isEmpty);
    });

    testWidgets('back goes to More, then Home, then out of the app', (t) async {
      server.on('GET /api/marketplaces', <Object?>[]);
      await t.pumpApp(server, size: phone);
      await t.tap(find.text('More'));
      await t.pumpAndSettle();
      await t.tap(find.text('Marketplaces'));
      await t.pumpAndSettle();
      expect(await t.binding.handlePopRoute(), true);
      await t.pumpAndSettle();
      expect(find.text('Sam'), findsOneWidget);
      expect(await t.binding.handlePopRoute(), true);
      await t.pumpAndSettle();
      expect(find.text('To do'), findsOneWidget);
      expect(await t.binding.handlePopRoute(), false);
    });

    testWidgets('back asks before it throws away a half-filled item', (t) async {
      await t.pumpApp(server, size: phone);
      await t.tap(find.text('Add'));
      await t.pumpAndSettle();
      await enter(t, 'Title', 'Boots');
      await t.pumpAndSettle();
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      expect(find.text('Leave without saving?'), findsOneWidget);
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(find.text('Boots'), findsOneWidget);
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      await t.tap(find.text('Leave'));
      await t.pumpAndSettle();
      expect(find.text('Wool blanket'), findsOneWidget);
    });

    testWidgets('adding a photo offers the camera', (t) async {
      await t.pumpApp(server, size: phone);
      await t.tap(find.text('Add'));
      await t.pumpAndSettle();
      await t.tap(find.text('Add photos'));
      await t.pumpAndSettle();
      expect(find.text('Take a photo'), findsOneWidget);
    });
  });

  testWidgets('a dev server says so everywhere, and can be filled and wiped', (t) async {
    server.on('GET /api/auth/me', {'error': 'http', 'message': 'Not logged in'}, status: 401);
    server.on('GET /api/auth/status', {'setupRequired': false, 'dev': true});
    await t.pumpApp(server);
    expect(find.text('Log in'), findsWidgets);
    expect(find.textContaining('DEV'), findsOneWidget);

    server.on('POST /api/auth/login', {'token': 'ovs_x', 'user': sam});
    await enter(t, 'Email', 'sam@example.com');
    await enter(t, 'Password', 'pw');
    await t.tap(find.widgetWithText(FilledButton, 'Log in'));
    await t.pumpAndSettle();
    expect(find.textContaining('DEV'), findsOneWidget);

    await t.tap(find.text('Test data'));
    await t.pumpAndSettle();
    server.on('POST /api/dev/samples', {'added': 11});
    await t.tap(find.text('Add'));
    await t.pumpAndSettle();
    expect(find.text('11 items added'), findsOneWidget);

    server.on('POST /api/dev/wipe', {'ok': true});
    await t.tap(find.text('Wipe'));
    await t.pumpAndSettle();
    expect(find.textContaining('DEV'), findsOneWidget);
    await t.tap(find.text('Cancel'));
    await t.pumpAndSettle();
    expect(server.calls.where((c) => c.path == '/api/dev/wipe'), isEmpty);
    await t.tap(find.text('Wipe'));
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, 'Wipe'));
    await t.pumpAndSettle();
    expect(find.text('Everything is wiped'), findsOneWidget);
  });

  testWidgets('other servers show nothing of dev mode', (t) async {
    await t.pumpApp(server);
    expect(find.text('Wool blanket'), findsOneWidget);
    expect(find.textContaining('DEV'), findsNothing);
    expect(find.text('Test data'), findsNothing);
  });
}
