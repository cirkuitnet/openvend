import 'package:material_ui/material_ui.dart';

/// Only in the browser: see browser_input_web.dart.
const bool hasBrowserInput = false;

class BrowserInput extends StatelessWidget {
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
  final String type;
  final Iterable<String> autofill;
  final TextStyle style;

  @override
  Widget build(BuildContext context) => throw UnsupportedError('Only in the browser');
}
