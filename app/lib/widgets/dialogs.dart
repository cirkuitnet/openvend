import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../core/errors.dart';
import '../theme.dart';
import 'browser_input.dart';
import 'info_tip.dart';

Future<bool> confirm(
  BuildContext context, {
  required String title,
  required String message,
  required String action,
  bool destructive = false,
}) async => await choose(context, title: title, message: message, action: action, destructive: destructive) ?? false;

/// Asks for one of two things. Null when closed without choosing.
Future<bool?> choose(
  BuildContext context, {
  required String title,
  required String message,
  required String action,
  String other = 'Cancel',
  bool destructive = false,
}) => showDialog<bool>(
  context: context,
  builder: (context) => AlertDialog(
    title: Text(title),
    content: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 400), child: Text(message)),
    actions: [
      TextButton(onPressed: () => Navigator.pop(context, false), child: Text(other)),
      FilledButton(
        style: destructive
            ? FilledButton.styleFrom(backgroundColor: context.colors.error, foregroundColor: context.colors.onError)
            : null,
        onPressed: () => Navigator.pop(context, true),
        child: Text(action),
      ),
    ],
  ),
);

/// A small form in a dialog. Stays open with the message when the server refuses.
/// Pops with what [onSubmit] returns.
class FormDialog<T> extends StatefulWidget {
  const FormDialog({
    super.key,
    required this.title,
    required this.submitLabel,
    required this.onSubmit,
    required this.children,
    this.stayOpenOn,
  });
  final String title;
  final String submitLabel;
  final Future<T> Function() onSubmit;
  final List<Widget> children;

  /// For a dialog of several steps: true when [onSubmit] only finished one of them.
  final bool Function(T result)? stayOpenOn;

  @override
  State<FormDialog<T>> createState() => _FormDialogState<T>();
}

class _FormDialogState<T> extends State<FormDialog<T>> {
  final _form = GlobalKey<FormState>();
  String? _error;
  bool _busy = false;

  Future<void> _submit() async {
    if (_busy || !_form.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.onSubmit();
      if (!mounted) return;
      if (widget.stayOpenOn?.call(result) ?? false) {
        setState(() => _busy = false);
      } else {
        Navigator.pop(context, result);
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _error = errorText(e);
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.title),
    scrollable: true,
    content: SizedBox(
      width: 400,
      child: Form(
        key: _form,
        child: FormSubmitScope(
          submit: _submit,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 16,
            children: [const SizedBox.shrink(), ...widget.children, if (_error != null) ErrorNote(_error!)],
          ),
        ),
      ),
    ),
    actions: [
      TextButton(onPressed: _busy ? null : () => Navigator.pop(context), child: const Text('Cancel')),
      FilledButton(onPressed: _busy ? null : _submit, child: Text(_busy ? 'Working…' : widget.submitLabel)),
    ],
  );
}

/// Lets a [Field] submit its form when Enter is pressed.
class FormSubmitScope extends InheritedWidget {
  const FormSubmitScope({super.key, required this.submit, required super.child});
  final VoidCallback submit;

  static VoidCallback? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<FormSubmitScope>()?.submit;

  @override
  bool updateShouldNotify(FormSubmitScope old) => submit != old.submit;
}

class ErrorNote extends StatelessWidget {
  const ErrorNote(this.message, {super.key});
  final String message;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(color: context.colors.errorContainer, borderRadius: BorderRadius.circular(8)),
      child: Text(message, style: TextStyle(color: context.colors.onErrorContainer)),
    ),
  );
}

class Field extends StatelessWidget {
  const Field(
    this.controller,
    this.label, {
    super.key,
    this.help,
    this.hint,
    this.prefix,
    this.suffix,
    this.button,
    this.labelAbove = false,
    this.focusNode,
    this.formatters,
    this.required = false,
    this.validator,
    this.keyboard,
    this.lines = 1,
    this.autofill,
    this.autofocus = false,
    this.capitalization = TextCapitalization.none,
  });
  final TextEditingController controller;
  final String label;

  /// Shown when someone points at or taps the "i" in the field.
  final String? help;
  final String? hint;
  final String? prefix;
  final String? suffix;

  /// At the end of the field, to fill it in some other way.
  final Widget? button;

  /// Keep the label above the text, so an empty field shows its hint, prefix and suffix.
  final bool labelAbove;
  final FocusNode? focusNode;
  final List<TextInputFormatter>? formatters;
  final bool required;
  final String? Function(String value)? validator;
  final TextInputType? keyboard;
  final int lines;
  final Iterable<String>? autofill;
  final bool autofocus;
  final TextCapitalization capitalization;

  @override
  Widget build(BuildContext context) {
    final submit = FormSubmitScope.of(context);
    final decoration = InputDecoration(
      labelText: label,
      hintText: hint,
      prefixText: prefix,
      suffixIcon: switch ((help, button)) {
        (final help?, final button?) => Row(mainAxisSize: MainAxisSize.min, children: [button, InfoTip(help)]),
        (final help?, null) => InfoTip(help),
        (null, final button) => button,
      },
      suffixText: suffix,
      floatingLabelBehavior: labelAbove ? FloatingLabelBehavior.always : null,
      alignLabelWithHint: lines > 1,
    );
    String? validate(String? value) {
      final v = value?.trim() ?? '';
      if (required && v.isEmpty) return 'Enter ${_inSentence(label)}';
      return v.isEmpty ? null : validator?.call(v);
    }

    if (autofill case final autofill? when hasBrowserInput) {
      return _BrowserField(
        controller: controller,
        label: label,
        type: keyboard == TextInputType.emailAddress ? 'email' : 'text',
        autofill: autofill,
        autofocus: autofocus,
        decoration: decoration,
        validator: validate,
        onSubmitted: submit,
      );
    }
    return TextFormField(
      controller: controller,
      focusNode: focusNode,
      inputFormatters: formatters,
      autofocus: autofocus,
      keyboardType: lines > 1 ? TextInputType.multiline : keyboard,
      minLines: lines > 1 ? lines : null,
      maxLines: lines > 1 ? lines * 3 : 1,
      autofillHints: autofill,
      textCapitalization: capitalization,
      autocorrect: keyboard != TextInputType.emailAddress && keyboard != TextInputType.url,
      decoration: decoration,
      validator: validate,
      onFieldSubmitted: submit == null || lines > 1 ? null : (_) => submit(),
    );
  }
}

