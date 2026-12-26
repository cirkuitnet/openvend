import 'dart:js_interop';
import 'dart:ui_web' as ui_web;

import 'package:material_ui/material_ui.dart';
import 'package:web/web.dart' as web;

const bool hasBrowserInput = true;

/// The browser's own text input, without a frame, kept in step with [controller] and [focusNode].
///
/// Flutter draws text fields itself and only puts a real input behind the focused one. Password
/// managers need more: their popup takes the focus, and then the input they want to fill is gone.
class BrowserInput extends StatefulWidget {
  const BrowserInput({
    super.key,
    required this.controller,
    required this.focusNode,
    required this.label,
    required this.type,
    required this.autofill,
    required this.style,
  });
  final TextEditingController controller;
  final FocusNode focusNode;
  final String label;

  /// As in HTML: text, email or password.
  final String type;

  /// [AutofillHints], the most telling one first.
  final Iterable<String> autofill;
  final TextStyle style;

  @override
  State<BrowserInput> createState() => _BrowserInputState();
}

class _BrowserInputState extends State<BrowserInput> {
  web.HTMLInputElement? _input;

  @override
  void initState() {
    super.initState();
    _prepareDocument();
    widget.controller.addListener(_show);
    widget.focusNode.addListener(_focus);
  }

  @override
  void didUpdateWidget(BrowserInput old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      old.controller.removeListener(_show);
      widget.controller.addListener(_show);
    }
    if (old.focusNode != widget.focusNode) {
      old.focusNode.removeListener(_focus);
      widget.focusNode.addListener(_focus);
    }
    _update();
  }

  @override
  void dispose() {
    widget.controller.removeListener(_show);
    widget.focusNode.removeListener(_focus);
    super.dispose();
  }

  void _created(Object element) {
    if (!mounted) return;
    final input = element as web.HTMLInputElement;
    _input = input;
    input
      ..className = 'openvend-input'
      ..name = _autocomplete
      ..spellcheck = false
      ..setAttribute('autocomplete', _autocomplete)
      ..setAttribute('autocapitalize', widget.type == 'text' ? 'words' : 'none')
      ..setAttribute('form', _formId);
    // Some password managers only send one of the two.
    for (final event in ['input', 'change']) {
      input.addEventListener(event, ((web.Event _) => _typed()).toJS);
    }
    input
      ..addEventListener(
        'focus',
        ((web.Event _) {
          if (mounted) widget.focusNode.requestFocus();
        }).toJS,
      )
      ..addEventListener(
        'blur',
        ((web.Event _) {
          if (mounted && widget.focusNode.hasFocus) widget.focusNode.unfocus();
        }).toJS,
      );
    _update();
    _focus();
  }

  String get _autocomplete => switch (widget.autofill.firstOrNull) {
    AutofillHints.username => 'username',
    AutofillHints.email => 'email',
    AutofillHints.name => 'name',
    AutofillHints.password => 'current-password',
    AutofillHints.newPassword => 'new-password',
    _ => 'on',
  };

  void _update() {
    final input = _input;
    if (input == null) return;
    if (input.type != widget.type) input.type = widget.type;
    input.setAttribute('aria-label', widget.label);
    final color = widget.style.color!.toARGB32();
    final rgb = '#${(color & 0xFFFFFF).toRadixString(16).padLeft(6, '0')}';
    input.style
      ..setProperty('--color', rgb)
      ..fontSize = '${widget.style.fontSize}px';
    _show();
  }

  void _typed() {
    final text = _input!.value;
    if (mounted && widget.controller.text != text) widget.controller.text = text;
  }

  void _show() {
    final input = _input;
    if (input != null && input.value != widget.controller.text) input.value = widget.controller.text;
  }

  void _focus({int tries = 10}) {
    final input = _input;
    if (input == null || !mounted) return;
    final has = web.document.activeElement == input;
    if (widget.focusNode.hasFocus && !has) {
      input.focus(web.FocusOptions(preventScroll: true));
      if (web.document.activeElement != input && tries > 0) {
        // The browser refuses until the input is on screen, a frame or two after it was made.
        WidgetsBinding.instance
          ..addPostFrameCallback((_) => _focus(tries: tries - 1))
          ..scheduleFrame();
      }
    } else if (!widget.focusNode.hasFocus && has) {
      // Hand the focus to the app, not to the page: then the app would drop its own.
      final app = input.closest('flutter-view') as web.HTMLElement?;
      app == null ? input.blur() : app.focus(web.FocusOptions(preventScroll: true));
    }
  }

  @override
  Widget build(BuildContext context) => HtmlElementView.fromTagName(tagName: 'input', onElementCreated: _created);
}

const _formId = 'openvend-form';

/// Once per page: the font and looks of the inputs, and a form that ties a name to its password.
void _prepareDocument() {
  if (web.document.getElementById(_formId) != null) return;
  final font = ui_web.assetManager.getAssetUrl('fonts/Archivo.ttf');
  web.document.head!.append(
    web.HTMLStyleElement()
      ..textContent =
          '''
@font-face { font-family: "Archivo"; src: url("$font"); font-weight: 100 900; font-display: swap; }
.openvend-input {
  box-sizing: border-box; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; outline: 0;
  background: transparent; color: var(--color); caret-color: var(--color);
  font-family: "Archivo", sans-serif; line-height: 24px;
  /* Flutter's page forbids selecting, and Safari would apply that in here too. */
  -webkit-user-select: text; user-select: text;
}
.openvend-input::-ms-reveal { display: none; }
/* Browsers color what they filled in. This puts it off for good. */
.openvend-input:autofill { -webkit-text-fill-color: var(--color); transition: background-color 1000000s; }
''',
  );
  web.document.body!.append(
    web.HTMLFormElement()
      ..id = _formId
      ..hidden = true.toJS
      ..addEventListener('submit', ((web.Event e) => e.preventDefault()).toJS),
  );
}
