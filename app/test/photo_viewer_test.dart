import 'dart:io';
import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/gestures.dart' show PointerScrollEvent, kDoubleTapMinTime;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:openvend/core/photo_files_io.dart';
import 'package:openvend/router.dart';
import 'package:openvend/widgets/photo_view.dart';
import 'package:openvend/widgets/photo_viewer.dart';

import 'fake_server.dart';

/// Has every photo already.
class _Stored extends PhotoFiles {
  _Stored(this.bytes) : super(folder: () async => throw const FileSystemException('none'));
  final Uint8List bytes;
  final asked = <String>{};
  bool broken = false;
  int tries = 0;

  @override
  Future<Uint8List?> read(Uri uri) async {
    tries++;
    if (broken) return null;
    asked.add('$uri'.split('/photos/').last);
    return bytes;
  }

  @override
  Future<Uint8List> download(Uri uri, Map<String, String> headers) async => throw const HttpException('Broken');
}

/// The pages of the viewer, not those on the item's page under it.
final viewer = find.byKey(const ValueKey('viewer'));

void main() {
  late FakeServer server;
  late _Stored files;

  Map<String, Object?> photo(int n, {bool here = true}) => {
    'id': '00000000-0000-4000-8000-0000000000e$n',
    'url': here ? '/api/photos/p$n/file' : null,
    'sourceUrl': null,
    'position': n,
    'contentType': 'image/png',
    'bytes': 100,
    'itemId': itemId,
    'issues': <Object?>[],
  };

  setUp(() {
    FlutterSecureStorage.setMockInitialValues({});
    imageCache
      ..clear()
      ..clearLiveImages();
    server = FakeServer()
      ..on('GET /api/items/$itemId', {
        ...itemJson(),
        'photos': [photo(1), photo(2, here: false), photo(3)],
        'listings': <Object?>[],
        'sales': <Object?>[],
        'marketplaces': <Object?>[],
      });
  });

  /// Lets the photos load, which takes real time.
  Future<void> settle(WidgetTester t) async {
    for (var i = 0; i < 5; i++) {
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await t.pump(const Duration(milliseconds: 300));
    }
    await t.pumpAndSettle();
  }

  Future<void> open(WidgetTester t, {Size size = const Size(400, 800)}) async {
    await t.pumpApp(server, size: size);
    // A photo twice as wide as it is high.
    PhotoFiles.instance = files = _Stored(Uint8List.sublistView((await t.runAsync(() => picture(200, 100)))!, 4));
    ProviderScope.containerOf(t.element(find.byType(Scaffold).first)).read(routerProvider).go('/items/$itemId');
    await settle(t);
    await t.tap(find.byType(OpensPhotos));
    await settle(t);
  }

  /// The photo on the screen, as large as it is shown.
  Rect shown(WidgetTester t) {
    final image = find.descendant(of: viewer, matching: find.byType(RawImage)).first;
    return t.getRect(image);
  }

  Future<void> doubleTap(WidgetTester t, Offset at) async {
    await t.tapAt(at);
    await t.pump(kDoubleTapMinTime);
    await t.tapAt(at);
    await settle(t);
  }

  testWidgets('opens the photo as large as the screen, and leafs through those that are here', (t) async {
    await open(t);
    expect(find.text('1 of 2'), findsOneWidget);
    expect(shown(t), const Rect.fromLTWH(0, 300, 400, 200));

    await t.fling(viewer, const Offset(-300, 0), 1000);
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    expect(viewer, findsNothing);
    // The page under it shows the photo they ended on.
    expect(
      find.byWidgetPredicate((w) => w is PhotoView && w.url == '/api/photos/p3/file' && w.thumbnail == null),
      findsOneWidget,
    );
  });

  testWidgets('a double tap zooms in on that spot, and gets the photo as it was stored', (t) async {
    await open(t);
    expect(files.asked, isNot(contains('p1/file')));
    await doubleTap(t, const Offset(100, 400));
    expect(files.asked, contains('p1/file'));
    expect(shown(t).size, const Size(1000, 500));
    // What was under the finger still is: a quarter from the left.
    expect(shown(t).left, 100 - 1000 / 4);

    await t.dragFrom(const Offset(200, 400), const Offset(600, 300));
    await settle(t);
    expect(find.text('1 of 2'), findsOneWidget);
    expect(shown(t).left, 0, reason: 'no further than the edge');
    // Higher than the screen it isn't, so it stays in the middle.
    expect(shown(t).center.dy, 400);

    await doubleTap(t, const Offset(100, 400));
    expect(shown(t), const Rect.fromLTWH(0, 300, 400, 200));
  });

  testWidgets('two fingers zoom, also when they move sideways', (t) async {
    await open(t);
    final a = await t.startGesture(const Offset(180, 400));
    final b = await t.startGesture(const Offset(220, 400), pointer: 9);
    await t.pump();
    for (var i = 0; i < 6; i++) {
      await a.moveBy(const Offset(-10, 0));
      await b.moveBy(const Offset(10, 0));
      await t.pump();
    }
    await a.up();
    await b.up();
    await settle(t);
    expect(find.text('1 of 2'), findsOneWidget);
    expect(shown(t).width, greaterThan(600));
  });

  testWidgets('dragging a zoomed-in photo on past its edge goes to the next one', (t) async {
    await open(t);
    await doubleTap(t, const Offset(399, 400));
    expect(shown(t).right, closeTo(400, 2));
    // A long drag that only gets to the edge stays here.
    await t.dragFrom(const Offset(20, 400), const Offset(300, 0));
    await settle(t);
    await t.dragFrom(const Offset(399, 400), const Offset(-399, 0));
    await settle(t);
    expect(find.text('1 of 2'), findsOneWidget);
    expect(shown(t).right, 400);
    await t.dragFrom(const Offset(300, 400), const Offset(-250, 0));
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
    expect(shown(t), const Rect.fromLTWH(0, 300, 400, 200));
  });

  testWidgets('dragging it down closes it, a little does not', (t) async {
    await open(t);
    await t.timedDragFrom(const Offset(200, 400), const Offset(0, 80), const Duration(seconds: 1));
    await settle(t);
    expect(shown(t), const Rect.fromLTWH(0, 300, 400, 200));
    await t.timedDragFrom(const Offset(200, 400), const Offset(0, 300), const Duration(seconds: 1));
    await settle(t);
    expect(viewer, findsNothing);
  });

  testWidgets('works with a mouse and the keyboard', (t) async {
    await open(t, size: const Size(1200, 800));
    expect(find.byTooltip('Previous photo'), findsNothing);
    final whole = shown(t);
    expect(whole, const Rect.fromLTWH(0, 100, 1200, 600));

    await t.tapAt(const Offset(600, 400), kind: PointerDeviceKind.mouse);
    await settle(t);
    expect(shown(t).width, 3000);
    await t.tapAt(const Offset(600, 400), kind: PointerDeviceKind.mouse);
    await settle(t);
    expect(shown(t), whole);

    await t.sendEventToBinding(const PointerScrollEvent(position: Offset(300, 400), scrollDelta: Offset(0, -200)));
    await settle(t);
    expect(shown(t).width, greaterThan(2000));
    await t.sendKeyEvent(LogicalKeyboardKey.arrowRight);
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
    expect(shown(t), whole);

    await t.tap(find.byTooltip('Zoom in'));
    await t.tap(find.byTooltip('Zoom in'));
    await settle(t);
    expect(shown(t).width, closeTo(1200 * 1.6 * 1.6, 1));
    await t.tap(find.byTooltip('Previous photo'));
    await settle(t);
    expect(find.text('1 of 2'), findsOneWidget);
    await t.sendKeyEvent(LogicalKeyboardKey.escape);
    await settle(t);
    expect(viewer, findsNothing);
  });

  testWidgets('closes when the page under it changes', (t) async {
    await open(t);
    ProviderScope.containerOf(t.element(viewer)).read(routerProvider).go('/items');
    await settle(t);
    expect(viewer, findsNothing);
    expect(find.byType(OpensPhotos), findsNothing);
  });

  testWidgets('photos on the form open too', (t) async {
    await open(t);
    ProviderScope.containerOf(t.element(viewer)).read(routerProvider).go('/items/$itemId/edit');
    await settle(t);
    await t.tap(find.bySemanticsLabel('Photo 3'));
    await t.pumpAndSettle();
    await t.tap(find.text('Zoom in'));
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
  });

  testWidgets('a tap hides the buttons, another brings them back', (t) async {
    await open(t);
    double seen() => t
        .widget<AnimatedOpacity>(find.ancestor(of: find.byTooltip('Close'), matching: find.byType(AnimatedOpacity)))
        .opacity;
    expect(seen(), 1);
    await t.tapAt(const Offset(200, 400));
    await settle(t);
    expect(seen(), 0);
    await t.tapAt(const Offset(200, 400));
    await settle(t);
    expect(seen(), 1);
  });

  testWidgets('a click beside the photo closes it', (t) async {
    await open(t, size: const Size(1200, 800));
    await t.tapAt(const Offset(600, 60), kind: PointerDeviceKind.mouse);
    await settle(t);
    expect(viewer, findsNothing);
  });

  testWidgets("the item's page can be swiped too, and keeps its place when the screen is turned", (t) async {
    await open(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    await t.fling(find.byType(PageView), const Offset(-300, 0), 1000);
    await settle(t);
    expect(find.text('Downloading from the marketplace'), findsOneWidget);
    await t.fling(find.byType(PageView), const Offset(-300, 0), 1000);
    await settle(t);
    await t.tap(find.byType(OpensPhotos));
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
    t.view.physicalSize = const Size(1000, 900);
    await settle(t);
    await t.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
    await settle(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    expect(
      find.byWidgetPredicate((w) => w is PhotoView && w.url == '/api/photos/p1/file' && w.thumbnail == null),
      findsOneWidget,
    );
  });

  testWidgets("a photo that doesn't load can be tried again", (t) async {
    await open(t);
    files.broken = true;
    await t.fling(viewer, const Offset(-300, 0), 1000);
    await settle(t);
    expect(find.text("This photo didn't load."), findsOneWidget);
    final tries = files.tries;
    await settle(t);
    expect(files.tries, tries, reason: 'not over and over');
    files.broken = false;
    await t.tap(find.text('Try again'));
    await settle(t);
    expect(find.text("This photo didn't load."), findsNothing);
    expect(shown(t), const Rect.fromLTWH(0, 300, 400, 200));
  });

  testWidgets("pinching the photo on the item's page opens it and goes on zooming", (t) async {
    await open(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    final middle = t.getCenter(find.byType(OpensPhotos));
    final a = await t.startGesture(middle - const Offset(20, 0));
    final b = await t.startGesture(middle + const Offset(20, 0), pointer: 9);
    await t.pump();
    for (var i = 0; i < 6; i++) {
      await a.moveBy(const Offset(-10, 0));
      await b.moveBy(const Offset(10, 0));
      await t.pump(const Duration(milliseconds: 16));
    }
    await a.up();
    await b.up();
    await settle(t);
    expect(viewer, findsOneWidget);
    expect(shown(t).width, closeTo(400 * 4, 1));
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    expect(viewer, findsNothing);
    // Still on the first one.
    expect(
      find.byWidgetPredicate((w) => w is PhotoView && w.url == '/api/photos/p1/file' && w.thumbnail == null),
      findsOneWidget,
    );
  });

  testWidgets('two fingers held still or moved together open it no more than once', (t) async {
    await open(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    final middle = t.getCenter(find.byType(OpensPhotos));
    final a = await t.startGesture(middle - const Offset(20, 0));
    final b = await t.startGesture(middle + const Offset(20, 0), pointer: 9);
    // Little enough for a tap.
    await a.moveBy(const Offset(-8, 0));
    await b.moveBy(const Offset(8, 0));
    await a.up();
    await b.up();
    await settle(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    expect(viewer, findsNothing);
  });

  testWidgets('a photo stays where it was when the fingers let go', (t) async {
    await open(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    final middle = t.getCenter(find.byType(OpensPhotos));
    // The thumb keeps still.
    final a = await t.startGesture(middle - const Offset(20, 0));
    final b = await t.startGesture(middle + const Offset(20, 0), pointer: 9);
    for (var i = 0; i < 8; i++) {
      await b.moveBy(const Offset(12, -9));
      await t.pump(const Duration(milliseconds: 16));
    }
    final held = shown(t);
    expect(held.width, greaterThan(1000));
    await b.up();
    await a.up();
    await settle(t);
    expect(viewer, findsOneWidget);
    expect(shown(t), held);
  });

  testWidgets('a pinch opens nothing when its page goes away', (t) async {
    await open(t);
    await t.tap(find.byTooltip('Close'));
    await settle(t);
    final middle = t.getCenter(find.byType(OpensPhotos));
    final router = ProviderScope.containerOf(t.element(find.byType(OpensPhotos))).read(routerProvider);
    final a = await t.startGesture(middle - const Offset(20, 0));
    final b = await t.startGesture(middle + const Offset(20, 0), pointer: 9);
    await b.moveBy(const Offset(40, 0));
    await t.pump();
    expect(viewer, findsOneWidget);
    router.go('/items');
    await settle(t);
    await a.up();
    await b.up();
    await settle(t);
    expect(viewer, findsNothing);
  });

  testWidgets('photos on the form have a button to zoom', (t) async {
    await open(t);
    ProviderScope.containerOf(t.element(viewer)).read(routerProvider).go('/items/$itemId/edit');
    await settle(t);
    // Not on the one that is still to be downloaded.
    expect(find.byType(ZoomButton), findsNWidgets(2));
    await t.tap(find.byType(ZoomButton).last);
    await settle(t);
    expect(find.text('2 of 2'), findsOneWidget);
  });
}
