import 'dart:async';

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
        'group': kind,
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
        'needsDetails': false,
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
      ..routes['GET /api/items/to-fix'] = ((_) =>
          (200, {'total': items.length, 'shownAt': '2027-01-01T12:00:00.000Z', 'failed': 1, 'items': items}))
      ..routes['GET /api/stats'] = (_) => (
        200,
        statsJson({
          'itemsByStatus': {'active': 9},
          'itemsToFix': items.length,
        }),
      );
    server.routes['POST /api/items/to-fix/answer'] = (_) {
      final sent = server.sent('POST /api/items/to-fix/answer')! as Map;
      final before = items.length;
      items.removeWhere((x) => (sent['ids'] as List).contains(x['id']));
      return (200, {'items': before - items.length});
    };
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
    expect(server.sent('POST /api/items/to-fix/answer'), {
      'group': 'field',
      'shownAt': '2027-01-01T12:00:00.000Z',
      'ids': [uuid(3)],
      'value': 'Good',
      'name': 'Used - Good',
    });
    expect(find.text('Lamp'), findsNothing);
  });

  testWidgets('one answer settles many, without the ones someone unticks', (t) async {
    final size = {'id': 'Size', 'label': 'Size', 'options': <Object?>[]};
    items = [
      for (var i = 1; i <= 5; i++)
        item(i, 'Dress $i', [
          fix(
            'field',
            on: ['mercari'],
            more: {
              'group': 'check:size',
              'fields': [size],
              'suggestion': {'value': 'M', 'name': 'M'},
            },
          ),
          fix('price', on: ['mercari']),
        ]),
    ];
    server.routes['GET /api/items/to-fix/groups'] = (_) => (
      200,
      [
        {'key': 'check:size', 'kind': 'field', 'field': size, 'toCheck': true, 'items': items.length},
        {'key': 'price', 'kind': 'price', 'toCheck': false, 'items': items.length},
      ],
    );
    await open(t);
    expect(find.text('Check size: M'), findsNWidgets(5));
    await t.tap(find.text('Check size 5'));
    await t.pumpAndSettle();
    // Only what this is about.
    expect(find.text('No price'), findsNothing);
    expect(find.text('5 of 5'), findsOneWidget);
    await t.tap(find.text('Dress 1'));
    await t.pumpAndSettle();
    expect(find.text('4 of 5'), findsOneWidget);
    await t.tap(find.text('Confirm 4'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/to-fix/answer'), {
      'group': 'check:size',
      'shownAt': '2027-01-01T12:00:00.000Z',
      'ids': [for (var i = 2; i <= 5; i++) uuid(i)],
    });
    expect(find.text('4 items saved.'), findsOneWidget);
    // The one that was wrong is still there, and still unticked.
    expect(find.text('0 of 1'), findsOneWidget);
    await t.tap(find.byType(Checkbox).first);
    await t.pumpAndSettle();
    await t.tap(find.text('Change size'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextFormField, 'Size'), 'L');
    await t.tap(find.text('Set for 1'));
    await t.pumpAndSettle();
    expect((server.sent('POST /api/items/to-fix/answer')! as Map)['value'], 'L');
    // Nothing left of it: back to everything.
    expect(find.byType(Checkbox), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('an eBay category is looked up at eBay while someone types', (t) async {
    Map<String, Object?> category(List<Object?> options) => {'id': 'category', 'label': 'Category', 'options': options};
    final idea = {'id': '1', 'name': 'Clothing > Women > Tops'};
    items = [
      // Nothing to choose from is no reason for a text field.
      item(1, 'Romper', [
        fix(
          'field',
          on: ['ebay'],
          more: {
            'group': 'field:ebay:category',
            'fields': [category([])],
          },
        ),
      ]),
      item(2, 'Onesie', [
        fix(
          'field',
          on: ['ebay'],
          more: {
            'group': 'check:ebay:category:1',
            'fields': [
              category([idea]),
            ],
            'suggestion': {'value': '1', 'name': idea['name']},
          },
        ),
      ]),
      for (var i = 3; i < 6; i++) item(i, 'Other $i', [fix('photo')]),
    ];
    final asked = <String?>[];
    server.routes['GET /api/marketplaces/ebay/categories'] = (request) {
      final q = request.uri.queryParameters['q'];
      asked.add(q);
      if (q == 'broken') return (502, {'message': 'eBay is down'});
      return (
        200,
        [
          if (q == 'baby') {'id': '260024', 'name': 'Outfits & Sets', 'path': 'Clothing > Baby'},
          // A number is no answer here: nobody checks it.
          if (q == '123') {'id': '123', 'name': 'Category 123', 'path': ''},
        ],
      );
    };
    await open(t, size: const Size(390, 844));
    await t.tap(find.byTooltip('Change category of Onesie'));
    await t.pumpAndSettle();
    await t.tap(find.text('Women > Tops').last);
    await t.pumpAndSettle();
    final search = find.widgetWithIcon(TextField, Icons.search).last;
    // The ideas first, and nothing asked yet.
    expect(find.text('Tops'), findsOneWidget);
    expect(asked, isEmpty);
    for (final text in ['ba', 'bab', 'baby']) {
      await t.enterText(search, text);
      await t.pump(const Duration(milliseconds: 100));
    }
    await t.pumpAndSettle();
    expect(asked, ['baby']);
    expect(find.text('Outfits & Sets'), findsOneWidget);
    expect(find.text('Clothing > Baby'), findsOneWidget);
    await t.enterText(search, 'broken');
    await t.pumpAndSettle();
    expect(find.text('eBay is down'), findsOneWidget);
    await t.tap(find.text('Try again').last);
    await t.pumpAndSettle();
    expect(asked, ['baby', 'broken', 'broken']);
    // Back to the ideas.
    await t.tap(find.byTooltip('Clear search'));
    await t.pumpAndSettle();
    expect(find.text('Tops'), findsOneWidget);
    for (final text in ['zzz', '123']) {
      await t.enterText(search, text);
      await t.pumpAndSettle();
      expect(find.text('No match for "$text"'), findsOneWidget);
    }
    await t.enterText(search, 'baby');
    await t.testTextInput.receiveAction(TextInputAction.search);
    await t.pumpAndSettle();
    await t.tap(find.text('Outfits & Sets'));
    await t.pumpAndSettle();
    await t.tap(find.text('Save'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/to-fix/answer'), {
      'group': 'check:ebay:category:1',
      'shownAt': '2027-01-01T12:00:00.000Z',
      'ids': [uuid(2)],
      'value': '260024',
      'name': 'Clothing > Baby > Outfits & Sets',
    });
    await t.tap(find.text('Category'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithIcon(TextField, Icons.search).last, 'baby');
    await t.pumpAndSettle();
    await t.tap(find.text('Outfits & Sets'));
    await t.pumpAndSettle();
    expect(server.sent('POST /api/items/to-fix/answer'), containsPair('ids', [uuid(1)]));
    expect(t.takeException(), isNull);
  });

  testWidgets('what is empty starts out unticked, on a phone too', (t) async {
    final size = {'id': 'Size', 'label': 'Size', 'options': <Object?>[]};
    items = [
      for (var i = 1; i <= 5; i++)
        item(i, 'Dress $i', [
          fix(
            'field',
            on: ['mercari'],
            more: {
              'group': 'field:size',
              'fields': [size],
            },
          ),
        ]),
    ];
    server.routes['GET /api/items/to-fix/groups'] = (_) => (
      200,
      [
        {'key': 'field:size', 'kind': 'field', 'field': size, 'toCheck': false, 'items': 5},
        {'key': 'price', 'kind': 'price', 'toCheck': false, 'items': 1},
      ],
    );
    await open(t, size: const Size(390, 844));
    await t.tap(find.text('No size 5'));
    await t.pumpAndSettle();
    expect(find.text('0 of 5'), findsOneWidget);
    expect(t.widget<OutlinedButton>(find.widgetWithText(OutlinedButton, 'Set size')).onPressed, isNull);
    await t.tap(find.text('Dress 2'));
    await t.pumpAndSettle();
    expect(find.text('1 of 5'), findsOneWidget);
    expect(t.takeException(), isNull);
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
      'accountUrl': null,
      'needsDetails': false,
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

  testWidgets('what eBay asks is filled in right there', (t) async {
    items = [
      item(1, 'Doll', [
        fix('item', on: ['ebay'], more: {'message': 'eBay needs Type', 'needsDetails': true}),
      ]),
    ];
    server
      ..on('GET /api/items/${uuid(1)}', {
        ...itemJson(),
        'photos': <Object?>[],
        'listings': <Object?>[],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
      })
      ..on('POST /api/marketplaces/ebay/prepare', {
        'details': {'categoryId': '262346', 'categoryName': 'Dolls'},
        'missing': ['Type'],
        'conditions': <Object?>[],
        'aspects': [
          {
            'name': 'Type',
            'required': true,
            'multiple': false,
            'freeText': true,
            'maxLength': 65,
            'values': ['Doll', 'Figure'],
          },
        ],
      });
    await t.pumpApp(server, size: const Size(1200, 1600));
    await t.tap(find.text('To fix 1'));
    await t.pumpAndSettle();
    await t.tap(find.text('Fill in'));
    await t.pumpAndSettle();
    // It would only come back.
    await t.tap(find.text('Done'));
    await t.pumpAndSettle();
    expect(find.text('Enter type'), findsOneWidget);
    await t.enterText(find.widgetWithText(TextFormField, 'Type'), 'Doll');
    server.on('PATCH /api/items/${uuid(1)}', {'error': 'The database is busy'}, status: 503);
    await t.tap(find.text('Done'));
    await t.pumpAndSettle();
    expect(find.text('Doll'), findsWidgets, reason: 'nothing typed is lost');
    expect(find.text('Done'), findsOneWidget);
    server.on('PATCH /api/items/${uuid(1)}', itemJson());
    await t.tap(find.text('Done'));
    await t.pumpAndSettle();
    expect(find.text('OpenVend tries eBay again.'), findsOneWidget);
    expect((server.sent('PATCH /api/items/${uuid(1)}')! as Map)['marketplaces'], [
      {
        'accountId': accountId,
        'enabled': true,
        'details': {
          'categoryId': '262346',
          'categoryName': 'Dolls',
          'aspects': {
            'Type': ['Doll'],
          },
        },
      },
    ]);
  });

  testWidgets('"Fill in myself" keeps the AI out of it', (t) async {
    items = [
      item(1, 'Doll', [
        fix('item', on: ['ebay'], more: {'message': 'eBay needs Type', 'needsDetails': true}),
      ]),
    ];
    final form = {
      'details': {'categoryId': '262346', 'categoryName': 'Dolls'},
      'missing': ['Type'],
      'conditions': <Object?>[],
      'aspects': [
        {'name': 'Type', 'required': true, 'multiple': false, 'freeText': true, 'maxLength': 65, 'values': <String>[]},
      ],
    };
    final answer = Completer<(int, Object?)>();
    server
      ..on('GET /api/ai', {'draft': true, 'autoDraft': false, 'search': true, 'adapt': true})
      ..on('GET /api/items/${uuid(1)}', {
        ...itemJson(),
        'photos': <Object?>[],
        'listings': <Object?>[],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
      })
      ..on('POST /api/marketplaces/ebay/prepare', form)
      ..routes['POST /api/marketplaces/ebay/fill'] = (_) => answer.future;
    await t.pumpApp(server, size: const Size(390, 844));
    await t.tap(find.text('To fix 1'));
    await t.pumpAndSettle();
    await t.tap(find.text('Fill in'));
    for (var i = 0; i < 20; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
    expect(find.text('Reading the photos and text…'), findsOneWidget);
    await t.pump(const Duration(seconds: 15));
    expect(find.text('Still working. This can take a minute.'), findsOneWidget);
    await t.tap(find.text('Fill in myself'));
    await t.pumpAndSettle();
    await t.enterText(find.widgetWithText(TextFormField, 'Type'), 'Mine');
    answer.complete((200, form));
    await t.pumpAndSettle();
    expect(find.text('Mine'), findsOneWidget);
    expect(server.calls.where((c) => c.path.endsWith('/ebay/fill')), hasLength(1));
  });

  testWidgets('a seller account that is not ready is settled on the marketplace', (t) async {
    items = [
      item(1, 'Doll', [
        fix(
          'failed',
          on: ['ebay'],
          more: {'message': 'Finish your seller sign-up on eBay first.', 'accountUrl': 'https://register.ebay.com/'},
        ),
      ]),
    ];
    await t.pumpApp(server, size: const Size(390, 844));
    await t.tap(find.text('To fix 1'));
    await t.pumpAndSettle();
    expect(find.text('Finish your seller sign-up on eBay first.'), findsOneWidget);
    expect(find.widgetWithText(OutlinedButton, 'Open eBay'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
}
