import 'dart:async';
import 'dart:convert';
import 'dart:io' show FileSystemException;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/misc.dart' show Override;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/admin/live_sign_in.dart';
import 'package:openvend/core/api.dart';
import 'package:openvend/core/connection.dart';
import 'package:openvend/core/photo_files_io.dart';
import 'package:openvend/core/provider_login.dart';
import 'package:openvend/main.dart';
import 'package:openvend/router.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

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
const loginRedirect = 'https://shop.example.com/api/auth/oidc/callback';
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
  'tags': <Object?>[],
  'status': 'active',
  'soldAt': null,
  'createdAt': _now,
  'updatedAt': _now,
  ...changes,
};

Map<String, Object?> policiesJson([Map<String, Object?> changes = const {}]) => {
  'available': true,
  'shipping': <Object?>[],
  'payment': <Object?>[],
  'returns': <Object?>[],
  'suggestions': {'shipping': <Object?>[], 'payment': <Object?>[], 'returns': <Object?>[]},
  'services': <Object?>[],
  'currency': 'USD',
  'manageUrl': 'https://ebay.test/policies',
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
  'pending': false,
  'title': 'Pendleton wool blanket',
  'priceCents': 6800,
  'currency': 'USD',
  'quantity': 1,
  'sku': null,
  'photoUrl': null,
  'delistRequestedAt': null,
  'renewRequestedAt': null,
  'renewedAt': null,
  'renewError': null,
  'listedAt': null,
  'lastSeenAt': _now,
  'endedAt': null,
  'soldAt': null,
  ...changes,
};

Map<String, Object?> postingJson([Map<String, Object?> changes = const {}]) => {
  'canList': true,
  'listItems': true,
  'hold': 'none',
  'copying': 0,
  'incomplete': 0,
  'markupPercent': 0,
  'autoList': true,
  'onForNewItems': true,
  'listFromOthers': false,
  'fromOthers': 0,
  'postsPerDay': 10,
  'postHoursFrom': 9,
  'postHoursTo': 21,
  'waiting': 0,
  'nextAt': null,
  'doneAt': null,
  ...changes,
};

Map<String, Object?> accountJson([Map<String, Object?> changes = const {}]) => {
  'id': accountId,
  'marketplace': 'ebay',
  'label': 'eBay: robin_thrifts',
  'externalUserId': 'robin_thrifts',
  'status': 'connected',
  'statusReason': null,
  'workerId': null,
  'workerOnline': null,
  'settings': <String, Object?>{},
  'salesCheckedUntil': null,
  'salesCheckLate': false,
  'lastImportAt': null,
  'listingEstimate': null,
  'importProgress': null,
  'posting': postingJson(),
  'takeDown': null,
  'detailsPerDay': null,
  'renew': null,
  'createdAt': _now,
  ...changes,
};

/// What the server says about a marketplace: [id] is ebay, facebook or anything made up.
Map<String, Object?> marketJson(String id, [Map<String, Object?> changes = const {}]) => {
  'id': id,
  'salesPollMinutes': 60,
  'importPollMinutes': 1440,
  'canRenew': false,
  ...switch (id) {
    'ebay' => {
      'name': 'eBay',
      'displayName': 'eBay',
      'executor': 'server',
      'auth': 'oauth',
      'jobTypes': ['import_listings', 'check_sales', 'delist', 'post_listing'],
      'titleMax': 80,
      'wholePrices': false,
      'asks': 'Category, condition and item specifics.',
      'setupHint': 'Choose your policies and ZIP code in the settings first',
    },
    'facebook' => {
      'name': 'Facebook',
      'displayName': 'Facebook Marketplace',
      'executor': 'worker',
      'auth': 'browser_session',
      'jobTypes': ['import_listings', 'check_sales', 'delist', 'post_listing'],
      'titleMax': 99,
      'wholePrices': true,
      'minPriceCents': 100,
      'canRenew': true,
      'asks': 'Category and condition.',
    },
    _ => {'executor': 'worker', 'auth': 'browser_session', 'jobTypes': <Object?>[], 'wholePrices': false},
  },
  ...changes,
};

Map<String, Object?> statsJson([Map<String, Object?> changes = const {}]) => {
  'itemsByStatus': {'active': 1},
  'listingsNeedingReview': 0,
  'possibleDuplicates': 0,
  'pendingDelists': 0,
  'openAlerts': 0,
  'itemsToFix': 0,
  'salesToHandOver': 0,
  'itemsToRenew': 0,
  'listingsToRenew': 0,
  ...changes,
};

