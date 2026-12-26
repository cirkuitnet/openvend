import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/gestures.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../core/api.dart';
import '../core/clipboard.dart';
import '../core/live_channel.dart' if (dart.library.js_interop) '../core/live_channel_web.dart';
import '../core/marketplaces.dart';
import '../core/session.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/states.dart';

/// Opens the WebSocket.
final liveChannelProvider = Provider<WebSocketChannel Function(Uri uri, Map<String, String> headers)>(
  (_) => openWebSocket,
);

enum _Phase { connecting, waitingForWorker, starting, live, failed }

/// Splits a picture message: the page's size (two 16-bit numbers), then the JPEG.
({Size page, Uint8List jpeg}) readPicture(Uint8List message) {
  final head = ByteData.sublistView(message);
  return (
    page: Size(head.getUint16(0).toDouble(), head.getUint16(2).toDouble()),
    // A copy, not a view: over plain HTTP, Flutter decodes the whole buffer behind a view, header included.
    jpeg: message.sublist(4),
  );
}

/// Shows the worker's browser so a person can sign in to a marketplace in it. Pops with true
/// once they are signed in. Messages: packages/contract/src/live.ts.
class LiveSignInDialog extends ConsumerStatefulWidget {
  const LiveSignInDialog(this.account, {super.key});
  final Account account;

  @override
  ConsumerState<LiveSignInDialog> createState() => _LiveSignInDialogState();
}

class _LiveSignInDialogState extends ConsumerState<LiveSignInDialog> {
  WebSocketChannel? _channel;
  StreamSubscription<Object?>? _messages;
  Timer? _retry;
  Timer? _resize;
  Size? _size;
  int _failures = 0;
  int _badPictures = 0;
  _Phase _phase = _Phase.connecting;
  String? _error;
  String? _notice;
  ui.Image? _picture;
  Size _page = Size.zero;

  String get _name => ref.read(marketsProvider).name(widget.account.marketplace);

  @override
  void dispose() {
    _retry?.cancel();
    _resize?.cancel();
    _messages?.cancel();
    _channel?.sink.close();
    _picture?.dispose();
    super.dispose();
  }

  void _connect() {
    final size = _size!;
    final (:uri, :headers) = ref.read(resourceProvider('/api/accounts/${widget.account.id}/sign-in'));
    final channel = ref.read(liveChannelProvider)(
      uri.replace(
        scheme: uri.scheme == 'https' ? 'wss' : 'ws',
        queryParameters: {'width': '${size.width.round()}', 'height': '${size.height.round()}'},
      ),
      headers,
    );
    _channel = channel;
    // A failed connection shows up in the stream too.
    channel.ready.ignore();
    _messages = channel.stream.listen(_onMessage, onError: (_) {}, onDone: _onDropped);
  }

  void _start() {
    setState(() {
      _phase = _Phase.connecting;
      _error = null;
      _notice = null;
      _failures = 0;
      _badPictures = 0;
    });
    _connect();
  }

  /// The server keeps the sign-in open for a few minutes, so switching to another app for a
  /// login code doesn't lose it.
  void _onDropped() {
    if (!mounted || _phase == _Phase.failed) return;
    if (++_failures > 8) return _fail("Can't reach the server. Check your connection and try again.");
    setState(() => _phase = _Phase.connecting);
    _retry = Timer(Duration(seconds: math.min(_failures, 5)), _connect);
  }

  void _fail(String message) => setState(() {
    _phase = _Phase.failed;
    _error = message;
  });

