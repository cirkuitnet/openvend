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
  final _view = GlobalKey<LiveBrowserViewState>();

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
      case 'field':
        _view.currentState?.onField(msg['field'] as String?, clicked: msg['clicked'] == true);
      case 'failed':
        _fail(msg['message']! as String);
      case 'signed_in':
        // The dialog is closing: the server hanging up next is not a dropped connection.
        _messages?.cancel().ignore();
        // Something of ours may be open on top.
        final route = ModalRoute.of(context);
        Navigator.of(context)
          ..popUntil((r) => r == route)
          ..pop(true);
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
    final content = Column(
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
            key: _view,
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
    // Messages would otherwise show behind the dialog.
    final body = ScaffoldMessenger(
      child: Scaffold(backgroundColor: Colors.transparent, resizeToAvoidBottomInset: false, body: content),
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
  State<LiveBrowserView> createState() => LiveBrowserViewState();
}

class LiveBrowserViewState extends State<LiveBrowserView> {
  // Typing goes into an invisible text field, because only a real one gets phone keyboards,
  // paste and password managers' fill. It never empties, so that deleting is noticed too.
  static const _filler = 'xxxxxxxx';
  final _text = TextEditingController(text: _filler);

  // One for each kind of field (LiveField in live.ts): a phone picks its keyboard, and what it offers to
  // fill in, when a field gets the cursor. In a browser there is one for all, because a password field
  // would be offered the password for OpenVend.
  final _fields = {
    for (final kind in kIsWeb ? ['text'] : ['text', 'username', 'password', 'number'])
      kind: FocusNode(debugLabel: 'live browser $kind'),
  };
  late final _focus = Listenable.merge(_fields.values);
  String _typed = _filler;

  /// Height without the phone keyboard.
  double _fullHeight = 0;
  double _lastTapY = 0;

  /// The kind of field that last had the page's cursor.
  String _field = 'text';

  /// Workers before December 28, 2026 don't tell.
  bool _knowsFields = false;

  /// The page has no cursor anywhere, so text would go nowhere.
  bool _noField = false;

  final _menu = ContextMenuController();
  Timer? _longPress;
  bool _pressedLong = false;

  /// Where "Select all" was chosen, as long as nothing else happened.
  Offset? _selectedAt;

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
    // Ours can paste into the page; the browser's own can't.
    if (kIsWeb) BrowserContextMenu.disableContextMenu().ignore();
  }

  @override
  void dispose() {
    if (kIsWeb) BrowserContextMenu.enableContextMenu().ignore();
    _longPress?.cancel();
    _menu.remove();
    _text.dispose();
    for (final f in _fields.values) {
      f.dispose();
    }
    super.dispose();
  }

  bool get _touch => switch (Theme.of(context).platform) {
    TargetPlatform.android || TargetPlatform.iOS => true,
    _ => false,
  };

  bool get _typing => _fields.values.any((f) => f.hasFocus);
  FocusNode get _node => _fields[_field] ?? _fields['text']!;

  void _stopTyping() {
    for (final f in _fields.values) {
      f.unfocus();
    }
  }

  /// The cursor in the page moved to another field, or the person [clicked].
  void onField(String? field, {required bool clicked}) {
    if (!mounted) return;
    setState(() {
      _field = field ?? _field;
      _noField = field == null;
      _knowsFields = true;
    });
    // A phone's browser opens the keyboard only right at a tap, and this comes later.
    if (!_touch || kIsWeb) return;
    if (field == null) {
      _stopTyping();
    } else if (clicked && _node.hasFocus) {
      // Android's back button puts the keyboard away without telling.
      SystemChannels.textInput.invokeMethod<void>('TextInput.show').ignore();
    } else if (clicked || _typing) {
      _node.requestFocus();
    }
  }

  void _insert(String text) {
    for (var i = 0; i < text.length; i += 1000) {
      widget.onInput({'type': 'text', 'text': text.substring(i, math.min(i + 1000, text.length))});
    }
  }

  void _click(Offset at) {
    _selectedAt = null;
    _mouse('down', at);
    _mouse('up', at);
  }

  /// Pastes where the cursor is, or [at] a place in the page.
  Future<void> _paste([Offset? at]) async {
    if (at == null && _noField) return showMessage(context, 'Tap a field first, then paste.');
    String? text;
    try {
      text = await readClipboard();
    } on ClipboardRefused {
      if (!mounted) return;
      text = await showDialog<String>(context: context, builder: (_) => const _PasteDialog());
      if (text == null) return;
    }
    if (!mounted) return;
    // A line break would press Enter in the page.
    text = text?.trim().replaceAll(RegExp(r'\s*[\r\n]+\s*'), ' ');
    if (text == null || text.isEmpty) return showMessage(context, 'Nothing to paste. Copy it first.');
    // A click would undo "Select all".
    final selected = _selectedAt;
    if (at != null && (selected == null || (at - selected).dy.abs() > 30)) _click(at);
    _selectedAt = null;
    _insert(text);
  }

  void _showMenu(Offset global, Offset at) {
    // What the menu goes into may start lower than the screen, below a banner.
    final overlay = Overlay.of(context, rootOverlay: true).context.findRenderObject()! as RenderBox;
    _menu.show(
      context: context,
      contextMenuBuilder: (_) => AdaptiveTextSelectionToolbar.buttonItems(
        anchors: TextSelectionToolbarAnchors(primaryAnchor: overlay.globalToLocal(global)),
        buttonItems: [
          ContextMenuButtonItem(
            type: ContextMenuButtonType.paste,
            onPressed: () {
              _menu.remove();
              _paste(at);
            },
          ),
          ContextMenuButtonItem(
            type: ContextMenuButtonType.selectAll,
            onPressed: () {
              _menu.remove();
              _click(at);
              _key('a', ['Control']);
              _selectedAt = at;
            },
          ),
        ],
      ),
    );
  }

  void _onText() {
    final now = _text.text;
    if (now == _typed) return;
    _selectedAt = null;
    // A password manager replaces everything, the filler too.
    final kept = RegExp('^x*').stringMatch(now)!.length + RegExp(r'x*$').stringMatch(now)!.length;
    if (kept < 4 && now.isNotEmpty) {
      _key('a', ['Control']);
      _insert(now);
      return _refill();
    }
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
    _insert(now.substring(before, now.length - after));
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
    _menu.remove();
    if (e.kind == PointerDeviceKind.touch) {
      _touchScrolling = _pressedLong = false;
      _touchStart = e.localPosition;
      _longPress?.cancel();
      _longPress = Timer(kLongPressTimeout, () {
        _pressedLong = true;
        HapticFeedback.selectionClick().ignore();
        _showMenu(e.position, at);
      });
      return;
    }
    if (e.buttons == kSecondaryButton) return _showMenu(e.position, at);
    if (e.buttons != kPrimaryButton) return;
    final now = DateTime.now();
    final again =
        now.difference(_lastDown) < const Duration(milliseconds: 400) && (e.localPosition - _lastDownAt).distance < 5;
    _clicks = again ? _clicks % 3 + 1 : 1;
    _lastDown = now;
    _lastDownAt = e.localPosition;
    _selectedAt = null;
    _mouse('down', at, _clicks);
    _node.requestFocus();
  }

  void _onMove(PointerEvent e, Offset at, double scale) {
    if (e.kind == PointerDeviceKind.touch) {
      if ((e.localPosition - _touchStart).distance > 10 && !_pressedLong) {
        _touchScrolling = true;
        _longPress?.cancel();
      }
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
    _longPress?.cancel();
    if (_touchScrolling || _pressedLong) return;
    setState(() => _lastTapY = at.dy);
    _click(at);
  }

  @override
  Widget build(BuildContext context) {
    final touch = _touch;
    final live = widget.picture != null;
    return Column(
      children: [
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              final room = constraints.biggest;
              // Not from MediaQuery: a dialog makes room for the keyboard and then hides it from what's inside.
              final keyboardUp = View.of(context).viewInsets.bottom > 0;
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
                          child: Stack(
                            children: [
                              for (final MapEntry(key: kind, value: node) in _fields.entries)
                                TextField(
                                  key: ValueKey(kind),
                                  controller: _text,
                                  focusNode: node,
                                  autofocus: !touch && kind == 'text',
                                  autocorrect: false,
                                  enableSuggestions: false,
                                  selectAllOnFocus: false,
                                  obscureText: kind == 'password',
                                  autofillHints: kIsWeb
                                      ? null
                                      : switch (kind) {
                                          'username' => const [AutofillHints.username],
                                          'password' => const [AutofillHints.password],
                                          _ => const [AutofillHints.oneTimeCode],
                                        },
                                  keyboardType: switch (kind) {
                                    'username' => TextInputType.emailAddress,
                                    'number' => TextInputType.number,
                                    _ => TextInputType.visiblePassword,
                                  },
                                  textInputAction: TextInputAction.go,
                                  // Everything you click is outside this field; keep typing into it.
                                  onTapOutside: (_) {},
                                  // Not onSubmitted: that would also close the keyboard.
                                  onEditingComplete: () => _key('Enter'),
                                ),
                            ],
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
                        onPointerCancel: (_) => _longPress?.cancel(),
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
              // Always as high: the page is resized to the room that is left.
              child: SizedBox(
                height: 48,
                child: Row(
                  children: [
                    Expanded(
                      child: _knowsFields && !kIsWeb
                          ? const SizedBox()
                          : Text('Tap a field above, then type.', maxLines: 2, style: context.text.bodySmall),
                    ),
                    TextButton.icon(
                      icon: const Icon(Icons.content_paste, size: 18),
                      label: const Text('Paste'),
                      onPressed: _paste,
                    ),
                    const SizedBox(width: 4),
                    FilledButton.tonalIcon(
                      icon: Icon(_typing ? Icons.keyboard_hide_outlined : Icons.keyboard_outlined, size: 18),
                      label: Text(_typing ? 'Hide' : 'Type'),
                      onPressed: () => _typing ? _stopTyping() : _node.requestFocus(),
                    ),
                  ],
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// For browsers that keep the clipboard from us: over plain HTTP, or when the person said no.
/// Pasting into a real text field always works.
class _PasteDialog extends StatefulWidget {
  const _PasteDialog();

  @override
  State<_PasteDialog> createState() => _PasteDialogState();
}

class _PasteDialogState extends State<_PasteDialog> {
  final _text = TextEditingController();

  @override
  void initState() {
    super.initState();
    // Here the browser's own menu is the one that can paste.
    if (kIsWeb) BrowserContextMenu.enableContextMenu().ignore();
  }

  @override
  void dispose() {
    if (kIsWeb) BrowserContextMenu.disableContextMenu().ignore();
    _text.dispose();
    super.dispose();
  }

  void _done() => Navigator.pop(context, _text.text);

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('Paste'),
    content: TextField(
      controller: _text,
      autofocus: true,
      decoration: const InputDecoration(labelText: 'Paste here'),
      onSubmitted: (_) => _done(),
    ),
    actions: [
      TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
      FilledButton(onPressed: _done, child: const Text('Insert')),
    ],
  );
}
