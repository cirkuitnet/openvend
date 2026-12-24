import 'package:material_ui/material_ui.dart';

import '../theme.dart';

/// A small "i" that explains something: hover over it, or tap it on a phone. For anything longer
/// than a few words. Keep errors, and what someone must know before they act, in plain sight.
///
/// Text fields take the same text as `Field(help: ...)`; next to a title, use [TipTitle].
class InfoTip extends StatelessWidget {
  const InfoTip(this.message, {super.key, this.size = 44});
  final String message;

  /// The area that reacts to a tap.
  final double size;

  @override
  // Screen readers get the text itself, without having to open anything.
  Widget build(BuildContext context) => Semantics(
    label: message,
    child: Tooltip(
      message: message,
      excludeFromSemantics: true,
      triggerMode: TooltipTriggerMode.tap,
      showDuration: const Duration(seconds: 15), // A tap anywhere closes it sooner.
      constraints: const BoxConstraints(maxWidth: 300),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      margin: const EdgeInsets.symmetric(horizontal: 16),
      textStyle: context.text.bodyMedium?.copyWith(color: context.colors.onInverseSurface),
      decoration: BoxDecoration(color: context.colors.inverseSurface, borderRadius: BorderRadius.circular(8)),
      child: SizedBox.square(
        dimension: size,
        child: Icon(Icons.info_outline, size: 18, color: context.colors.onSurfaceVariant),
      ),
    ),
  );
}

/// A title with an [InfoTip] right after it.
class TipTitle extends StatelessWidget {
  const TipTitle(this.text, this.tip, {super.key, this.style});
  final String text;
  final String? tip;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Flexible(child: Text(text, style: style)),
      if (tip case final tip?) InfoTip(tip, size: 36),
    ],
  );
}