/// "Client ID" is "client ID" further on in a sentence, and "API key" stays as it is.
String _inSentence(String label) =>
    RegExp('^[A-Z][^A-Z]').hasMatch(label) ? label[0].toLowerCase() + label.substring(1) : label;

String? emailValidator(String v) =>
    RegExp(r'^\S+@\S+\.\S+$').hasMatch(v) ? null : 'Enter an email address, like you@example.com';

class PasswordField extends StatefulWidget {
  const PasswordField(
    this.controller, {
    super.key,
    this.label = 'Password',
    this.isNew = false,
    this.autofocus = false,
  });
  final TextEditingController controller;
  final String label;

  /// A password being chosen: check its length and hint the browser to offer one.
  final bool isNew;
  final bool autofocus;

  @override
  State<PasswordField> createState() => _PasswordFieldState();
}

class _PasswordFieldState extends State<PasswordField> {
  bool _visible = false;

  @override
  Widget build(BuildContext context) {
    final submit = FormSubmitScope.of(context);
    final autofill = [widget.isNew ? AutofillHints.newPassword : AutofillHints.password];
    final decoration = InputDecoration(
      labelText: widget.label,
      helperText: widget.isNew ? 'At least 10 characters' : null,
      suffixIcon: IconButton(
        tooltip: _visible ? 'Hide password' : 'Show password',
        icon: Icon(_visible ? Icons.visibility_off_outlined : Icons.visibility_outlined),
        onPressed: () => setState(() => _visible = !_visible),
      ),
    );
    String? validate(String? value) {
      if (value == null || value.isEmpty) return 'Enter a password';
      if (widget.isNew && value.length < 10) return 'Use at least 10 characters';
      return null;
    }

    if (hasBrowserInput) {
      return _BrowserField(
        controller: widget.controller,
        label: widget.label,
        type: _visible ? 'text' : 'password',
        autofill: autofill,
        autofocus: widget.autofocus,
        decoration: decoration,
        validator: validate,
        onSubmitted: submit,
      );
    }
    return TextFormField(
      controller: widget.controller,
      autofocus: widget.autofocus,
      obscureText: !_visible,
      autofillHints: autofill,
      decoration: decoration,
      validator: validate,
      onFieldSubmitted: submit == null ? null : (_) => submit(),
    );
  }
}

/// A form field around a [BrowserInput], looking like the others.
class _BrowserField extends StatefulWidget {
  const _BrowserField({
    required this.controller,
    required this.label,
    required this.type,
    required this.autofill,
    required this.autofocus,
    required this.decoration,
    required this.validator,
    required this.onSubmitted,
  });
  final TextEditingController controller;
  final String label;
  final String type;
  final Iterable<String> autofill;
  final bool autofocus;
  final InputDecoration decoration;
  final FormFieldValidator<String> validator;
  final VoidCallback? onSubmitted;

  @override
  State<_BrowserField> createState() => _BrowserFieldState();
}

class _BrowserFieldState extends State<_BrowserField> {
  late final _focus = FocusNode(onKeyEvent: _onKey);

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  /// Leave typing to the browser. Otherwise a space would press a button and arrows would scroll.
  KeyEventResult _onKey(FocusNode _, KeyEvent event) {
    if (event.logicalKey == LogicalKeyboardKey.tab || event.logicalKey == LogicalKeyboardKey.escape) {
      return KeyEventResult.ignored;
    }
    if (event is KeyDownEvent &&
        (event.logicalKey == LogicalKeyboardKey.enter || event.logicalKey == LogicalKeyboardKey.numpadEnter)) {
      widget.onSubmitted?.call();
      return KeyEventResult.handled;
    }
    return KeyEventResult.skipRemainingHandlers;
  }

  @override
  Widget build(BuildContext context) => FormField<String>(
    validator: (_) => widget.validator(widget.controller.text),
    builder: (field) => Focus(
      focusNode: _focus,
      autofocus: widget.autofocus,
      descendantsAreFocusable: false,
      child: ListenableBuilder(
        listenable: Listenable.merge([_focus, widget.controller]),
        builder: (context, input) => MouseRegion(
          cursor: SystemMouseCursors.text,
          child: GestureDetector(
            onTap: _focus.requestFocus,
            child: InputDecorator(
              decoration: widget.decoration
                  .applyDefaults(Theme.of(context).inputDecorationTheme)
                  .copyWith(errorText: field.errorText),
              isFocused: _focus.hasFocus,
              isEmpty: widget.controller.text.isEmpty,
              child: input,
            ),
          ),
        ),
        child: SizedBox(
          height: 24,
          child: BrowserInput(
            controller: widget.controller,
            focusNode: _focus,
            label: widget.label,
            type: widget.type,
            autofill: widget.autofill,
            style: context.text.bodyLarge!,
          ),
        ),
      ),
    ),
  );
}
