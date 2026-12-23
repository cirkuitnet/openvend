import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/core/api.dart';
import 'package:openvend/main.dart';

typedef Reply = (int status, Object? body);

const sam = {'id': '00000000-0000-4000-8000-000000000001', 'name': 'Sam', 'email': 'sam@example.com', 'isAdmin': true};
const robin = {
  'id': '00000000-0000-4000-8000-000000000002',
  'name': 'Robin',
  'email': 'robin@example.com',
  'isAdmin': false,
};
const itemId = '00000000-0000-4000-8000-0000000000a1';
const accountId = '00000000-0000-4000-8000-0000000000b1';
const listingId = '00000000-0000-4000-8000-0000000000c1';
const _now = '2026-12-20T12:00:00.000Z';

Map<String, Object?> itemJson([Map<String, Object?> changes = const {}]) => {
  'id': itemId,
  'sku': 'OV-1',
  'title': 'Wool blanket',
  'description': '',
  'priceCents': 6550,
  'costCents': null,
  'currency': 'USD',
  'quantity': 1,
  'condition': null,
  'brand': 'Pendleton',
  'size': null,
  'category': null,
  'notes': '',
  'status': 'active',
  'soldAt': null,
  'createdAt': _now,
  'updatedAt': _now,
  ...changes,
};

Map<String, Object?> listingJson([Map<String, Object?> changes = const {}]) => {
  'id': listingId,
  'accountId': accountId,
  'marketplace': 'ebay',
  'itemId': itemId,
  'linkState': 'linked',
  'matchCandidates': <Object?>[],
  'externalId': '110',
  'url': null,
  'status': 'active',
  'title': 'Pendleton wool blanket',
  'priceCents': 6800,
  'currency': 'USD',
  'quantity': 1,
  'sku': null,
  'photoUrl': null,
  'delistRequestedAt': null,
  'listedAt': null,
  'lastSeenAt': _now,
  'endedAt': null,
  'soldAt': null,
  ...changes,
};

Map<String, Object?> accountJson([Map<String, Object?> changes = const {}]) => {
  'id': accountId,
  'marketplace': 'ebay',
  'label': 'eBay: robin_thrifts',
  'externalUserId': 'robin_thrifts',
  'status': 'connected',
  'statusReason': null,
  'settings': <String, Object?>{},
  'salesCheckedUntil': null,
  'lastImportAt': null,
  'createdAt': _now,
  ...changes,
};

/// Stands in for the server at the HTTP layer, so the generated client is tested too.
class FakeServer implements HttpClientAdapter {
  final Map<String, Reply Function(RequestOptions r)> routes = {
    'GET /api/auth/status': (_) => (200, {'setupRequired': false}),
    'GET /api/auth/me': (_) => (200, sam),
    'GET /api/stats': (_) => (
      200,
      {
        'itemsByStatus': {'active': 1},
        'listingsNeedingReview': 0,
        'pendingDelists': 0,
        'openAlerts': 0,
      },
    ),
    'GET /api/items': (_) => (
      200,
      {
        'total': 1,
        'items': [
          {...itemJson(), 'coverPhotoUrl': null, 'listings': <Object?>[]},
        ],
      },
    ),
    'GET /api/accounts': (_) => (200, [accountJson()]),
    'GET /api/marketplaces': (_) => (200, <Object?>[]),
  };
  final List<RequestOptions> calls = [];

  void on(String route, Object? body, {int status = 200}) => routes[route] = (_) => (status, body);

  /// The JSON sent with the last call to [route].
  Object? sent(String route) {
    final call = calls.lastWhere((c) => '${c.method} ${c.path}' == route);
    return jsonDecode(call.data as String);
  }

  @override
  Future<ResponseBody> fetch(RequestOptions options, Stream<Uint8List>? _, Future<void>? _) async {
    calls.add(options);
    final handler = routes['${options.method} ${options.path}'];
    final (status, body) =
        handler?.call(options) ?? (404, {'error': 'not_found', 'message': 'no fake for ${options.path}'});
    return ResponseBody.fromString(
      jsonEncode(body),
      status,
      headers: {
        Headers.contentTypeHeader: [Headers.jsonContentType],
      },
    );
  }

  @override
  void close({bool force = false}) {}
}

extension PumpApp on WidgetTester {
  Future<void> pumpApp(FakeServer server, {Size size = const Size(1200, 1400)}) async {
    view
      ..physicalSize = size
      ..devicePixelRatio = 1;
    addTearDown(view.reset);
    final container = ProviderContainer(retry: (_, _) => null);
    container.read(dioProvider).httpClientAdapter = server;
    await pumpWidget(UncontrolledProviderScope(container: container, child: const OpenVendApp()));
    await pumpAndSettle();
    addTearDown(() async {
      await pumpWidget(const SizedBox());
      container.dispose();
    });
  }
}