  Future<void> _onMessage(Object? data) async {
    if (!mounted) return;
    _failures = 0;
    if (data is! String) return _onPicture(data! as Uint8List);
    final msg = jsonDecode(data) as Map<String, Object?>;
    switch (msg['type']) {
      case 'status':
        setState(
          () => _phase = switch (msg['status']) {
            'waiting_for_worker' => _Phase.waitingForWorker,
            'live' => _Phase.live,
            _ => _Phase.starting,
          },
        );
      case 'notice':
        setState(() => _notice = msg['message'] as String?);
      case 'failed':
        _fail(msg['message']! as String);
      case 'signed_in':
        // The dialog is closing: the server hanging up next is not a dropped connection.
        _messages?.cancel().ignore();
        Navigator.pop(context, true);
    }
  }

  Future<void> _onPicture(Uint8List data) async {
    final (:page, :jpeg) = readPicture(data);
    ui.Image image;
    try {
      image = await decodeImageFromList(jpeg);
    } catch (_) {
      if (!mounted || _phase == _Phase.failed) return;
      // One bad picture doesn't matter, the next one replaces it.
      if (++_badPictures < 3) return _send({'type': 'ack'});
      _messages?.cancel().ignore();
      _send({'type': 'cancel'});
      return _fail(
        kIsWeb
            ? "Your browser couldn't show the page. Try again, or use another browser."
            : "This phone couldn't show the page. Try again, or sign in from the web app.",
      );
    }
    if (!mounted) return image.dispose();
    _badPictures = 0;
    final old = _picture;
    setState(() {
      _picture = image;
      _page = page;
    });
    // Ask for the next one once this one is painted, so slow connections don't fall behind.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      old?.dispose();
      _send({'type': 'ack'});
    });
  }

  void _send(Map<String, Object?> message) => _channel?.sink.add(jsonEncode(message));

  void _onLayout(Size size) {
    if (size == _size || size.isEmpty) return;
    final first = _size == null;
    _size = size;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (first) return _connect();
      _resize?.cancel();
      _resize = Timer(
        const Duration(milliseconds: 300),
        () => _send({'type': 'resize', 'width': _size!.width.round(), 'height': _size!.height.round()}),
      );
    });
  }

  void _cancel() {
    _send({'type': 'cancel'});
    Navigator.pop(context, false);
  }

  @override
  Widget build(BuildContext context) {
    final body = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 10, 8, 0),
          child: Row(
            children: [
              Expanded(
                child: TipTitle(
                  'Sign in to $_name',
                  "This is the worker's own browser. OpenVend doesn't keep your password, and closes this as soon as you're in.",
                  style: context.text.titleLarge,
                ),
              ),
              TextButton(onPressed: _cancel, child: Text(_phase == _Phase.failed ? 'Close' : 'Cancel')),
            ],
          ),
        ),
        const SizedBox(height: 8),
        if (_notice != null) Padding(padding: const EdgeInsets.fromLTRB(20, 0, 20, 12), child: ErrorNote(_notice!)),
        const Divider(),
        Expanded(
          child: LiveBrowserView(
            label: '$_name sign-in page',
            picture: _phase == _Phase.live ? _picture : null,
            page: _page,
            onSize: _onLayout,
            onInput: (input) => _send({'type': 'input', 'input': input}),
            placeholder: _placeholder(context),
          ),
        ),
      ],
    );
    return context.isWide
        ? Dialog(
            insetPadding: const EdgeInsets.all(32),
            clipBehavior: Clip.antiAlias,
            child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 1100, maxHeight: 860), child: body),
          )
        : Dialog.fullscreen(
            backgroundColor: context.colors.surfaceContainerLowest,
            child: SafeArea(child: body),
          );
  }

  Widget _placeholder(BuildContext context) => switch (_phase) {
    _Phase.waitingForWorker => _WaitingForWorker(_name),
    _Phase.failed => EmptyState(
      icon: Icons.error_outline,
      title: "That didn't work",
      message: _error!,
      action: FilledButton(onPressed: _start, child: const Text('Try again')),
    ),
    _ => Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        const LoadingState(),
        Text(_phase == _Phase.connecting ? 'Connecting…' : 'Opening $_name…', style: context.text.titleMedium),
      ],
    ),
  };
}

