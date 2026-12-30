import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/gestures.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/browser_back.dart';
import '../theme.dart';
import 'photo_view.dart';

/// A photo to look at up close: one with an address, or one still on this device. [name] shows on
/// top of it, in place of which photo of how many it is.
typedef ViewerPhoto = ({String? url, Uint8List? bytes, String label, String? name});

/// Two fingers that were put on a photo before it opened: how far they moved apart, and around where.
class Pinch extends ValueNotifier<({double scale, Offset middle})> {
  Pinch(super.value);

  /// How the photo was on the screen in the end.
  (double, Offset)? result;
  final _ended = Completer<void>();
  Future<void> get ended => _ended.future;
  void end() => _ended.isCompleted ? null : _ended.complete();
}

/// Shows [photos] over the whole screen, one at a time, to zoom in on and leaf through.
/// [onShown] hears which one is on the screen, the first one excepted. [pinch] zooms the first one.
Future<void> showPhotos(
  BuildContext context,
  List<ViewerPhoto> photos, {
  int start = 0,
  ValueChanged<int>? onShown,
  Pinch? pinch,
}) async {
  final still = MediaQuery.disableAnimationsOf(context);
  final navigator = Navigator.of(context, rootNavigator: true);
  OverlayEntry? before;
  if (pinch != null) {
    // A new page would take the photo out of the fingers. So until they let go, it is only a picture.
    before = OverlayEntry(
      builder: (_) => IgnorePointer(
        child: _PhotoViewer(photos: photos, start: start, pinch: pinch, held: true),
      ),
    );
    navigator.overlay!.insert(before);
    await pinch.ended;
    if (!context.mounted) {
      // The page with the photo is gone.
      before
        ..remove()
        ..dispose();
      return;
    }
  }
  final closed = navigator.push(
    PageRouteBuilder<void>(
      opaque: false,
      transitionDuration: still || before != null ? Duration.zero : Durations.short4,
      reverseTransitionDuration: still ? Duration.zero : Durations.short4,
      pageBuilder: (_, _, _) => _PhotoViewer(photos: photos, start: start, onShown: onShown, pinch: pinch),
      transitionsBuilder: (_, animation, _, child) => FadeTransition(opacity: animation, child: child),
    ),
  );
  if (before != null) {
    // Once the page shows the same.
    await WidgetsBinding.instance.endOfFrame;
    await WidgetsBinding.instance.endOfFrame;
    before
      ..remove()
      ..dispose();
  }
  await closed;
}

/// Makes [child] open the photos up close, with a tap or by pinching it, and shows that it does.
class OpensPhotos extends StatefulWidget {
  const OpensPhotos({super.key, required this.label, required this.onOpen, required this.child, this.small = false});
  final String label;

  /// Shows the photos, until they are closed. Hands the pinch on to [showPhotos], if it was one.
  final Future<void> Function(Pinch? pinch) onOpen;
  final Widget child;

  /// For a small photo, which a sign of the usual size would cover.
  final bool small;

  @override
  State<OpensPhotos> createState() => _OpensPhotosState();
}

class _OpensPhotosState extends State<OpensPhotos> {
  /// Where the fingers on the photo are.
  final _fingers = <int, Offset>{};

  /// How far apart the first two were when the second came down.
  double _apart = 0;
  Pinch? _pinch;
  bool _opened = false;

  Future<void> _open([Pinch? pinch]) async {
    // A pinch may end in what looks like a tap.
    if (_opened) return;
    _opened = true;
    _pinch = pinch;
    try {
      await widget.onOpen(pinch);
    } finally {
      _opened = false;
      _pinch = null;
    }
  }

  ({double apart, Offset middle}) get _two {
    final [a, b, ...] = _fingers.values.toList();
    return (apart: math.max((a - b).distance, 1), middle: (a + b) / 2);
  }

  void _down(PointerDownEvent e) {
    if (e.kind != PointerDeviceKind.touch) return;
    _fingers[e.pointer] = e.position;
    if (_fingers.length == 2) _apart = _two.apart;
  }

