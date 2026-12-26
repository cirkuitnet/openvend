import 'package:material_ui/material_ui.dart';

import '../theme.dart';

/// A round tick box that stands out on a photo. Without [onChanged] it only shows, because
/// whatever is around it reacts to the tap.
class RoundTick extends StatelessWidget {
  const RoundTick({super.key, required this.value, required this.onChanged, required this.label});
  final bool value;
  final ValueChanged<bool>? onChanged;

  /// For screen readers: what gets ticked.
  final String label;

  @override
  Widget build(BuildContext context) {
    final tick = Container(
      width: 26,
      height: 26,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: value ? context.colors.primary : context.colors.surfaceContainerLowest.withValues(alpha: 0.9),
        border: Border.all(color: value ? context.colors.surfaceContainerLowest : context.colors.outline, width: 2),
      ),
      child: value ? Icon(Icons.check, size: 16, color: context.colors.onPrimary) : null,
    );
    final change = onChanged;
    if (change == null) return ExcludeSemantics(child: tick);
    return Semantics(
      container: true,
      checked: value,
      label: label,
      child: InkResponse(
        radius: 22,
        onTap: () => change(!value),
        child: Padding(padding: const EdgeInsets.all(9), child: tick),
      ),
    );
  }
}