class _WaitingForWorker extends ConsumerWidget {
  const _WaitingForWorker(this.marketplace);
  final String marketplace;

  static const _command = 'docker compose up -d worker';

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final admin = ref.watch(currentUserProvider)?.isAdmin ?? false;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 480),
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: 14,
          children: [
            const SizedBox.square(dimension: 28, child: CircularProgressIndicator(strokeWidth: 3)),
            Text('Waiting for the browser worker', style: context.text.titleLarge, textAlign: TextAlign.center),
            Text(
              '$marketplace works through a browser that runs next to your OpenVend server. '
              "It isn't running, or it's busy. "
              '${admin ? 'To start it, run this in the folder with compose.yaml:' : 'Ask whoever looks after the server to start it.'}',
              textAlign: TextAlign.center,
            ),
            if (admin)
              Container(
                padding: const EdgeInsets.fromLTRB(14, 4, 4, 4),
                decoration: BoxDecoration(
                  color: context.colors.surfaceContainerHighest,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const Flexible(
                      child: SelectableText(
                        _command,
                        style: TextStyle(
                          fontFamily: 'monospace',
                          fontFamilyFallback: ['Menlo', 'Consolas'],
                          fontSize: 13,
                        ),
                      ),
                    ),
                    IconButton(
                      tooltip: 'Copy',
                      icon: const Icon(Icons.copy, size: 18),
                      onPressed: () => attempt(context, () => copyText(_command)),
                    ),
                  ],
                ),
              ),
            Text(
              'This continues by itself once the worker is there.',
              style: context.text.bodySmall,
              textAlign: TextAlign.center,
            ),
          ],
        ),
      ),
    );
  }
}

/// A picture of a web page that takes mouse, touch and keyboard. Reports input as `LiveInput`
/// messages (packages/contract/src/live.ts).
class LiveBrowserView extends StatefulWidget {
  const LiveBrowserView({
    super.key,
    required this.label,
    required this.picture,
    required this.page,
    required this.onSize,
    required this.onInput,
    required this.placeholder,
  });
  final String label;
  final ui.Image? picture;

  /// The page's size in its own pixels; the picture may be scaled.
  final Size page;

  /// The room for the page, whenever it changes. Not while a phone's keyboard covers part of it.
  final ValueChanged<Size> onSize;
  final ValueChanged<Map<String, Object?>> onInput;
  final Widget placeholder;

  @override
  State<LiveBrowserView> createState() => _LiveBrowserViewState();
}

class _LiveBrowserViewState extends State<LiveBrowserView> {
  // Typing goes into an invisible text field, because only a real one gets phone keyboards,
  // paste and password managers' fill. It never empties, so that deleting is noticed too.
  static const _filler = 'xxxxxxxx';
  final _text = TextEditingController(text: _filler);
  final _focus = FocusNode(debugLabel: 'live browser');
  String _typed = _filler;

  /// Height without the phone keyboard.
  double _fullHeight = 0;
  double _lastTapY = 0;

  bool _touchScrolling = false;
  Offset _touchStart = Offset.zero;
  DateTime _lastMove = DateTime(0);
  DateTime _lastDown = DateTime(0);
  Offset _lastDownAt = Offset.zero;
  int _clicks = 1;

  @override
  void initState() {
    super.initState();
    _text.addListener(_onText);
  }

