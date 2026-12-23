import 'package:material_ui/material_ui.dart';

import 'states.dart';

enum ButtonKind { filled, outlined, text }

/// A button that shows it is working and can't be pressed twice.
class AsyncButton extends StatefulWidget {
  const AsyncButton({
    super.key,
    required this.label,
    required this.onPressed,
    this.icon,
    this.kind = ButtonKind.filled,
  });
  final String label;
  final IconData? icon;
  final ButtonKind kind;
  final Future<void> Function()? onPressed;

  @override
  State<AsyncButton> createState() => _AsyncButtonState();
}

class _AsyncButtonState extends State<AsyncButton> {
  bool _busy = false;

  Future<void> _run() async {
    setState(() => _busy = true);
    await attempt(context, widget.onPressed!);
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final onPressed = _busy || widget.onPressed == null ? null : _run;
    final icon = _busy
        ? const SizedBox.square(dimension: 16, child: CircularProgressIndicator(strokeWidth: 2))
        : widget.icon == null
        ? null
        : Icon(widget.icon, size: 18);
    final label = Text(widget.label);
    return switch (widget.kind) {
      ButtonKind.filled => FilledButton.icon(onPressed: onPressed, icon: icon, label: label),
      ButtonKind.outlined => OutlinedButton.icon(onPressed: onPressed, icon: icon, label: label),
      ButtonKind.text => TextButton.icon(onPressed: onPressed, icon: icon, label: label),
    };
  }
}