/// Stands in for the server at the HTTP layer, so the generated client is tested too.
class FakeServer implements HttpClientAdapter {
  final Map<String, FutureOr<Reply> Function(RequestOptions r)> routes = {
    'GET /api/auth/status': (_) => (200, {'setupRequired': false}),
    'GET /api/auth/me': (_) => (200, sam),
    'GET /api/stats': (_) => (200, statsJson()),
    'GET /api/items': (_) => (
      200,
      {
        'total': 1,
        'similar': false,
        'items': [
          {...itemJson(), 'coverPhotoUrl': null, 'listings': <Object?>[]},
        ],
      },
    ),
    'GET /api/sales/to-hand-over': (_) => (200, {'total': 0, 'sales': <Object?>[]}),
    'GET /api/alerts': (_) => (200, <Object?>[]),
    'GET /api/tags': (_) => (200, <Object?>[]),
    'GET /api/accounts': (_) => (200, [accountJson()]),
    'GET /api/marketplaces': (_) => (200, [marketJson('ebay'), marketJson('facebook')]),
    'GET /api/users': (_) => (200, [sam, robin]),
    'GET /api/ai': (_) => (200, {'draft': false, 'autoDraft': false, 'search': false, 'adapt': false}),
    'GET /api/matches': (_) => (200, {'total': 0, 'matches': <Object?>[]}),
    'GET /api/sku-settings': (_) => (200, {'prefix': 'OV-', 'automatic': false, 'next': 'OV-0002'}),
    'GET /api/login-provider': (_) => (200, {'redirectUrl': loginRedirect, 'provider': null}),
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
        await handler?.call(options) ?? (404, {'error': 'not_found', 'message': 'no fake for ${options.path}'});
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

/// Stands in for the sign-in WebSocket.
class FakeLive {
  final List<Uri> uris = [];
  final List<Map<String, String>> headers = [];
  final List<Map<String, Object?>> sent = [];
  late StreamController<Object?> toApp;

  WebSocketChannel open(Uri uri, Map<String, String> headers) {
    uris.add(uri);
    this.headers.add(headers);
    toApp = StreamController<Object?>();
    return _FakeChannel(this, toApp.stream);
  }

  void tell(Map<String, Object?> message) => toApp.add(jsonEncode(message));
  Future<void> drop() => toApp.close();
}

class _FakeChannel extends Fake implements WebSocketChannel {
  _FakeChannel(this.live, this.stream);
  final FakeLive live;
  @override
  final Stream<Object?> stream;
  @override
  Future<void> get ready async {}
  @override
  WebSocketSink get sink => _FakeSink(live);
}

class _FakeSink extends Fake implements WebSocketSink {
  _FakeSink(this.live);
  final FakeLive live;
  @override
  void add(Object? data) => live.sent.add(jsonDecode(data! as String) as Map<String, Object?>);
  @override
  Future<void> close([int? code, String? reason]) async {}
}

/// One picture message: the page's size, then the image.
Future<Uint8List> picture(int width, int height) async {
  final recorder = ui.PictureRecorder();
  ui.Canvas(recorder).drawColor(const Color(0xFFFFFFFF), BlendMode.src);
  final image = await recorder.endRecording().toImage(width, height);
  final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!.buffer.asUint8List();
  final head = ByteData(4)
    ..setUint16(0, width)
    ..setUint16(2, height);
  return Uint8List.fromList([...head.buffer.asUint8List(), ...bytes]);
}

extension PumpApp on WidgetTester {
  Future<void> pumpApp(
    FakeServer server, {
    Size size = const Size(1200, 1400),
    FakeLive? live,
    Future<Uri?> Function(Uri url)? loginWindow,
    Connection? connection = (url: 'http://192.168.1.20:2290', token: 'ovs_saved'),

    /// Where to start. The app itself opens Home.
    String at = '/items',
    List<Override> overrides = const [],
  }) async {
    view
      ..physicalSize = size
      ..devicePixelRatio = 1;
    addTearDown(view.reset);
    // Tests keep no photos.
    PhotoFiles.instance = PhotoFiles(folder: () async => throw const FileSystemException('none'));
    final container = ProviderContainer(
      retry: (_, _) => null,
      overrides: [
        httpAdapterProvider.overrideWithValue(server),
        initialConnectionProvider.overrideWithValue(connection),
        if (loginWindow != null) loginWindowProvider.overrideWithValue(loginWindow),
        if (live != null) liveChannelProvider.overrideWithValue(live.open),
        ...overrides,
      ],
    );
    await pumpWidget(UncontrolledProviderScope(container: container, child: const OpenVendApp()));
    await pumpAndSettle();
    final router = container.read(routerProvider);
    if (router.routerDelegate.currentConfiguration.uri.path == '/home' && at != '/home') {
      router.go(at);
      await pumpAndSettle();
    }
    addTearDown(() async {
      await pumpWidget(const SizedBox());
      container.dispose();
    });
  }
}