  @override
  void dispose() {
    _text.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _onText() {
    final now = _text.text;
    if (now == _typed) return;
    // What changed is between what stayed the same on both sides. The cursor in here can be
    // anywhere; the one that counts is in the page.
    final shorter = math.min(now.length, _typed.length);
    var before = 0;
    while (before < shorter && now[before] == _typed[before]) {
      before++;
    }
    var after = 0;
    while (after < shorter - before && now[now.length - 1 - after] == _typed[_typed.length - 1 - after]) {
      after++;
    }
    for (var i = before; i < _typed.length - after; i++) {
      _key('Backspace');
    }
    for (var i = before; i < now.length - after; i += 1000) {
      widget.onInput({'type': 'text', 'text': now.substring(i, math.min(i + 1000, now.length - after))});
    }
    _typed = now;
    if ((now.length < 4 || now.length > 60) && !_text.value.isComposingRangeValid) _refill();
  }

  void _refill() {
    _typed = _filler;
    _text.value = const TextEditingValue(
      text: _filler,
      selection: TextSelection.collapsed(offset: _filler.length),
    );
  }

  void _key(String key, [List<String> modifiers = const []]) =>
      widget.onInput({'type': 'key', 'key': key, 'modifiers': modifiers});

  static final _keys = {
    LogicalKeyboardKey.enter: 'Enter',
    LogicalKeyboardKey.numpadEnter: 'Enter',
    LogicalKeyboardKey.tab: 'Tab',
    LogicalKeyboardKey.escape: 'Escape',
    LogicalKeyboardKey.backspace: 'Backspace',
    LogicalKeyboardKey.delete: 'Delete',
    LogicalKeyboardKey.arrowLeft: 'ArrowLeft',
    LogicalKeyboardKey.arrowRight: 'ArrowRight',
    LogicalKeyboardKey.arrowUp: 'ArrowUp',
    LogicalKeyboardKey.arrowDown: 'ArrowDown',
    LogicalKeyboardKey.home: 'Home',
    LogicalKeyboardKey.end: 'End',
    LogicalKeyboardKey.pageUp: 'PageUp',
    LogicalKeyboardKey.pageDown: 'PageDown',
  };

  KeyEventResult _onKey(FocusNode _, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final pressed = HardwareKeyboard.instance;
    final command = pressed.isControlPressed || pressed.isMetaPressed;
    if (command && event.logicalKey == LogicalKeyboardKey.keyA) {
      _key('a', ['Control']);
      return KeyEventResult.handled;
    }
    final key = _keys[event.logicalKey];
    final character = event.character;
    // With Flutter's accessibility mode on, the browser doesn't focus the invisible field.
    if (key == null && !command && character != null && SemanticsBinding.instance.semanticsEnabled) {
      widget.onInput({'type': 'text', 'text': character});
      return KeyEventResult.handled;
    }
    if (key == null) return KeyEventResult.ignored;
    _key(key, [if (pressed.isShiftPressed) 'Shift', if (command) 'Control']);
    return KeyEventResult.handled;
  }

  void _mouse(String action, Offset at, [int clickCount = 1]) =>
      widget.onInput({'type': 'mouse', 'action': action, 'x': at.dx, 'y': at.dy, 'clickCount': clickCount});

  void _wheel(Offset at, Offset delta) =>
      widget.onInput({'type': 'wheel', 'x': at.dx, 'y': at.dy, 'dx': delta.dx, 'dy': delta.dy});

  void _onDown(PointerDownEvent e, Offset at) {
    if (e.kind == PointerDeviceKind.touch) {
      _touchScrolling = false;
      _touchStart = e.localPosition;
      return;
    }
    if (e.buttons != kPrimaryButton) return;
    final now = DateTime.now();
    final again =
        now.difference(_lastDown) < const Duration(milliseconds: 400) && (e.localPosition - _lastDownAt).distance < 5;
    _clicks = again ? _clicks % 3 + 1 : 1;
    _lastDown = now;
    _lastDownAt = e.localPosition;
    _mouse('down', at, _clicks);
    _focus.requestFocus();
  }

  void _onMove(PointerEvent e, Offset at, double scale) {
    if (e.kind == PointerDeviceKind.touch) {
      if ((e.localPosition - _touchStart).distance > 10) _touchScrolling = true;
      if (_touchScrolling) _wheel(at, -e.localDelta / scale);
      return;
    }
    final now = DateTime.now();
    if (now.difference(_lastMove) < const Duration(milliseconds: 40)) return;
    _lastMove = now;
    _mouse('move', at);
  }

  void _onUp(PointerUpEvent e, Offset at) {
    if (e.kind != PointerDeviceKind.touch) return _mouse('up', at, _clicks);
    if (_touchScrolling) return;
    setState(() => _lastTapY = at.dy);
    _mouse('down', at);
    _mouse('up', at);
  }

  @override
  Widget build(BuildContext context) {
    final keyboardUp = MediaQuery.viewInsetsOf(context).bottom > 0;
    final touch = switch (Theme.of(context).platform) {
      TargetPlatform.android || TargetPlatform.iOS => true,
      _ => false,
    };
    final live = widget.picture != null;
    return Column(
      children: [
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final room = constraints.biggest;
              if (!keyboardUp) {
                _fullHeight = room.height;
                widget.onSize(room);
              }
              if (!live) return Center(child: SingleChildScrollView(child: widget.placeholder));

              final page = widget.page;
              final scale = math.min(1.0, math.min(room.width / page.width, _fullHeight / page.height));
              final shown = page * scale;
              final left = (room.width - shown.width) / 2;
              // With the keyboard up the page keeps its size, and moves so that the field shows.
              final top = -(_lastTapY * scale - room.height / 2)
                  .clamp(0.0, math.max(0.0, shown.height - room.height))
                  .toDouble();
              Offset at(PointerEvent e) => (e.localPosition - Offset(left, top)) / scale;

              return ClipRect(
                child: Stack(
                  children: [
                    Positioned(
                      width: 1,
                      height: 1,
                      child: Opacity(
                        opacity: 0,
                        child: Focus(
                          canRequestFocus: false,
                          onKeyEvent: _onKey,
                          child: TextField(
                            controller: _text,
                            focusNode: _focus,
                            autofocus: !touch,
                            autocorrect: false,
                            enableSuggestions: false,
                            selectAllOnFocus: false,
                            keyboardType: TextInputType.visiblePassword,
                            textInputAction: TextInputAction.go,
                            // Everything you click is outside this field; keep typing into it.
                            onTapOutside: (_) {},
                            // Not onSubmitted: that would also close the keyboard.
                            onEditingComplete: () => _key('Enter'),
                          ),
                        ),
                      ),
                    ),
                    Positioned(
                      left: left,
                      top: top,
                      width: shown.width,
                      height: shown.height,
                      child: Semantics(
                        label: widget.label,
                        image: true,
                        child: RawImage(image: widget.picture, fit: BoxFit.fill, filterQuality: FilterQuality.medium),
                      ),
                    ),
                    Positioned.fill(
                      child: Listener(
                        behavior: HitTestBehavior.opaque,
                        onPointerDown: (e) => _onDown(e, at(e)),
                        onPointerMove: (e) => _onMove(e, at(e), scale),
                        onPointerHover: (e) => _onMove(e, at(e), scale),
                        onPointerUp: (e) => _onUp(e, at(e)),
                        onPointerSignal: (e) {
                          if (e is PointerScrollEvent) _wheel(at(e), e.scrollDelta);
                        },
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
        ),
        // A phone opens its keyboard only when asked by a tap on something of ours.
        if (live && touch)
          ListenableBuilder(
            listenable: _focus,
            builder: (context, _) => Padding(
              padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
              child: Row(
                children: [
                  Expanded(child: Text('Tap a field above, then type.', style: context.text.bodySmall)),
                  FilledButton.tonalIcon(
                    icon: Icon(_focus.hasFocus ? Icons.keyboard_hide_outlined : Icons.keyboard_outlined, size: 18),
                    label: Text(_focus.hasFocus ? 'Hide keyboard' : 'Type'),
                    onPressed: () => _focus.hasFocus ? _focus.unfocus() : _focus.requestFocus(),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}