  /// Straight from the fingers, before the page takes them for scrolling.
  void _moved(PointerMoveEvent e) {
    if (!_fingers.containsKey(e.pointer)) return;
    _fingers[e.pointer] = e.position;
    if (_fingers.length != 2) return;
    final (:apart, :middle) = _two;
    final now = (scale: apart / _apart, middle: middle);
    if (_pinch case final pinch?) {
      pinch.value = now;
    } else if (apart > _apart + 10) {
      unawaited(_open(Pinch(now)));
    }
  }

  void _up(PointerEvent e) {
    _fingers.remove(e.pointer);
    if (_fingers.length == 2) _apart = _two.apart;
    _pinch?.end();
    _pinch = null;
  }

  @override
  void dispose() {
    _pinch?.end();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: _down,
    onPointerMove: _moved,
    onPointerUp: _up,
    onPointerCancel: _up,
    child: _sign(context),
  );

  Widget _sign(BuildContext context) => Semantics(
    button: true,
    image: true,
    label: widget.label,
    hint: 'Zoom in',
    excludeSemantics: true,
    onTap: _open,
    child: Stack(
      fit: StackFit.passthrough,
      children: [
        widget.child,
        Positioned(
          right: widget.small ? 4 : 10,
          bottom: widget.small ? 4 : 10,
          child: DecoratedBox(
            decoration: BoxDecoration(color: _shade, borderRadius: BorderRadius.circular(20)),
            child: widget.small
                ? const Padding(
                    padding: EdgeInsets.all(4),
                    child: Icon(Icons.zoom_in, size: 16, color: Colors.white),
                  )
                : Padding(
                    padding: const EdgeInsets.fromLTRB(10, 8, 14, 8),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      spacing: 6,
                      children: [
                        const Icon(Icons.zoom_in, size: 22, color: Colors.white),
                        Text('Zoom', style: context.text.labelLarge?.copyWith(color: Colors.white)),
                      ],
                    ),
                  ),
          ),
        ),
        Positioned.fill(
          child: Material(
            type: MaterialType.transparency,
            child: InkWell(mouseCursor: SystemMouseCursors.zoomIn, onTap: _open),
          ),
        ),
      ],
    ),
  );
}

/// A button on a small photo that does something else when tapped.
class ZoomButton extends StatelessWidget {
  const ZoomButton({super.key, required this.label, required this.onPressed});
  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    label: label,
    child: InkResponse(
      onTap: onPressed,
      mouseCursor: SystemMouseCursors.zoomIn,
      // Larger to tap than to look at.
      child: const Padding(
        padding: EdgeInsets.fromLTRB(16, 16, 6, 6),
        child: DecoratedBox(
          decoration: BoxDecoration(color: _shade, shape: BoxShape.circle),
          child: Padding(
            padding: EdgeInsets.all(4),
            child: Icon(Icons.zoom_in, size: 18, color: Colors.white),
          ),
        ),
      ),
    ),
  );
}

/// Behind white signs on top of a photo.
const _shade = Color(0xA6000000);

const _most = 5.0;

/// What a double tap or a click zooms to.
const _closer = 2.5;

class _PhotoViewer extends StatefulWidget {
  const _PhotoViewer({required this.photos, required this.start, this.onShown, this.pinch, this.held = false});
  final List<ViewerPhoto> photos;
  final int start;
  final ValueChanged<int>? onShown;
  final Pinch? pinch;

  /// Still between the fingers that opened it, and not a page yet.
  final bool held;

  @override
  State<_PhotoViewer> createState() => _PhotoViewerState();
}

class _PhotoViewerState extends State<_PhotoViewer> {
  late final _pages = PageController(initialPage: widget.start);
  late int _index = widget.start;
  late final _photos = [for (final _ in widget.photos) GlobalKey<_ZoomPhotoState>()];

  /// How far the photo on the screen is zoomed in.
  double _scale = 1;

  /// How far it is dragged away to close it, up to 1.
  double _leaving = 0;
  final _fingers = <int>{};

  /// Someone tapped the photo to see it without the buttons.
  bool _bare = false;
  GoRouterDelegate? _router;
  RouteMatchList? _under;
  BrowserBack? _back;

