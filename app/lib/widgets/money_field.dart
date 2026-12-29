import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../core/format.dart';
import 'dialogs.dart';

/// An amount with its currency always in view, written out ("1250" becomes "1,250.00") when you
/// leave the field.
class MoneyField extends StatefulWidget {
  const MoneyField(
    this.controller,
    this.label, {
    super.key,
    required this.currency,
    this.help,
    this.hint,
    this.required = false,
  });
  final TextEditingController controller;
  final String label;
  final String currency;
  final String? help;

  /// The amount an empty field stands for.
  final String? hint;
  final bool required;

  @override
  State<MoneyField> createState() => _MoneyFieldState();
}

class _MoneyFieldState extends State<MoneyField> {
  late final _focus = FocusNode()..addListener(_onFocus);

  void _onFocus() {
    if (_focus.hasFocus) return;
    if (parseCents(widget.controller.text) case final cents?) widget.controller.text = centsToInput(cents);
  }

  @override
  void dispose() {
    _focus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final symbol = currencySymbol(widget.currency);
    return Field(
      widget.controller,
      widget.label,
      required: widget.required,
      focusNode: _focus,
      help: widget.help,
      hint: widget.hint ?? '0.00',
      prefix: symbol == widget.currency ? null : symbol,
      suffix: widget.currency,
      labelAbove: true,
      keyboard: const TextInputType.numberWithOptions(decimal: true),
      formatters: [FilteringTextInputFormatter.allow(RegExp('[0-9.,]'))],
      validator: (v) => parseCents(v) == null ? 'Enter an amount, like 24.50' : null,
    );
  }
}