  /// Where the middle of the pinch was, and whether this page took over what it ended with.
  Offset? _middle;
  bool _taken = false;
  bool _movedOn = false;

  _ZoomPhotoState? get _photo => _photos[_index].currentState;

  @override
  void initState() {
    super.initState();
    if (!widget.held) _back = BrowserBack(_close);
    widget.pinch?.addListener(_pinched);
    WidgetsBinding.instance.addPostFrameCallback((_) => _pinched());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_router != null || widget.held) return;
    _router = GoRouter.maybeOf(context)?.routerDelegate?..addListener(_moved);
    _under = _router?.currentConfiguration;
  }

  @override
  void dispose() {
    _router?.removeListener(_moved);
    widget.pinch?.removeListener(_pinched);
    _movedOn ? _back?.left() : _back?.done();
    _pages.dispose();
    super.dispose();
  }

  /// The browser's back button, or a session that ended, changes the page under the photos.
  void _moved() {
    if (_router!.currentConfiguration == _under) return;
    _movedOn = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final route = ModalRoute.of(context)!;
      if (route.isActive) Navigator.of(context).removeRoute(route);
    });
  }

  void _pinched() {
    final pinch = widget.pinch;
    final photo = _photo;
    if (!mounted || pinch == null || photo == null || !photo.ready) return;
    if (!widget.held) {
      if (_taken) return;
      _taken = true;
    }
    if (!widget.held && pinch.result != null) {
      photo.place(pinch.result!);
      return;
    }
    photo.zoomTo(pinch.value.scale, from: _middle ?? pinch.value.middle, to: pinch.value.middle);
    _middle = pinch.value.middle;
    pinch.result = photo.placed;
  }

  void _close() => unawaited(Navigator.of(context).maybePop());

  void _turn(int by) {
    final to = _index + by;
    if (to < 0 || to >= widget.photos.length) return;
    // Pages don't move while a photo is zoomed in.
    setState(() => _scale = 1);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (MediaQuery.disableAnimationsOf(context)) {
        _pages.jumpToPage(to);
      } else {
        unawaited(_pages.animateToPage(to, duration: Durations.medium1, curve: Curves.easeOut));
      }
    });
  }

  void _shown(int i) {
    setState(() {
      _index = i;
      _scale = 1;
      _leaving = 0;
    });
    widget.onShown?.call(i);
  }

  /// Someone may turn back halfway, to a photo that is still zoomed in.
  bool _settled(ScrollEndNotification _) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _photo != null && _photo!.scale != _scale) setState(() => _scale = _photo!.scale);
    });
    return false;
  }

  /// Two fingers zoom. Without this, moving them apart sideways would turn the page.
  void _finger(PointerEvent e, {required bool down}) {
    if (e.kind == PointerDeviceKind.mouse) return;
    final before = _fingers.length > 1;
    down ? _fingers.add(e.pointer) : _fingers.remove(e.pointer);
    if (before != _fingers.length > 1) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final count = widget.photos.length;
    final name = widget.photos[_index].name;
    final hidden = _leaving > 0 || (_bare && !MediaQuery.accessibleNavigationOf(context));
    final arrows =
        count > 1 &&
        (MediaQuery.sizeOf(context).width >= 600 || RendererBinding.instance.mouseTracker.mouseIsConnected);
    return Theme(
      data: buildTheme(Brightness.dark),
      child: AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.light.copyWith(statusBarColor: Colors.transparent),
        child: CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.escape): _close,
            const SingleActivator(LogicalKeyboardKey.arrowLeft): () => _turn(-1),
            const SingleActivator(LogicalKeyboardKey.arrowRight): () => _turn(1),
            const CharacterActivator('+'): () => _photo?.zoomBy(1.6),
            const CharacterActivator('='): () => _photo?.zoomBy(1.6),
            const CharacterActivator('-'): () => _photo?.zoomBy(1 / 1.6),
            const CharacterActivator('0'): () => _photo?.zoomBy(0),
          },
          child: Focus(
            autofocus: !widget.held,
            child: Material(
              color: Colors.black.withValues(alpha: 1 - _leaving * 0.7),
              child: Stack(
                fit: StackFit.expand,
                children: [
                  Listener(
                    onPointerDown: (e) => _finger(e, down: true),
                    onPointerUp: (e) => _finger(e, down: false),
                    onPointerCancel: (e) => _finger(e, down: false),
                    child: NotificationListener<ScrollEndNotification>(
                      onNotification: _settled,
                      child: PageView.builder(
                        key: const ValueKey('viewer'),
                        controller: _pages,
                        physics: _scale > 1 || _fingers.length > 1 ? const NeverScrollableScrollPhysics() : null,
                        onPageChanged: _shown,
                        itemCount: count,
                        itemBuilder: (_, i) => _ZoomPhoto(
                          key: _photos[i],
                          photo: widget.photos[i],
                          onZoom: (scale) {
                            if (i == _index && scale != _scale) setState(() => _scale = scale);
                          },
                          onLeaving: (part) => setState(() => _leaving = part),
                          onClose: _close,
                          onTurn: _turn,
                          onReady: () => i == widget.start ? _pinched() : null,
                          onTap: () => setState(() => _bare = !_bare),
                        ),
                      ),
                    ),
                  ),
                  IgnorePointer(
                    ignoring: hidden,
                    child: AnimatedOpacity(
                      opacity: hidden ? 0 : 1,
                      duration: MediaQuery.disableAnimationsOf(context) ? Duration.zero : Durations.short3,
                      child: Stack(
                        fit: StackFit.expand,
                        children: [
                          SafeArea(
                            child: Align(
                              alignment: Alignment.topCenter,
                              child: Padding(
                                padding: const EdgeInsets.all(8),
                                child: Row(
                                  children: [
                                    _Button(Icons.close, 'Close', _close),
                                    Expanded(
                                      child: Center(
                                        heightFactor: 1,
                                        child: count < 2 && name == null
                                            ? null
                                            : Semantics(
                                                liveRegion: true,
                                                label: name ?? 'Photo ${_index + 1} of $count',
                                                excludeSemantics: true,
                                                child: Container(
                                                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                                                  decoration: BoxDecoration(
                                                    color: _shade,
                                                    borderRadius: BorderRadius.circular(20),
                                                  ),
                                                  child: Text(
                                                    name ?? '${_index + 1} of $count',
                                                    maxLines: 1,
                                                    overflow: TextOverflow.ellipsis,
                                                    style: context.text.labelLarge?.copyWith(color: Colors.white),
                                                  ),
                                                ),
                                              ),
                                      ),
                                    ),
                                    _Button(
                                      Icons.zoom_out,
                                      'Zoom out',
                                      _scale > 1 ? () => _photo?.zoomBy(1 / 1.6) : null,
                                    ),
                                    const SizedBox(width: 8),
                                    _Button(
                                      Icons.zoom_in,
                                      'Zoom in',
                                      _scale < _most ? () => _photo?.zoomBy(1.6) : null,
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                          if (arrows)
                            for (final (by, side, icon, label) in [
                              (-1, Alignment.centerLeft, Icons.chevron_left, 'Previous photo'),
                              (1, Alignment.centerRight, Icons.chevron_right, 'Next photo'),
                            ])
                              if (_index + by >= 0 && _index + by < count)
                                SafeArea(
                                  child: Align(
                                    alignment: side,
                                    child: Padding(
                                      padding: const EdgeInsets.all(8),
                                      child: _Button(icon, label, () => _turn(by)),
                                    ),
                                  ),
                                ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Button extends StatelessWidget {
  const _Button(this.icon, this.label, this.onPressed);
  final IconData icon;
  final String label;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: label,
    icon: Icon(icon),
    onPressed: onPressed,
    style:
        IconButton.styleFrom(
          fixedSize: const Size.square(48),
          foregroundColor: Colors.white,
          backgroundColor: _shade,
          disabledForegroundColor: Colors.white38,
          disabledBackgroundColor: _shade,
        ).copyWith(
          side: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.focused) ? const BorderSide(color: Colors.white, width: 2) : null,
          ),
        ),
  );
}

/// One photo that fills the screen and can be zoomed in on: pinch, double tap, click, wheel.
class _ZoomPhoto extends ConsumerStatefulWidget {
  const _ZoomPhoto({
    super.key,
    required this.photo,
    required this.onZoom,
    required this.onLeaving,
    required this.onClose,
    required this.onTurn,
    required this.onTap,
    required this.onReady,
  });
  final ViewerPhoto photo;
  final ValueChanged<double> onZoom;
  final ValueChanged<double> onLeaving;
  final VoidCallback onClose;
  final ValueChanged<int> onTurn;

  /// One tap of a finger.
  final VoidCallback onTap;

  /// The photo has loaded.
  final VoidCallback onReady;

  @override
  ConsumerState<_ZoomPhoto> createState() => _ZoomPhotoState();
}

class _ZoomPhotoState extends ConsumerState<_ZoomPhoto> with SingleTickerProviderStateMixin {
  static const _touch = {
    PointerDeviceKind.touch,
    PointerDeviceKind.stylus,
    PointerDeviceKind.invertedStylus,
    PointerDeviceKind.unknown,
  };

  late final _motion = AnimationController(vsync: this, duration: Durations.short4)..addListener(_move);
  var _image = GlobalKey();
  Size _screen = Size.zero;

  /// How far the photo is zoomed in, and how far its middle is from the middle of the screen.
  double _scale = 1;
  Offset _offset = Offset.zero;
  (double, Offset) _from = (1, Offset.zero);
  (double, Offset) _to = (1, Offset.zero);

  double get scale => _scale;

  double _startScale = 1;

  /// Dragging with one finger while not zoomed in: up or down to close.
  bool _leaving = false;

  /// How far a zoomed-in photo was dragged on after its edge, sideways. Only counts for a drag that
  /// started with that edge in view, so moving around a photo doesn't end in the next one.
  double _past = 0;
  bool _atLeft = false;
  bool _atRight = false;
  Offset _doubleTap = Offset.zero;

  /// Set the first time someone zooms in: get the photo as it was stored.
  bool _sharp = false;
  bool _ready = false;
  bool _failed = false;

  /// What is shown, and the same made to fit in memory. Made once: an [Image] loads a new one again.
  ImageProvider? _source;
  ImageProvider? _medium;
  ImageProvider? _original;
  ImageStream? _stream;
  late final _listener = ImageStreamListener(
    (info, _) {
      info.dispose();
      if (!mounted || _ready) return;
      setState(() {
        _ready = true;
        _failed = false;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) widget.onReady();
      });
    },
    onError: (_, _) {
      if (mounted && !_failed) setState(() => _failed = true);
    },
  );

  @override
  void dispose() {
    _stream?.removeListener(_listener);
    _motion.dispose();
    super.dispose();
  }

  bool get _own => widget.photo.url?.startsWith('/') ?? false;

  void _follow() {
    final (:url, :bytes, label: _, name: _) = widget.photo;
    final source = bytes != null
        ? MemoryImage(bytes)
        : url != null
        ? photoImage(ref, url, size: 'medium')
        : null;
    if (source == _source) return;
    _source = source;
    _medium = source == null ? null : _limit(source);
    _original = _own ? _limit(photoImage(ref, url!)) : null;
    _listen();
  }

  void _listen() {
    _stream?.removeListener(_listener);
    _stream = _medium?.resolve(createLocalImageConfiguration(context))?..addListener(_listener);
  }

  Future<void> _again() async {
    await _medium?.evict();
    if (!mounted) return;
    setState(() {
      _failed = false;
      _image = GlobalKey();
    });
    _listen();
  }

  /// So a huge photo doesn't use up a phone's memory.
  ImageProvider _limit(ImageProvider image) =>
      kIsWeb ? image : ResizeImage(image, width: 4096, height: 4096, policy: ResizeImagePolicy.fit);

  /// The photo's size on the screen when not zoomed in.
  Size get _fitted {
    final size = (_image.currentContext?.findRenderObject() as RenderBox?)?.size ?? Size.zero;
    return size.isEmpty ? _screen : applyBoxFit(BoxFit.contain, size, _screen).destination;
  }

  /// No further than the edges of the photo.
  Offset _within(Offset offset, double scale) {
    final photo = _fitted * scale;
    final x = math.max(0.0, (photo.width - _screen.width) / 2);
    final y = math.max(0.0, (photo.height - _screen.height) / 2);
    return Offset(offset.dx.clamp(-x, x), offset.dy.clamp(-y, y));
  }

  void _set(double scale, Offset offset) {
    setState(() {
      _scale = scale;
      _offset = offset;
      _sharp = _sharp || scale > 1;
    });
    widget.onZoom(scale);
  }

  void _move() {
    final t = Curves.easeOut.transform(_motion.value);
    _set(t == 1 ? _to.$1 : _from.$1 + (_to.$1 - _from.$1) * t, t == 1 ? _to.$2 : Offset.lerp(_from.$2, _to.$2, t)!);
  }

  void _glide(double scale, Offset offset) {
    if (MediaQuery.disableAnimationsOf(context)) return _set(scale, offset);
    _from = (_scale, _offset);
    _to = (scale, offset);
    unawaited(_motion.forward(from: 0));
  }

  /// Where the photo goes so that what is at [point] stays there.
  (double, Offset) _around(Offset point, double scale) {
    final to = scale.clamp(1.0, _most);
    final fromMiddle = point - _screen.center(Offset.zero);
    return (to, _within(fromMiddle - (fromMiddle - _offset) * (to / _scale), to));
  }

  /// From the buttons and the keyboard: around the middle.
  void zoomBy(double factor) {
    if (!_ready) return;
    // Pressed again before the last step was done: go on from where that one ends.
    final now = _motion.isAnimating ? _to.$1 : _scale;
    final (scale, offset) = _around(_screen.center(Offset.zero), now * factor);
    _glide(scale, offset);
  }

  /// A click beside the photo closes it.
  void _click(Offset point) {
    final photo = Alignment.center.inscribe(_fitted, Offset.zero & _screen);
    _scale == 1 && !photo.contains(point) ? widget.onClose() : _toggle(point);
  }

  /// Follows a pinch that began before this opened.
  void zoomTo(double scale, {required Offset from, required Offset to}) {
    final next = scale.clamp(1.0, _most);
    final before = from - _screen.center(Offset.zero);
    _set(next, _within(before - (before - _offset) * (next / _scale) + (to - from), next));
  }

  bool get ready => _ready;
  (double, Offset) get placed => (_scale, _offset);
  void place((double, Offset) to) => _set(to.$1, to.$2);

  void _toggle(Offset point) {
    if (!_ready) return;
    final (scale, offset) = _around(point, _scale > 1 ? 1 : _closer);
    _glide(scale, offset);
  }

  void _start(ScaleStartDetails d) {
    _motion.stop();
    _startScale = _scale;
    _past = 0;
    _atLeft = _within(_offset + const Offset(1, 0), _scale).dx < _offset.dx + 0.5;
    _atRight = _within(_offset - const Offset(1, 0), _scale).dx > _offset.dx - 0.5;
    _leaving = d.pointerCount == 1 && _scale == 1 && _touch.contains(d.kind);
  }

  void _update(ScaleUpdateDetails d) {
    if (!_ready && !_leaving) return;
    if (_leaving) {
      setState(() => _offset += Offset(0, d.focalPointDelta.dy));
      widget.onLeaving((_offset.dy.abs() / _screen.height).clamp(0, 1));
      return;
    }
    final scale = (_startScale * d.scale).clamp(1.0, _most);
    final before = d.localFocalPoint - d.focalPointDelta - _screen.center(Offset.zero);
    final wanted = before - (before - _offset) * (scale / _scale) + d.focalPointDelta;
    final offset = _within(wanted, scale);
    if (d.pointerCount == 1) {
      final over = wanted.dx - offset.dx;
      _past = (over > 0 && _atLeft) || (over < 0 && _atRight) ? _past + over : 0;
    }
    _set(scale, offset);
  }

  void _end(ScaleEndDetails d) {
    final speed = d.velocity.pixelsPerSecond;
    if (_leaving) {
      _leaving = false;
      // Going back towards the middle is a change of mind.
      final flung = speed.dy.abs() > 700 && speed.dy.sign == _offset.dy.sign;
      if (_offset.dy.abs() > _screen.height * 0.15 || flung) return widget.onClose();
      widget.onLeaving(0);
      return _glide(1, Offset.zero);
    }
    if (_scale == 1) return;
    if (_past.abs() > 80) return widget.onTurn(_past > 0 ? -1 : 1);
    if (d.pointerCount == 0 && speed.distance > 200) _glide(_scale, _within(_offset + speed * 0.12, _scale));
  }

  void _signal(PointerSignalEvent e) {
    if (e case PointerScrollEvent(scrollDelta: Offset(:final dx, :final dy)) when dx.abs() > dy.abs()) {
      // Sideways on a trackpad.
      if (_scale == 1) return;
      return GestureBinding.instance.pointerSignalResolver.register(e, (_) {
        _motion.stop();
        _set(_scale, _within(_offset - Offset(dx, dy), _scale));
      });
    }
    final factor = switch (e) {
      PointerScrollEvent(:final scrollDelta) => math.exp(-scrollDelta.dy / 300),
      PointerScaleEvent(:final scale) => scale,
      _ => null,
    };
    if (factor == null || !_ready) return;
    GestureBinding.instance.pointerSignalResolver.register(e, (_) {
      _motion.stop();
      final (scale, offset) = _around(e.localPosition, _scale * factor);
      _set(scale, offset);
    });
  }

  @override
  Widget build(BuildContext context) {
    _follow();
    final image = _medium;
    return LayoutBuilder(
      builder: (_, box) {
        if (_screen != box.biggest) {
          _screen = box.biggest;
          // Turned on its side: what was in view may be past the edge now.
          if (_scale > 1) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted) _set(_scale, _within(_offset, _scale));
            });
          }
        }
        return Listener(
          onPointerSignal: _signal,
          child: MouseRegion(
            cursor: !_ready
                ? MouseCursor.defer
                : _scale > 1
                ? SystemMouseCursors.zoomOut
                : SystemMouseCursors.zoomIn,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onScaleStart: _start,
              onScaleUpdate: _update,
              onScaleEnd: _end,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                excludeFromSemantics: true,
                supportedDevices: _touch,
                onTap: widget.onTap,
                onDoubleTapDown: (d) => _doubleTap = d.localPosition,
                onDoubleTap: () => _toggle(_doubleTap),
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  excludeFromSemantics: true,
                  supportedDevices: const {PointerDeviceKind.mouse},
                  onTapUp: (d) => _click(d.localPosition),
                  child: ClipRect(
                    child: Stack(
                      fit: StackFit.expand,
                      children: [
                        if (image != null)
                          Transform(
                            alignment: Alignment.center,
                            transform: Matrix4.identity()
                              ..translateByDouble(_offset.dx, _offset.dy, 0, 1)
                              ..scaleByDouble(_scale, _scale, 1, 1),
                            child: FittedBox(
                              child: Stack(
                                children: [
                                  Image(
                                    key: _image,
                                    image: image,
                                    semanticLabel: widget.photo.label,
                                    filterQuality: FilterQuality.medium,
                                    errorBuilder: (_, _, _) => const SizedBox.shrink(),
                                  ),
                                  if (_original case final original? when _sharp)
                                    Positioned.fill(
                                      child: Image(
                                        image: original,
                                        excludeFromSemantics: true,
                                        filterQuality: FilterQuality.medium,
                                        errorBuilder: (_, _, _) => const SizedBox.shrink(),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                        if (_failed)
                          Center(
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Text("This photo didn't load."),
                                TextButton(onPressed: _again, child: const Text('Try again')),
                              ],
                            ),
                          )
                        else if (!_ready)
                          const Center(child: CircularProgressIndicator(semanticsLabel: 'Loading')),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}
